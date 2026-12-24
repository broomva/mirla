import { existsSync, readFileSync, statSync } from "node:fs";
import { posix, relative, resolve } from "node:path";
import { parseSync, visitorKeys } from "oxc-parser";

const BACKSLASH = String.fromCharCode(92);
const NEWLINE = String.fromCharCode(10);

export const SCHEMA_VERSION = 1 as const;
export const DEFAULT_MANIFEST_PATH = "tests/credential-exits.json";

export type CredentialKind = "token" | "webhookKey";

export const KNOWN_ALLOWED_DESTINATION_CLASSES = [
	"broker.custody",
	"broker.dispatch",
	"broker.provision",
	"broker.provision.synthetic",
	"provider.http.authorization",
	"provider.adapter.callback",
	"crypto.hmac.verify",
	"memory.format_check",
	"memory.redaction_check",
] as const;

export type AllowedDestinationClass =
	(typeof KNOWN_ALLOWED_DESTINATION_CLASSES)[number];

export type DisallowedDestinationClass =
	| "network.global_fetch"
	| "provider.http.non_auth_field"
	| "log.output"
	| "storage.database"
	| "storage.filesystem"
	| "process.subprocess"
	| "escape.return_or_throw"
	| "serialization.encode"
	| "memory.unused_read"
	| "unclassified.dynamic_callback"
	| "unclassified.exit";

export type DestinationClass =
	AllowedDestinationClass | DisallowedDestinationClass;

export interface ManifestEntry {
	file: string;
	symbol: string;
	credential: CredentialKind;
	destinationClasses: AllowedDestinationClass[];
	justification: string;
	owner: string;
}

export interface CredentialExitsManifest {
	schemaVersion: typeof SCHEMA_VERSION;
	requirements: string[];
	reviewedSources: Record<string, string>;
	scope: {
		include: string[];
		exclude: string[];
	};
	destinationClasses: Record<AllowedDestinationClass, string>;
	entries: ManifestEntry[];
}

export interface ObservedAccess {
	file: string;
	symbol: string;
	credential: CredentialKind;
	destinationClasses: DestinationClass[];
}

export type ViolationKind =
	"parse_error" | "undeclared_access" | "changed_exit" | "orphan_entry";

export interface CredentialExitViolation {
	kind: ViolationKind;
	file: string;
	symbol?: string;
	credential?: CredentialKind;
	expected?: DestinationClass[];
	observed?: DestinationClass[];
	message: string;
	repair: string;
}

export interface CredentialExitsReport {
	ok: boolean;
	root: string;
	manifestPath: string;
	filesScanned: number;
	observed: ObservedAccess[];
	violations: CredentialExitViolation[];
}

/**
 * Documented static analysis boundaries for PA-01 / PA-15 / PA-18 governance.
 * Static AST checks catch structural drift and accidental exits early, and
 * must be paired with runtime broker and provider isolation suites.
 */
export const STATIC_LIMITS = [
	"Dynamic reflection and metaprogramming (Reflect.get with runtime keys, Proxy traps, eval, new Function) cannot be resolved to exact credential fields statically; non-static computed access on tracked credential objects fails closed as an unclassified exit.",
	"Cross-file untyped dataflow through opaque dependency-injection containers, event emitters, dynamic import(variable), or third-party packages is outside single-repo static AST resolution.",
	"For provider.http.authorization and provider.adapter.callback, the checker verifies adapter request construction (Authorization: Bearer, redirect: 'error', credentials: 'omit') and callback invocation, not the runtime implementation of host-injected send, receive, or lookup callbacks.",
	"Runtime transport properties (TLS verification, custom transport redirect enforcement, JS string heap retention after zeroing, and OS/sandbox memory isolation) require runtime tests rather than AST inspection.",
	"Scope covers repository JS/TS source files for broker Credentials (token, webhookKey); it does not scan shell scripts, SQL migrations, compiled binaries, or live environment files and never reads credential values.",
] as const;

type AstNode = {
	type: string;
	start?: number;
	end?: number;
	[key: string]: unknown;
};

type TaintState = {
	kinds: Set<CredentialKind>;
	wholeObject: boolean;
	bearerFormatted: boolean;
};

type FunctionLike = AstNode & {
	type:
		| "FunctionDeclaration"
		| "FunctionExpression"
		| "ArrowFunctionExpression";
	id?: AstNode | null;
	params: AstNode[];
	body: AstNode;
};

type WrapperShape = Map<string, TypeShape>;

type TypeShape = {
	directConnection: boolean;
	wrapper: WrapperShape | null;
};

const WRAPPER_UTILITY_TYPES = new Set([
	"Readonly",
	"Partial",
	"Required",
	"NonNullable",
]);

function unwrapExportDecl(stmt: AstNode): AstNode {
	if (
		(stmt.type === "ExportNamedDeclaration" ||
			stmt.type === "ExportDefaultDeclaration") &&
		isAstNode(stmt.declaration)
	) {
		return stmt.declaration;
	}
	return stmt;
}

function collectHoistedVarNames(stmt: AstNode, out: Set<string>): void {
	walk(stmt, (sub) => {
		if (isFunctionLike(sub) || sub.type === "StaticBlock") return false;
		if (sub.type === "VariableDeclaration" && sub.kind === "var") {
			for (const decl of (sub.declarations as AstNode[]) ?? []) {
				collectParamNames(decl.id as AstNode, out);
			}
		}
		return undefined;
	});
}

function collectReassignedIdentifiers(rootNode: AstNode): Set<string> {
	const reassigned = new Set<string>();
	walk(rootNode, (node) => {
		if (node.type === "AssignmentExpression" && isAstNode(node.left)) {
			const left = unwrapNoAwait(node.left);
			if (left && left.type !== "MemberExpression") {
				collectParamNames(left, reassigned);
			}
		} else if (node.type === "UpdateExpression" && isAstNode(node.argument)) {
			const arg = unwrapNoAwait(node.argument);
			if (arg?.type === "Identifier" && typeof arg.name === "string") {
				reassigned.add(arg.name);
			}
		} else if (
			(node.type === "ForInStatement" || node.type === "ForOfStatement") &&
			isAstNode(node.left) &&
			node.left.type !== "VariableDeclaration"
		) {
			const left = unwrapNoAwait(node.left);
			if (left && left.type !== "MemberExpression") {
				collectParamNames(left, reassigned);
			}
		}
		return undefined;
	});
	return reassigned;
}

function evalIterableElementTaint(
	rhs: AstNode | null | undefined,
	evalFn: (node: AstNode | null | undefined) => TaintState | null,
): TaintState | null {
	const target = unwrap(rhs);
	if (!target) return null;
	if (target.type === "ArrayExpression") {
		let combined: TaintState | null = null;
		for (const elem of (target.elements as (AstNode | null)[]) ?? []) {
			if (!elem) continue;
			const item =
				elem.type === "SpreadElement" ? (elem.argument as AstNode) : elem;
			combined = mergeTaint(combined, evalFn(item));
		}
		return combined;
	}
	return evalFn(target);
}

function isLexicallyDeclaredLocal(
	name: string,
	parents: AstNode[],
	rootFn: FunctionLike,
	excludeParams?: Set<string>,
): boolean {
	const isExcludedParam = Boolean(excludeParams?.has(name));
	if (
		rootFn.type === "FunctionExpression" &&
		isAstNode(rootFn.id) &&
		rootFn.id.name === name &&
		!isExcludedParam
	) {
		return true;
	}
	if (!isExcludedParam) {
		const rootParams = new Set<string>();
		for (const p of rootFn.params) collectParamNames(p, rootParams);
		if (rootParams.has(name)) return true;
	}
	const checkDirectStmts = (
		stmts: AstNode[],
		includeHoistedVar: boolean,
		skipVar: boolean,
	): boolean => {
		for (const stmt of stmts) {
			if (
				(stmt.type === "FunctionDeclaration" ||
					stmt.type === "ClassDeclaration") &&
				isAstNode(stmt.id) &&
				stmt.id.name === name
			) {
				return true;
			}
			if (stmt.type === "VariableDeclaration") {
				if (skipVar && stmt.kind === "var") continue;
				for (const decl of (stmt.declarations as AstNode[]) ?? []) {
					const bound = new Set<string>();
					collectParamNames(decl.id as AstNode, bound);
					if (bound.has(name)) return true;
				}
			} else if (includeHoistedVar && !skipVar) {
				const hoisted = new Set<string>();
				collectHoistedVarNames(stmt, hoisted);
				if (hoisted.has(name)) return true;
			}
		}
		return false;
	};
	if (
		rootFn.body.type === "BlockStatement" &&
		parents.includes(rootFn.body) &&
		checkDirectStmts(
			(rootFn.body.body as AstNode[]) ?? [],
			true,
			isExcludedParam,
		)
	) {
		return true;
	}
	let inNestedFn = false;
	for (let i = 0; i < parents.length; i++) {
		const ancestor = parents[i];
		if (ancestor === rootFn || ancestor === rootFn.body) continue;
		const skipVar = isExcludedParam && !inNestedFn;
		if (isFunctionLike(ancestor)) {
			inNestedFn = true;
			if (
				ancestor.type === "FunctionExpression" &&
				isAstNode(ancestor.id) &&
				ancestor.id.name === name
			) {
				return true;
			}
			const fnParams = new Set<string>();
			for (const p of ancestor.params) collectParamNames(p, fnParams);
			if (fnParams.has(name)) return true;
			if (
				ancestor.body.type === "BlockStatement" &&
				parents[i + 1] === ancestor.body &&
				checkDirectStmts((ancestor.body.body as AstNode[]) ?? [], true, false)
			) {
				return true;
			}
		} else if (
			ancestor.type === "ClassExpression" &&
			isAstNode(ancestor.id) &&
			ancestor.id.name === name
		) {
			return true;
		} else if (ancestor.type === "BlockStatement") {
			if (checkDirectStmts((ancestor.body as AstNode[]) ?? [], false, skipVar))
				return true;
		} else if (ancestor.type === "StaticBlock") {
			if (checkDirectStmts((ancestor.body as AstNode[]) ?? [], true, false))
				return true;
		} else if (ancestor.type === "SwitchStatement") {
			if (parents[i + 1]?.type === "SwitchCase") {
				const allStmts: AstNode[] = [];
				for (const c of (ancestor.cases as AstNode[]) ?? []) {
					allStmts.push(...((c.consequent as AstNode[]) ?? []));
				}
				if (checkDirectStmts(allStmts, false, skipVar)) return true;
			}
		} else if (ancestor.type === "CatchClause" && isAstNode(ancestor.param)) {
			const bound = new Set<string>();
			collectParamNames(ancestor.param, bound);
			if (bound.has(name)) return true;
		} else if (
			ancestor.type === "ForStatement" &&
			isAstNode(ancestor.init) &&
			ancestor.init.type === "VariableDeclaration"
		) {
			if (checkDirectStmts([ancestor.init], false, skipVar)) return true;
		} else if (
			(ancestor.type === "ForInStatement" ||
				ancestor.type === "ForOfStatement") &&
			isAstNode(ancestor.left) &&
			ancestor.left.type === "VariableDeclaration"
		) {
			if (checkDirectStmts([ancestor.left], false, skipVar)) return true;
		}
	}
	return false;
}

type HelperEntry = {
	fn: FunctionLike;
	enclosingParams: Set<string>;
	opaqueBindings: Set<string>;
	enclosingHelpers: Map<string, HelperEntry>;
};

type FileContext = {
	root: string;
	relPath: string;
	source: string;
	program: AstNode;
	connectIds: Set<string>;
	brokerNamespaces: Set<string>;
	connectionTypeNames: Set<string>;
	connectionWrapperTypes: Map<string, WrapperShape>;
	credentialsTypeNames: Set<string>;
	createHmacIds: Set<string>;
	cryptoNamespaces: Set<string>;
	responseFilterIds: Map<
		string,
		"createResponseFilter" | "inspectStagedResponse"
	>;
	topCryptoBoundNames: Set<string>;
	moduleNonFnShadows: Set<string>;
	reassignedNames: Set<string>;
	relativeImports: Map<string, { targetFile: string; importedName: string }>;
	topFunctions: Map<string, FunctionLike>;
	exportedFunctions: Map<string, FunctionLike>;
	exportedHelpers: Map<string, HelperEntry>;
	declaredHelpers: Map<string, FunctionLike>;
	factoryBindings: Map<AstNode, { name: string; entry: HelperEntry }>;
	credentialHelper?: boolean;
	importsBrokerModule: boolean;
	ambiguousHelpers: Set<string>;
	importsBrokerPackage: boolean;
	readSites: Map<string, Set<DestinationClass>>;
	claimedWebhookNodes: Set<AstNode>;
};

const BROKER_CONNECTION_FILE = "packages/capabilities/broker/connection.ts";
const BROKER_RESPONSE_FILTER_FILE =
	"packages/capabilities/broker/response-filter.ts";
const BROKER_INDEX_FILE = "packages/capabilities/broker/index.ts";
const SOURCE_EXTENSIONS = [
	".ts",
	".tsx",
	".mts",
	".cts",
	".js",
	".jsx",
	".mjs",
	".cjs",
];
const ALLOWED_SET = new Set<string>(KNOWN_ALLOWED_DESTINATION_CLASSES);
const GLOBAL_FETCH_NAMES = new Set(["fetch"]);
const FS_WRITE_NAMES = new Set([
	"writeFile",
	"writeFileSync",
	"appendFile",
	"appendFileSync",
]);
const PROCESS_SPAWN_NAMES = new Set([
	"spawn",
	"spawnSync",
	"exec",
	"execSync",
	"execFile",
	"execFileSync",
]);
const SERIALIZATION_NAMES = new Set([
	"btoa",
	"encodeURI",
	"encodeURIComponent",
]);

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAstNode(value: unknown): value is AstNode {
	return isObject(value) && typeof value.type === "string";
}

function isFunctionLike(
	node: AstNode | null | undefined,
): node is FunctionLike {
	return (
		!!node &&
		(node.type === "FunctionDeclaration" ||
			node.type === "FunctionExpression" ||
			node.type === "ArrowFunctionExpression")
	);
}

function normalizePosix(value: string): string {
	return value.replaceAll(BACKSLASH, "/");
}

function childNodes(node: AstNode): AstNode[] {
	const keys = visitorKeys[node.type] ?? Object.keys(node);
	const out: AstNode[] = [];
	for (const key of keys) {
		const value = node[key];
		if (Array.isArray(value)) {
			for (const item of value) {
				if (isAstNode(item)) out.push(item);
			}
		} else if (isAstNode(value)) {
			out.push(value);
		}
	}
	return out;
}

function walk(
	node: AstNode,
	enter: (current: AstNode, parents: AstNode[]) => boolean | undefined,
	parents: AstNode[] = [],
): void {
	if (enter(node, parents) === false) return;
	parents.push(node);
	for (const child of childNodes(node)) {
		walk(child, enter, parents);
	}
	parents.pop();
}

function unwrap(node: AstNode | null | undefined): AstNode | null {
	let current = node ?? null;
	while (
		current &&
		(current.type === "TSAsExpression" ||
			current.type === "TSTypeAssertion" ||
			current.type === "TSSatisfiesExpression" ||
			current.type === "TSNonNullExpression" ||
			current.type === "TSInstantiationExpression" ||
			current.type === "ParenthesizedExpression" ||
			current.type === "ChainExpression" ||
			current.type === "AwaitExpression")
	) {
		current =
			(current.expression as AstNode | undefined) ??
			(current.argument as AstNode | undefined) ??
			null;
	}
	return current;
}

function unwrapNoAwait(node: AstNode | null | undefined): AstNode | null {
	let current = node ?? null;
	while (
		current &&
		(current.type === "TSAsExpression" ||
			current.type === "TSTypeAssertion" ||
			current.type === "TSSatisfiesExpression" ||
			current.type === "TSNonNullExpression" ||
			current.type === "TSInstantiationExpression" ||
			current.type === "ParenthesizedExpression" ||
			current.type === "ChainExpression")
	) {
		current = (current.expression as AstNode | undefined) ?? null;
	}
	return current;
}

function staticString(node: AstNode | null | undefined): string | null {
	const target = unwrapNoAwait(node);
	if (!target) return null;
	if (target.type === "Literal" && typeof target.value === "string") {
		return target.value;
	}
	if (target.type === "TemplateLiteral") {
		const expressions = target.expressions as AstNode[];
		const quasis = target.quasis as AstNode[];
		if (expressions.length === 0 && quasis.length === 1) {
			const value = quasis[0].value as { cooked?: string | null };
			return typeof value?.cooked === "string" ? value.cooked : null;
		}
	}
	return null;
}

function propertyKeyName(
	key: AstNode | null | undefined,
	computed: boolean,
): string | null {
	if (!key) return null;
	if (!computed) {
		if (key.type === "Identifier" && typeof key.name === "string") {
			return key.name;
		}
		if (key.type === "Literal" && typeof key.value === "string") {
			return key.value;
		}
		return null;
	}
	return staticString(key);
}

function resolveRelativeModule(
	root: string,
	fromRelFile: string,
	specifier: string,
): string | null {
	if (!specifier.startsWith(".")) return null;
	const base = posix.normalize(
		posix.join(posix.dirname(normalizePosix(fromRelFile)), specifier),
	);
	if (base.startsWith("..")) return null;
	const candidates = [base];
	if (/\.[cm]?js$/.test(base)) {
		candidates.push(
			base.replace(/js$/, "ts"),
			base.replace(/\.[cm]?js$/, ".ts"),
		);
	}
	for (const ext of SOURCE_EXTENSIONS) {
		candidates.push(`${base}${ext}`);
		candidates.push(`${base}/index${ext}`);
	}
	for (const candidate of candidates) {
		const abs = resolve(root, candidate);
		if (existsSync(abs) && statSync(abs).isFile()) {
			return candidate;
		}
	}
	// Fallback when checking synthetic single-file sources without sibling files.
	if (
		base === "packages/capabilities/broker/connection" ||
		base === BROKER_CONNECTION_FILE
	) {
		return BROKER_CONNECTION_FILE;
	}
	if (
		base === "packages/capabilities/broker/response-filter" ||
		base === BROKER_RESPONSE_FILTER_FILE
	) {
		return BROKER_RESPONSE_FILTER_FILE;
	}
	return null;
}

function isBrokerConnectionSpecifier(
	root: string,
	fromRelFile: string,
	specifier: string,
): boolean {
	const resolved = resolveRelativeModule(root, fromRelFile, specifier);
	if (resolved === BROKER_CONNECTION_FILE) return true;
	const normalized = normalizePosix(specifier).replace(/\.[cm]?[jt]s$/, "");
	return (
		normalized.endsWith("packages/capabilities/broker/connection") ||
		(normalizePosix(fromRelFile).startsWith("packages/capabilities/broker/") &&
			normalized === "./connection")
	);
}

const BROKER_WORKSPACE_RESPONSE_FILTER_SPECIFIERS = new Set([
	"@mirla/capabilities/broker",
	"@mirla/capabilities/broker/index",
	"@mirla/capabilities/broker/response-filter",
]);

function isBrokerResponseFilterSpecifier(
	root: string,
	fromRelFile: string,
	specifier: string,
): boolean {
	const normalized = normalizePosix(specifier).replace(/\.[cm]?[jt]s$/, "");
	if (BROKER_WORKSPACE_RESPONSE_FILTER_SPECIFIERS.has(normalized)) {
		return true;
	}
	if (!specifier.startsWith(".")) {
		return false;
	}
	const resolved = resolveRelativeModule(root, fromRelFile, specifier);
	return (
		resolved === BROKER_RESPONSE_FILTER_FILE || resolved === BROKER_INDEX_FILE
	);
}

function isBrokerPackageSpecifier(specifier: string): boolean {
	const normalized = normalizePosix(specifier);
	return normalized.includes("packages/capabilities/broker");
}

function enclosingSymbol(parents: AstNode[]): string {
	const names: string[] = [];
	for (let i = 0; i < parents.length; i++) {
		const node = parents[i];
		if (
			node.type === "FunctionDeclaration" &&
			isAstNode(node.id) &&
			typeof node.id.name === "string"
		) {
			names.push(node.id.name);
		} else if (
			(node.type === "ArrowFunctionExpression" ||
				node.type === "FunctionExpression") &&
			i > 0
		) {
			const parent = parents[i - 1];
			if (
				node.type === "FunctionExpression" &&
				isAstNode(node.id) &&
				typeof node.id.name === "string"
			) {
				names.push(node.id.name);
			} else if (
				parent.type === "VariableDeclarator" &&
				parent.init === node &&
				isAstNode(parent.id) &&
				parent.id.type === "Identifier" &&
				typeof parent.id.name === "string"
			) {
				names.push(parent.id.name);
			} else if (
				(parent.type === "Property" || parent.type === "MethodDefinition") &&
				parent.value === node
			) {
				const name = propertyKeyName(
					parent.key as AstNode,
					Boolean(parent.computed),
				);
				if (name) names.push(name);
			}
		}
	}
	return names.length > 0 ? names.join(".") : "<module>";
}

function cloneTaint(state: TaintState): TaintState {
	return {
		kinds: new Set(state.kinds),
		wholeObject: state.wholeObject,
		bearerFormatted: state.bearerFormatted,
	};
}

function mergeTaint(
	a: TaintState | null,
	b: TaintState | null,
): TaintState | null {
	if (!a) return b ? cloneTaint(b) : null;
	if (!b) return cloneTaint(a);
	const kinds = new Set<CredentialKind>([...a.kinds, ...b.kinds]);
	return {
		kinds,
		wholeObject: a.wholeObject && b.wholeObject,
		bearerFormatted: a.bearerFormatted && b.bearerFormatted,
	};
}

function makeTaint(
	kinds: Iterable<CredentialKind>,
	wholeObject = false,
	bearerFormatted = false,
): TaintState {
	return {
		kinds: new Set(kinds),
		wholeObject,
		bearerFormatted,
	};
}

function addObservation(
	map: Map<string, Set<DestinationClass>>,
	symbol: string,
	credential: CredentialKind,
	destination: DestinationClass,
): void {
	const key = `${symbol}\0${credential}`;
	let set = map.get(key);
	if (!set) {
		set = new Set<DestinationClass>();
		map.set(key, set);
	}
	set.add(destination);
}

function collectParamNames(
	pattern: AstNode | null | undefined,
	out: Set<string>,
): void {
	const target = unwrapNoAwait(pattern);
	if (!target) return;
	if (target.type === "Identifier" && typeof target.name === "string") {
		out.add(target.name);
	} else if (target.type === "AssignmentPattern") {
		collectParamNames(target.left as AstNode, out);
	} else if (target.type === "TSParameterProperty") {
		collectParamNames(target.parameter as AstNode, out);
	} else if (target.type === "RestElement") {
		collectParamNames(target.argument as AstNode, out);
	} else if (target.type === "ObjectPattern") {
		for (const prop of (target.properties as AstNode[]) ?? []) {
			if (prop.type === "RestElement") {
				collectParamNames(prop.argument as AstNode, out);
			} else if (prop.type === "Property") {
				collectParamNames(prop.value as AstNode, out);
			}
		}
	} else if (target.type === "ArrayPattern") {
		for (const elem of (target.elements as (AstNode | null)[]) ?? []) {
			collectParamNames(elem, out);
		}
	}
}

function typeReferencesAny(
	typeNode: AstNode | null | undefined,
	targetNames: Set<string>,
	brokerNamespaces: Set<string>,
	connectIds: Set<string>,
): boolean {
	if (!typeNode) return false;
	let matched = false;
	walk(typeNode, (node) => {
		if (matched) return false;
		if (node.type === "TSTypeReference" && isAstNode(node.typeName)) {
			const nameNode = node.typeName;
			if (
				nameNode.type === "Identifier" &&
				typeof nameNode.name === "string" &&
				targetNames.has(nameNode.name)
			) {
				matched = true;
				return false;
			}
			if (
				nameNode.type === "TSQualifiedName" &&
				isAstNode(nameNode.left) &&
				nameNode.left.type === "Identifier" &&
				typeof nameNode.left.name === "string" &&
				brokerNamespaces.has(nameNode.left.name) &&
				isAstNode(nameNode.right) &&
				typeof nameNode.right.name === "string" &&
				(nameNode.right.name === "Connection" ||
					nameNode.right.name === "Credentials")
			) {
				if (
					(nameNode.right.name === "Connection" &&
						targetNames.has("__Connection__")) ||
					(nameNode.right.name === "Credentials" &&
						targetNames.has("__Credentials__"))
				) {
					matched = true;
					return false;
				}
			}
		}
		if (
			node.type === "TSTypeQuery" &&
			isAstNode(node.exprName) &&
			node.exprName.type === "Identifier" &&
			typeof node.exprName.name === "string" &&
			connectIds.has(node.exprName.name) &&
			targetNames.has("__Connection__")
		) {
			matched = true;
			return false;
		}
		return undefined;
	});
	return matched;
}

function resolveFactoryReturnFunction(fn: FunctionLike): FunctionLike | null {
	const body = fn.body;
	if (body.type !== "BlockStatement") {
		const inner = unwrapNoAwait(body);
		return isFunctionLike(inner) ? inner : null;
	}
	const returned: FunctionLike[] = [];
	let hasNonFunctionReturn = false;
	walk(body, (node) => {
		if (node !== body && isFunctionLike(node)) return false;
		if (node.type === "ReturnStatement") {
			const arg = unwrapNoAwait(node.argument as AstNode | undefined);
			if (isFunctionLike(arg)) returned.push(arg);
			else hasNonFunctionReturn = true;
		}
		return undefined;
	});
	return !hasNonFunctionReturn && returned.length === 1 ? returned[0] : null;
}

function parseFileContext(
	root: string,
	relPath: string,
	source: string,
	cache: Map<string, FileContext>,
): { context?: FileContext; parseError?: string } {
	const cached = cache.get(relPath);
	if (cached) return { context: cached };

	const parsed = parseSync(relPath, source);
	if (parsed.errors.length > 0) {
		return {
			parseError: parsed.errors.map((err) => err.message).join("; "),
		};
	}

	const program = parsed.program as unknown as AstNode;
	const ctx: FileContext = {
		root,
		relPath,
		source,
		program,
		connectIds: new Set<string>(),
		brokerNamespaces: new Set<string>(),
		connectionTypeNames: new Set<string>(["__Connection__"]),
		connectionWrapperTypes: new Map(),
		credentialsTypeNames: new Set<string>(["__Credentials__"]),
		createHmacIds: new Set<string>(),
		cryptoNamespaces: new Set<string>(),
		responseFilterIds: new Map(),
		topCryptoBoundNames: new Set<string>(),
		moduleNonFnShadows: new Set<string>(),
		reassignedNames: collectReassignedIdentifiers(program),
		relativeImports: new Map(),
		ambiguousHelpers: new Set(),
		topFunctions: new Map(),
		exportedFunctions: new Map(),
		exportedHelpers: new Map(),
		declaredHelpers: new Map(),
		factoryBindings: new Map(),
		importsBrokerModule: relPath === BROKER_CONNECTION_FILE,
		importsBrokerPackage: relPath.startsWith("packages/capabilities/broker/"),
		readSites: new Map(),
		claimedWebhookNodes: new Set(),
	};

	const body = (program.body as AstNode[]) ?? [];
	for (const stmt of body) {
		if (stmt.type === "ImportDeclaration" && isAstNode(stmt.source)) {
			const specifier = String(stmt.source.value ?? "");
			const isBroker = isBrokerConnectionSpecifier(root, relPath, specifier);
			const isResponseFilter = isBrokerResponseFilterSpecifier(
				root,
				relPath,
				specifier,
			);
			if (isBroker) ctx.importsBrokerModule = true;
			if (isBrokerPackageSpecifier(specifier)) ctx.importsBrokerPackage = true;
			const isCrypto = specifier === "node:crypto" || specifier === "crypto";
			const resolvedLocal =
				!isBroker && !isCrypto
					? resolveRelativeModule(root, relPath, specifier)
					: null;

			for (const spec of (stmt.specifiers as AstNode[]) ?? []) {
				const localName =
					isAstNode(spec.local) && typeof spec.local.name === "string"
						? spec.local.name
						: null;
				if (!localName) continue;
				const isTypeOnlyImport =
					stmt.importKind === "type" || spec.importKind === "type";
				if (spec.type === "ImportNamespaceSpecifier") {
					if (isBroker) ctx.brokerNamespaces.add(localName);
					else if (isCrypto) ctx.cryptoNamespaces.add(localName);
					else if (!isTypeOnlyImport) ctx.moduleNonFnShadows.add(localName);
				} else if (spec.type === "ImportDefaultSpecifier") {
					if (!isTypeOnlyImport && !isBroker && !isCrypto) {
						ctx.moduleNonFnShadows.add(localName);
					}
				} else if (
					spec.type === "ImportSpecifier" &&
					isAstNode(spec.imported)
				) {
					const importedName =
						spec.imported.type === "Identifier"
							? String(spec.imported.name)
							: String(spec.imported.value ?? "");
					if (isBroker) {
						if (importedName === "connect") ctx.connectIds.add(localName);
						else if (importedName === "Connection")
							ctx.connectionTypeNames.add(localName);
						else if (importedName === "Credentials")
							ctx.credentialsTypeNames.add(localName);
						else if (!isTypeOnlyImport) ctx.moduleNonFnShadows.add(localName);
					} else if (isCrypto) {
						if (importedName === "createHmac") ctx.createHmacIds.add(localName);
						else if (!isTypeOnlyImport && importedName !== "timingSafeEqual")
							ctx.moduleNonFnShadows.add(localName);
					} else if (
						isResponseFilter &&
						!isTypeOnlyImport &&
						(importedName === "createResponseFilter" ||
							importedName === "inspectStagedResponse")
					) {
						ctx.responseFilterIds.set(localName, importedName);
					} else if (resolvedLocal && !isTypeOnlyImport) {
						ctx.relativeImports.set(localName, {
							targetFile: resolvedLocal,
							importedName,
						});
					} else if (!isTypeOnlyImport) {
						if (
							!(
								importedName === "Buffer" &&
								(specifier === "node:buffer" || specifier === "buffer")
							)
						) {
							ctx.moduleNonFnShadows.add(localName);
						}
					}
				}
			}
		} else if (stmt.type === "ExportNamedDeclaration") {
			if (isAstNode(stmt.source)) {
				const specifier = String(stmt.source.value ?? "");
				if (isBrokerConnectionSpecifier(root, relPath, specifier)) {
					ctx.importsBrokerModule = true;
				}
			}
			const decl = stmt.declaration as AstNode | null;
			if (
				decl?.type === "FunctionDeclaration" &&
				isAstNode(decl.id) &&
				typeof decl.id.name === "string"
			) {
				if (!ctx.reassignedNames.has(decl.id.name)) {
					ctx.topFunctions.set(decl.id.name, decl as FunctionLike);
					ctx.exportedFunctions.set(decl.id.name, decl as FunctionLike);
				} else {
					ctx.moduleNonFnShadows.add(decl.id.name);
				}
			} else if (decl?.type === "VariableDeclaration") {
				for (const d of (decl.declarations as AstNode[]) ?? []) {
					const init = unwrapNoAwait(d.init as AstNode | undefined);
					if (
						decl.kind === "const" &&
						isAstNode(d.id) &&
						d.id.type === "Identifier" &&
						typeof d.id.name === "string" &&
						isFunctionLike(init) &&
						!ctx.reassignedNames.has(d.id.name)
					) {
						ctx.topFunctions.set(d.id.name, init);
						ctx.exportedFunctions.set(d.id.name, init);
					}
				}
			}
		} else if (stmt.type === "ExportDefaultDeclaration") {
			const decl = stmt.declaration as AstNode | null;
			if (
				decl?.type === "FunctionDeclaration" &&
				isAstNode(decl.id) &&
				typeof decl.id.name === "string"
			) {
				if (!ctx.reassignedNames.has(decl.id.name)) {
					ctx.topFunctions.set(decl.id.name, decl as FunctionLike);
					ctx.exportedFunctions.set(decl.id.name, decl as FunctionLike);
				} else {
					ctx.moduleNonFnShadows.add(decl.id.name);
				}
			}
		} else if (stmt.type === "ExportAllDeclaration" && isAstNode(stmt.source)) {
			const specifier = String(stmt.source.value ?? "");
			if (isBrokerConnectionSpecifier(root, relPath, specifier)) {
				ctx.importsBrokerModule = true;
			}
		} else if (
			stmt.type === "FunctionDeclaration" &&
			isAstNode(stmt.id) &&
			typeof stmt.id.name === "string"
		) {
			if (!ctx.reassignedNames.has(stmt.id.name)) {
				ctx.topFunctions.set(stmt.id.name, stmt as FunctionLike);
			} else {
				ctx.moduleNonFnShadows.add(stmt.id.name);
			}
		} else if (stmt.type === "VariableDeclaration") {
			for (const d of (stmt.declarations as AstNode[]) ?? []) {
				const init = unwrapNoAwait(d.init as AstNode | undefined);
				if (
					stmt.kind === "const" &&
					isAstNode(d.id) &&
					d.id.type === "Identifier" &&
					typeof d.id.name === "string" &&
					isFunctionLike(init) &&
					!ctx.reassignedNames.has(d.id.name)
				) {
					ctx.topFunctions.set(d.id.name, init);
				}
			}
		}
	}

	// Resolve helper definitions, factory-returned helpers, and collisions before
	// any reader visits a helper in another file (scan-order independent).
	const factoryDeclNodes = new Set<AstNode>();
	const recordHelper = (
		name: string,
		fn: FunctionLike,
		nodeRef: AstNode,
	): void => {
		if (factoryDeclNodes.has(nodeRef)) return;
		factoryDeclNodes.add(nodeRef);
		const prior = ctx.declaredHelpers.get(name);
		if (
			ctx.relativeImports.has(name) ||
			ctx.reassignedNames.has(name) ||
			(prior && prior !== fn)
		) {
			ctx.ambiguousHelpers.add(name);
		} else {
			ctx.declaredHelpers.set(name, fn);
		}
	};

	walk(program, (node, parents) => {
		if (
			node.type === "FunctionDeclaration" &&
			isAstNode(node.id) &&
			typeof node.id.name === "string"
		) {
			if (!ctx.reassignedNames.has(node.id.name)) {
				recordHelper(node.id.name, node as FunctionLike, node);
			}
		} else if (
			node.type === "VariableDeclarator" &&
			isAstNode(node.id) &&
			node.id.type === "Identifier" &&
			typeof node.id.name === "string"
		) {
			const parentVarDecl = parents[parents.length - 1];
			const initFn = unwrapNoAwait(node.init as AstNode | undefined);
			if (
				parentVarDecl?.type === "VariableDeclaration" &&
				parentVarDecl.kind === "const" &&
				isFunctionLike(initFn) &&
				!ctx.reassignedNames.has(node.id.name)
			) {
				recordHelper(node.id.name, initFn, node);
			}
		}
		const moduleName =
			node.type === "ImportExpression"
				? staticString(node.source as AstNode)
				: node.type === "CallExpression" &&
						isAstNode(node.callee) &&
						node.callee.type === "Identifier" &&
						node.callee.name === "require"
					? staticString((node.arguments as AstNode[])[0])
					: null;
		if (moduleName && isBrokerConnectionSpecifier(root, relPath, moduleName))
			ctx.importsBrokerModule = true;
		if (node.type === "VariableDeclarator") {
			const init = unwrap(node.init as AstNode | undefined);
			if (!init) return undefined;
			let specifier: string | null = null;
			if (init.type === "ImportExpression") {
				specifier = staticString(init.source as AstNode | undefined);
			} else if (init.type === "CallExpression") {
				const callee = unwrapNoAwait(init.callee as AstNode | undefined);
				if (
					callee?.type === "Identifier" &&
					callee.name === "require" &&
					Array.isArray(init.arguments)
				) {
					specifier = staticString(init.arguments[0] as AstNode | undefined);
				}
			}
			if (!specifier) return undefined;
			const isBroker = isBrokerConnectionSpecifier(root, relPath, specifier);
			const isCrypto = specifier === "node:crypto" || specifier === "crypto";
			const parentVarDecl = parents[parents.length - 1];
			const isTopLevelConstDeclarator =
				parentVarDecl?.type === "VariableDeclaration" &&
				parentVarDecl.kind === "const" &&
				((parents.length === 2 && parents[0] === program) ||
					(parents.length === 3 &&
						parents[0] === program &&
						parents[1].type === "ExportNamedDeclaration"));
			if (isBroker) ctx.importsBrokerModule = true;
			if (isBrokerPackageSpecifier(specifier)) ctx.importsBrokerPackage = true;
			const id = node.id as AstNode;
			if (id.type === "Identifier" && typeof id.name === "string") {
				if (isBroker) ctx.brokerNamespaces.add(id.name);
				if (isCrypto && isTopLevelConstDeclarator) {
					ctx.cryptoNamespaces.add(id.name);
					ctx.topCryptoBoundNames.add(id.name);
				}
			} else if (id.type === "ObjectPattern") {
				for (const prop of (id.properties as AstNode[]) ?? []) {
					if (prop.type !== "Property") continue;
					const key = propertyKeyName(
						prop.key as AstNode,
						Boolean(prop.computed),
					);
					const val = prop.value as AstNode;
					if (val.type === "Identifier" && typeof val.name === "string") {
						if (isBroker && key === "connect") ctx.connectIds.add(val.name);
						if (isCrypto && isTopLevelConstDeclarator && key === "createHmac") {
							ctx.createHmacIds.add(val.name);
							ctx.topCryptoBoundNames.add(val.name);
						}
					}
				}
			}
		}
		return undefined;
	});

	// Collect all module-level non-function shadows (classes, mutable/non-function vars/lets/consts,
	// reassigned functions, and Program-level hoisted vars) once on FileContext so factories,
	// module helpers, imported helpers, and callback scopes all share identical shadow semantics.
	// Track candidate top-level `const` factory declarators separately so factory resolution never
	// erases a sibling non-function or hoisted `var` shadow of the same name.
	const nonFactoryModuleShadows = new Set<string>(ctx.moduleNonFnShadows);
	const topConstFactoryCandidates = new Map<string, AstNode>();
	const recordModuleShadow = (name: string): void => {
		ctx.moduleNonFnShadows.add(name);
		nonFactoryModuleShadows.add(name);
	};
	for (const stmt of (program.body as AstNode[]) ?? []) {
		const target = unwrapExportDecl(stmt);
		if (
			target.type === "ClassDeclaration" &&
			isAstNode(target.id) &&
			typeof target.id.name === "string"
		) {
			recordModuleShadow(target.id.name);
		} else if (
			target.type === "FunctionDeclaration" &&
			isAstNode(target.id) &&
			typeof target.id.name === "string"
		) {
			if (ctx.reassignedNames.has(target.id.name)) {
				recordModuleShadow(target.id.name);
			}
		} else if (target.type === "VariableDeclaration") {
			for (const decl of (target.declarations as AstNode[]) ?? []) {
				const init = unwrapNoAwait(decl.init as AstNode | undefined);
				if (
					target.kind === "const" &&
					isAstNode(decl.id) &&
					decl.id.type === "Identifier" &&
					typeof decl.id.name === "string" &&
					isFunctionLike(init) &&
					!ctx.reassignedNames.has(decl.id.name)
				) {
					continue;
				}
				const bound = new Set<string>();
				collectParamNames(decl.id as AstNode, bound);
				const unwrappedInit = unwrap(decl.init as AstNode | undefined);
				const isCandidateConstFactory =
					target.kind === "const" &&
					isAstNode(decl.id) &&
					decl.id.type === "Identifier" &&
					typeof decl.id.name === "string" &&
					unwrappedInit?.type === "CallExpression" &&
					!ctx.reassignedNames.has(decl.id.name) &&
					!ctx.topCryptoBoundNames.has(decl.id.name);
				if (isCandidateConstFactory && isAstNode(decl.id)) {
					const cname = decl.id.name as string;
					if (topConstFactoryCandidates.has(cname)) {
						recordModuleShadow(cname);
					} else {
						topConstFactoryCandidates.set(cname, decl);
						ctx.moduleNonFnShadows.add(cname);
					}
					continue;
				}
				for (const name of bound) {
					if (!ctx.topCryptoBoundNames.has(name)) {
						recordModuleShadow(name);
					}
				}
			}
		} else {
			const hoisted = new Set<string>();
			collectHoistedVarNames(target, hoisted);
			for (const name of hoisted) recordModuleShadow(name);
		}
	}

	const collectFactoryOpaqueBindings = (factory: FunctionLike): Set<string> => {
		const opaque = new Set<string>(ctx.moduleNonFnShadows);
		if (
			factory.type === "FunctionExpression" &&
			isAstNode(factory.id) &&
			typeof factory.id.name === "string"
		) {
			opaque.add(factory.id.name);
		}
		for (const param of factory.params) collectParamNames(param, opaque);
		if (factory.body.type === "BlockStatement") {
			walk(factory.body, (sub) => {
				if (sub !== factory.body) {
					if (
						sub.type === "FunctionDeclaration" &&
						isAstNode(sub.id) &&
						typeof sub.id.name === "string"
					) {
						opaque.add(sub.id.name);
						return false;
					}
					if (
						sub.type === "ClassDeclaration" &&
						isAstNode(sub.id) &&
						typeof sub.id.name === "string"
					) {
						opaque.add(sub.id.name);
						return false;
					}
					if (isFunctionLike(sub)) return false;
				}
				if (sub.type === "VariableDeclarator") {
					collectParamNames(sub.id as AstNode, opaque);
				} else if (sub.type === "CatchClause" && isAstNode(sub.param)) {
					collectParamNames(sub.param, opaque);
				}
				return undefined;
			});
		}
		return opaque;
	};

	const isFactoryCalleeShadowed = (
		name: string,
		parents: AstNode[],
	): boolean => {
		if (ctx.moduleNonFnShadows.has(name) || ctx.reassignedNames.has(name))
			return true;
		const checkStmtList = (stmts: AstNode[]): boolean => {
			for (const stmt of stmts) {
				if (
					(stmt.type === "FunctionDeclaration" ||
						stmt.type === "ClassDeclaration") &&
					isAstNode(stmt.id) &&
					stmt.id.name === name
				) {
					return true;
				}
				if (stmt.type === "VariableDeclaration") {
					for (const decl of (stmt.declarations as AstNode[]) ?? []) {
						const bound = new Set<string>();
						collectParamNames(decl.id as AstNode, bound);
						if (bound.has(name)) return true;
					}
				} else {
					const hoisted = new Set<string>();
					collectHoistedVarNames(stmt, hoisted);
					if (hoisted.has(name)) return true;
				}
			}
			return false;
		};
		for (let i = 1; i < parents.length; i++) {
			const ancestor = parents[i];
			if (isFunctionLike(ancestor)) {
				if (
					ancestor.type === "FunctionExpression" &&
					isAstNode(ancestor.id) &&
					ancestor.id.name === name
				) {
					return true;
				}
				const params = new Set<string>();
				for (const p of ancestor.params) collectParamNames(p, params);
				if (params.has(name)) return true;
			} else if (
				ancestor.type === "ClassExpression" &&
				isAstNode(ancestor.id) &&
				ancestor.id.name === name
			) {
				return true;
			} else if (ancestor.type === "BlockStatement") {
				if (checkStmtList((ancestor.body as AstNode[]) ?? [])) return true;
			} else if (ancestor.type === "StaticBlock") {
				if (checkStmtList((ancestor.body as AstNode[]) ?? [])) return true;
			} else if (ancestor.type === "SwitchStatement") {
				if (parents[i + 1]?.type === "SwitchCase") {
					const allCaseStmts: AstNode[] = [];
					for (const c of (ancestor.cases as AstNode[]) ?? []) {
						allCaseStmts.push(...((c.consequent as AstNode[]) ?? []));
					}
					if (checkStmtList(allCaseStmts)) return true;
				}
			} else if (ancestor.type === "SwitchCase") {
				if (checkStmtList((ancestor.consequent as AstNode[]) ?? []))
					return true;
			} else if (ancestor.type === "CatchClause" && isAstNode(ancestor.param)) {
				const bound = new Set<string>();
				collectParamNames(ancestor.param, bound);
				if (bound.has(name)) return true;
			} else if (
				ancestor.type === "ForStatement" &&
				isAstNode(ancestor.init) &&
				ancestor.init.type === "VariableDeclaration"
			) {
				if (checkStmtList([ancestor.init])) return true;
			} else if (
				(ancestor.type === "ForInStatement" ||
					ancestor.type === "ForOfStatement") &&
				isAstNode(ancestor.left) &&
				ancestor.left.type === "VariableDeclaration"
			) {
				if (checkStmtList([ancestor.left])) return true;
			}
		}
		return false;
	};

	// Resolve single-step, unshadowed, module-level `const` factory bindings in 2 passes:
	// first clear all clean top-level const factory names from ctx.moduleNonFnShadows, then
	// snapshot collectFactoryOpaqueBindings so sibling factories do not capture one another.
	const moduleFactorySnapshot = new Map(ctx.topFunctions);
	const resolvedFactories: Array<{
		node: AstNode;
		name: string;
		factory: FunctionLike;
		produced: FunctionLike;
		isTopExport: boolean;
		isCleanTop: boolean;
	}> = [];
	walk(program, (node, parents) => {
		if (
			node.type !== "VariableDeclarator" ||
			!isAstNode(node.id) ||
			node.id.type !== "Identifier" ||
			typeof node.id.name !== "string" ||
			factoryDeclNodes.has(node)
		) {
			return undefined;
		}
		const varDecl = parents[parents.length - 1];
		if (
			varDecl?.type !== "VariableDeclaration" ||
			varDecl.kind !== "const" ||
			ctx.reassignedNames.has(node.id.name)
		) {
			return undefined;
		}
		const init = unwrap(node.init as AstNode | undefined);
		if (init?.type !== "CallExpression") return undefined;
		const callee = unwrapNoAwait(init.callee as AstNode | undefined);
		if (
			callee?.type !== "Identifier" ||
			typeof callee.name !== "string" ||
			ctx.ambiguousHelpers.has(callee.name) ||
			isFactoryCalleeShadowed(callee.name, parents)
		) {
			return undefined;
		}
		const factory = moduleFactorySnapshot.get(callee.name);
		const produced = factory ? resolveFactoryReturnFunction(factory) : null;
		if (factory && produced) {
			const maybeExport = parents[parents.length - 2];
			const isTopExport =
				maybeExport?.type === "ExportNamedDeclaration" && parents.length === 3;
			const isTopDirect = parents.length === 2;
			const isCleanTop =
				(isTopExport || isTopDirect) &&
				!nonFactoryModuleShadows.has(node.id.name) &&
				topConstFactoryCandidates.get(node.id.name) === node;
			if (isCleanTop) {
				ctx.moduleNonFnShadows.delete(node.id.name);
			}
			resolvedFactories.push({
				node,
				name: node.id.name,
				factory,
				produced,
				isTopExport,
				isCleanTop,
			});
		}
		return undefined;
	});
	for (const rf of resolvedFactories) {
		const entry: HelperEntry = {
			fn: rf.produced,
			enclosingParams: new Set<string>(),
			opaqueBindings: collectFactoryOpaqueBindings(rf.factory),
			enclosingHelpers: new Map(),
		};
		ctx.factoryBindings.set(rf.node, { name: rf.name, entry });
		recordHelper(rf.name, rf.produced, rf.node);
		if (rf.isCleanTop) {
			ctx.topFunctions.set(rf.name, rf.produced);
			if (rf.isTopExport) {
				ctx.exportedFunctions.set(rf.name, rf.produced);
				ctx.exportedHelpers.set(rf.name, entry);
			}
		}
	}

	// Propagate local type aliases and interfaces to Connection, bounded nested Connection wrappers, and Credentials.
	const MAX_WRAPPER_DEPTH = 8;
	const MAX_FIXPOINT_PASSES = 16;

	const cloneTypeShape = (shape: TypeShape, depth = 0): TypeShape => ({
		directConnection: shape.directConnection,
		wrapper:
			shape.wrapper && depth < MAX_WRAPPER_DEPTH
				? cloneWrapperShape(shape.wrapper, depth)
				: null,
	});

	const cloneWrapperShape = (shape: WrapperShape, depth = 0): WrapperShape => {
		const out: WrapperShape = new Map();
		if (depth >= MAX_WRAPPER_DEPTH) return out;
		for (const [k, v] of shape) {
			const cloned = cloneTypeShape(v, depth + 1);
			if (
				cloned.directConnection ||
				(cloned.wrapper && cloned.wrapper.size > 0)
			) {
				out.set(k, {
					directConnection: cloned.directConnection,
					wrapper:
						cloned.wrapper && cloned.wrapper.size > 0 ? cloned.wrapper : null,
				});
			}
		}
		return out;
	};

	const mergeWrapperShapes = (
		target: WrapperShape,
		source: WrapperShape,
		depth = 0,
	): boolean => {
		if (depth >= MAX_WRAPPER_DEPTH) return false;
		let updated = false;
		for (const [k, v] of source) {
			const existing = target.get(k);
			if (!existing) {
				const cloned = cloneTypeShape(v, depth + 1);
				if (
					cloned.directConnection ||
					(cloned.wrapper && cloned.wrapper.size > 0)
				) {
					target.set(k, {
						directConnection: cloned.directConnection,
						wrapper:
							cloned.wrapper && cloned.wrapper.size > 0 ? cloned.wrapper : null,
					});
					updated = true;
				}
			} else {
				if (v.directConnection && !existing.directConnection) {
					existing.directConnection = true;
					updated = true;
				}
				if (v.wrapper && depth + 1 < MAX_WRAPPER_DEPTH) {
					if (!existing.wrapper) {
						const cloned = cloneWrapperShape(v.wrapper, depth + 1);
						if (cloned.size > 0) {
							existing.wrapper = cloned;
							updated = true;
						}
					} else if (
						mergeWrapperShapes(existing.wrapper, v.wrapper, depth + 1)
					) {
						updated = true;
					}
				}
			}
		}
		return updated;
	};

	const heritageExprToTypeName = (
		expr: AstNode | undefined,
	): AstNode | null => {
		if (!expr) return null;
		if (expr.type === "Identifier") return expr;
		if (expr.type === "MemberExpression" && !expr.computed) {
			const left = heritageExprToTypeName(expr.object as AstNode | undefined);
			if (
				left &&
				isAstNode(expr.property) &&
				expr.property.type === "Identifier"
			) {
				return {
					type: "TSQualifiedName",
					left,
					right: expr.property,
				};
			}
		}
		return null;
	};

	const extractTypeWrapperShape = (
		ann: AstNode | null | undefined,
		visitedNames: Set<string> = new Set(),
		depth = 0,
	): TypeShape => {
		const empty: TypeShape = { directConnection: false, wrapper: null };
		if (!ann || depth >= MAX_WRAPPER_DEPTH) return empty;
		let inner: AstNode | undefined =
			ann.type === "TSTypeAnnotation"
				? (ann.typeAnnotation as AstNode | undefined)
				: ann;
		while (inner?.type === "TSParenthesizedType") {
			inner = inner.typeAnnotation as AstNode | undefined;
		}
		if (!inner) return empty;
		if (inner.type === "TSUnionType" || inner.type === "TSIntersectionType") {
			const merged: WrapperShape = new Map();
			let directConnection = false;
			for (const part of (inner.types as AstNode[]) ?? []) {
				const partShape = extractTypeWrapperShape(
					part,
					visitedNames,
					depth + 1,
				);
				if (partShape.directConnection) directConnection = true;
				if (partShape.wrapper)
					mergeWrapperShapes(merged, partShape.wrapper, depth);
			}
			return {
				directConnection,
				wrapper: merged.size > 0 ? merged : null,
			};
		}
		if (inner.type === "TSTypeLiteral") {
			const shape: WrapperShape = new Map();
			for (const member of (inner.members as AstNode[]) ?? []) {
				const key = propertyKeyName(
					member.key as AstNode,
					Boolean(member.computed),
				);
				if (!key) continue;
				const memberShape = extractTypeWrapperShape(
					member.typeAnnotation as AstNode | undefined,
					visitedNames,
					depth + 1,
				);
				if (memberShape.directConnection || memberShape.wrapper) {
					shape.set(key, memberShape);
				}
			}
			return {
				directConnection: false,
				wrapper: shape.size > 0 ? shape : null,
			};
		}
		if (
			inner.type === "TSTypeReference" &&
			isAstNode(inner.typeName) &&
			inner.typeName.type === "Identifier" &&
			typeof inner.typeName.name === "string"
		) {
			const refName = inner.typeName.name;
			if (WRAPPER_UTILITY_TYPES.has(refName)) {
				const typeArgContainer = (inner.typeArguments ??
					inner.typeParameters) as AstNode | undefined;
				const typeArg = ((typeArgContainer?.params as AstNode[]) ?? [])[0];
				return typeArg
					? extractTypeWrapperShape(typeArg, visitedNames, depth + 1)
					: empty;
			}
			if (ctx.connectionWrapperTypes.has(refName)) {
				if (visitedNames.has(refName)) return empty;
				const refShape = ctx.connectionWrapperTypes.get(refName);
				return {
					directConnection: ctx.connectionTypeNames.has(refName),
					wrapper: refShape ? cloneWrapperShape(refShape, depth + 1) : null,
				};
			}
		}
		if (
			typeReferencesAny(
				inner,
				ctx.connectionTypeNames,
				ctx.brokerNamespaces,
				ctx.connectIds,
			)
		) {
			return { directConnection: true, wrapper: null };
		}
		return empty;
	};

	const mergeNamedWrapperType = (
		name: string,
		shape: WrapperShape,
	): boolean => {
		if (shape.size === 0) return false;
		const existing = ctx.connectionWrapperTypes.get(name);
		if (!existing) {
			const cloned = cloneWrapperShape(shape, 0);
			if (cloned.size === 0) return false;
			ctx.connectionWrapperTypes.set(name, cloned);
			return true;
		}
		return mergeWrapperShapes(existing, shape, 0);
	};

	let changed = true;
	for (let pass = 0; changed && pass < MAX_FIXPOINT_PASSES; pass++) {
		changed = false;
		walk(program, (node) => {
			if (
				node.type === "TSInterfaceDeclaration" &&
				isAstNode(node.id) &&
				typeof node.id.name === "string" &&
				isAstNode(node.body)
			) {
				const ifaceName = node.id.name;
				const shape: WrapperShape = new Map();
				const visited = new Set([ifaceName]);
				let extendsDirectConnection = false;
				for (const heritage of (node.extends as AstNode[]) ?? []) {
					const typeName = heritageExprToTypeName(
						heritage.expression as AstNode | undefined,
					);
					if (!typeName) continue;
					const synthRef: AstNode = {
						type: "TSTypeReference",
						typeName,
						typeArguments: heritage.typeArguments ?? heritage.typeParameters,
					};
					const baseShape = extractTypeWrapperShape(synthRef, visited, 0);
					if (baseShape.directConnection) extendsDirectConnection = true;
					if (baseShape.wrapper)
						mergeWrapperShapes(shape, baseShape.wrapper, 0);
				}
				for (const member of (node.body.body as AstNode[]) ?? []) {
					const key = propertyKeyName(
						member.key as AstNode,
						Boolean(member.computed),
					);
					if (!key) continue;
					const memberShape = extractTypeWrapperShape(
						member.typeAnnotation as AstNode | undefined,
						visited,
						1,
					);
					if (memberShape.directConnection || memberShape.wrapper) {
						shape.set(key, memberShape);
					}
				}
				if (
					extendsDirectConnection &&
					!ctx.connectionTypeNames.has(ifaceName)
				) {
					ctx.connectionTypeNames.add(ifaceName);
					changed = true;
				}
				if (mergeNamedWrapperType(ifaceName, shape)) changed = true;
				return undefined;
			}
			if (
				node.type === "TSTypeAliasDeclaration" &&
				isAstNode(node.id) &&
				typeof node.id.name === "string"
			) {
				const name = node.id.name;
				const ann = node.typeAnnotation as AstNode | undefined;
				const extracted = extractTypeWrapperShape(ann, new Set([name]), 0);
				if (extracted.wrapper && mergeNamedWrapperType(name, extracted.wrapper))
					changed = true;
				if (extracted.directConnection && !ctx.connectionTypeNames.has(name)) {
					ctx.connectionTypeNames.add(name);
					changed = true;
				}
				if (
					!ctx.credentialsTypeNames.has(name) &&
					typeReferencesAny(
						ann,
						ctx.credentialsTypeNames,
						ctx.brokerNamespaces,
						ctx.connectIds,
					)
				) {
					ctx.credentialsTypeNames.add(name);
					changed = true;
				}
			}
			return undefined;
		});
	}

	cache.set(relPath, ctx);
	return { context: ctx };
}

function isCreateHmacCallee(callee: AstNode | null, ctx: FileContext): boolean {
	if (!callee) return false;
	if (callee.type === "Identifier" && typeof callee.name === "string") {
		return ctx.createHmacIds.has(callee.name);
	}
	if (callee.type === "MemberExpression") {
		const obj = unwrapNoAwait(callee.object as AstNode | undefined);
		const prop = propertyKeyName(
			callee.property as AstNode | undefined,
			Boolean(callee.computed),
		);
		if (
			obj?.type === "Identifier" &&
			typeof obj.name === "string" &&
			ctx.cryptoNamespaces.has(obj.name) &&
			prop === "createHmac"
		) {
			return true;
		}
	}
	return false;
}

function isConnectCallee(callee: AstNode | null, ctx: FileContext): boolean {
	if (!callee) return false;
	if (callee.type === "Identifier" && typeof callee.name === "string") {
		return ctx.connectIds.has(callee.name);
	}
	if (callee.type === "MemberExpression") {
		const obj = unwrapNoAwait(callee.object as AstNode | undefined);
		const prop = propertyKeyName(
			callee.property as AstNode | undefined,
			Boolean(callee.computed),
		);
		if (
			obj?.type === "Identifier" &&
			typeof obj.name === "string" &&
			ctx.brokerNamespaces.has(obj.name) &&
			prop === "connect"
		) {
			return true;
		}
	}
	return false;
}

function isBearerTemplateOrConcat(
	node: AstNode,
	evalTaint: (expr: AstNode | null | undefined) => TaintState | null,
): boolean {
	const unwrapped = unwrapNoAwait(node);
	if (!unwrapped) return false;
	if (unwrapped.type === "TemplateLiteral") {
		const quasis = unwrapped.quasis as AstNode[];
		const expressions = unwrapped.expressions as AstNode[];
		if (expressions.length === 1 && quasis.length === 2) {
			const head = (quasis[0].value as { cooked?: string })?.cooked ?? "";
			const tail = (quasis[1].value as { cooked?: string })?.cooked ?? "";
			const t = evalTaint(expressions[0]);
			if (
				head === "Bearer " &&
				tail === "" &&
				t &&
				t.kinds.size === 1 &&
				t.kinds.has("token") &&
				!t.wholeObject
			) {
				return true;
			}
		}
	}
	if (unwrapped.type === "BinaryExpression" && unwrapped.operator === "+") {
		const left = staticString(unwrapped.left as AstNode | undefined);
		const t = evalTaint(unwrapped.right as AstNode | undefined);
		if (
			left === "Bearer " &&
			t &&
			t.kinds.size === 1 &&
			t.kinds.has("token") &&
			!t.wholeObject
		) {
			return true;
		}
	}
	return false;
}

function isSafeRequestInit(
	initNode: AstNode | null | undefined,
	headersProp: AstNode,
	authProp: AstNode,
): boolean {
	const init = unwrapNoAwait(initNode);
	if (init?.type !== "ObjectExpression") return false;
	const seen = new Set<string>();
	let hasRedirectError = false;
	let hasCredentialsOmit = false;
	let hasMatchingHeaders = false;
	for (const prop of (init.properties as AstNode[]) ?? []) {
		if (prop.type !== "Property") return false;
		const key = propertyKeyName(prop.key as AstNode, Boolean(prop.computed));
		if (!key || seen.has(key)) return false;
		seen.add(key);
		if (key === "redirect" && staticString(prop.value as AstNode) === "error") {
			hasRedirectError = true;
		} else if (
			key === "credentials" &&
			staticString(prop.value as AstNode) === "omit"
		) {
			hasCredentialsOmit = true;
		} else if (key === "headers" && prop === headersProp) {
			const authKey = propertyKeyName(
				authProp.key as AstNode,
				Boolean(authProp.computed),
			);
			if (authKey && authKey.toLowerCase() === "authorization") {
				hasMatchingHeaders = true;
			}
		}
	}
	return hasRedirectError && hasCredentialsOmit && hasMatchingHeaders;
}

function isInjectedCallback(
	callee: AstNode | null,
	injectedParams: Set<string>,
): boolean {
	if (!callee) return false;
	if (callee.type === "Identifier" && typeof callee.name === "string") {
		return injectedParams.has(callee.name);
	}
	if (callee.type === "MemberExpression") {
		const rootObj = unwrapNoAwait(callee.object as AstNode | undefined);
		if (rootObj?.type === "Identifier" && typeof rootObj.name === "string") {
			return injectedParams.has(rootObj.name);
		}
	}
	return false;
}

function joinBinding(
	map: Map<string, TaintState>,
	name: string,
	next: TaintState,
) {
	map.set(name, mergeTaint(map.get(name) ?? null, next) ?? next);
}

// Each join can only add kinds, lose whole-object specificity, or lose formatting.
function bindingWeight(map: Map<string, TaintState>) {
	let weight = 0;
	for (const t of map.values())
		weight +=
			1 + t.kinds.size + Number(!t.wholeObject) + Number(!t.bearerFormatted);
	return weight;
}

function bindPatternTaint(
	pattern: AstNode | null | undefined,
	sourceTaint: TaintState | null,
	taintMap: Map<string, TaintState>,
	observedCredentials: Set<CredentialKind>,
	claimedWebhookNodes: Set<AstNode>,
	evalTaint?: (node: AstNode | null | undefined) => TaintState | null,
): void {
	const unwrappedPattern = unwrapNoAwait(pattern);
	if (!unwrappedPattern) return;
	if (unwrappedPattern !== pattern) {
		bindPatternTaint(
			unwrappedPattern,
			sourceTaint,
			taintMap,
			observedCredentials,
			claimedWebhookNodes,
			evalTaint,
		);
		return;
	}
	if (pattern.type === "TSParameterProperty") {
		bindPatternTaint(
			pattern.parameter as AstNode,
			sourceTaint,
			taintMap,
			observedCredentials,
			claimedWebhookNodes,
			evalTaint,
		);
		return;
	}
	if (pattern.type === "RestElement") {
		if (!sourceTaint) {
			bindPatternTaint(
				pattern.argument as AstNode,
				null,
				taintMap,
				observedCredentials,
				claimedWebhookNodes,
				evalTaint,
			);
			return;
		}
		for (const k of sourceTaint.kinds) observedCredentials.add(k);
		bindPatternTaint(
			pattern.argument as AstNode,
			makeTaint(sourceTaint.kinds),
			taintMap,
			observedCredentials,
			claimedWebhookNodes,
			evalTaint,
		);
		return;
	}
	if (pattern.type === "Identifier" && typeof pattern.name === "string") {
		if (!sourceTaint) return;
		joinBinding(taintMap, pattern.name, sourceTaint);
		if (!sourceTaint.wholeObject) {
			for (const k of sourceTaint.kinds) observedCredentials.add(k);
		}
		return;
	}
	if (pattern.type === "MemberExpression") {
		if (!sourceTaint) return;
		const target = unwrap(pattern.object as AstNode | undefined);
		if (target?.type === "Identifier" && typeof target.name === "string") {
			joinBinding(
				taintMap,
				target.name,
				makeTaint(sourceTaint.kinds, false, false),
			);
		}
		if (!sourceTaint.wholeObject) {
			for (const k of sourceTaint.kinds) observedCredentials.add(k);
		}
		return;
	}
	if (pattern.type === "AssignmentPattern") {
		const defaultTaint = evalTaint
			? evalTaint(pattern.right as AstNode | undefined)
			: null;
		const effective = mergeTaint(sourceTaint, defaultTaint);
		bindPatternTaint(
			pattern.left as AstNode,
			effective,
			taintMap,
			observedCredentials,
			claimedWebhookNodes,
			evalTaint,
		);
		return;
	}
	if (pattern.type === "ObjectPattern" && sourceTaint?.wholeObject) {
		const extracted = new Set<CredentialKind>();
		for (const prop of (pattern.properties as AstNode[]) ?? []) {
			if (prop.type === "Property") {
				const key = propertyKeyName(
					prop.key as AstNode,
					Boolean(prop.computed),
				);
				if (key === "token") {
					extracted.add("token");
					observedCredentials.add("token");
					bindPatternTaint(
						prop.value as AstNode,
						makeTaint(["token"]),
						taintMap,
						observedCredentials,
						claimedWebhookNodes,
						evalTaint,
					);
				} else if (key === "webhookKey") {
					claimedWebhookNodes.add(prop);
					if (isAstNode(prop.key)) claimedWebhookNodes.add(prop.key);
					extracted.add("webhookKey");
					observedCredentials.add("webhookKey");
					bindPatternTaint(
						prop.value as AstNode,
						makeTaint(["webhookKey"]),
						taintMap,
						observedCredentials,
						claimedWebhookNodes,
						evalTaint,
					);
				} else if (key === null && prop.computed) {
					// Dynamic computed destructuring on Credentials: conservatively taint both.
					observedCredentials.add("token");
					observedCredentials.add("webhookKey");
					bindPatternTaint(
						prop.value as AstNode,
						makeTaint(["token", "webhookKey"]),
						taintMap,
						observedCredentials,
						claimedWebhookNodes,
						evalTaint,
					);
				} else {
					// Non-credential property on a whole Credentials object can still carry a tainted default.
					bindPatternTaint(
						prop.value as AstNode,
						null,
						taintMap,
						observedCredentials,
						claimedWebhookNodes,
						evalTaint,
					);
				}
			} else if (prop.type === "RestElement") {
				const remaining: CredentialKind[] = [];
				for (const k of ["token", "webhookKey"] as const) {
					if (!extracted.has(k)) remaining.push(k);
				}
				if (remaining.length > 0) {
					for (const k of remaining) observedCredentials.add(k);
					bindPatternTaint(
						prop.argument as AstNode,
						makeTaint(remaining, true),
						taintMap,
						observedCredentials,
						claimedWebhookNodes,
						evalTaint,
					);
				}
			}
		}
		return;
	}
	if (pattern.type === "ObjectPattern") {
		for (const prop of (pattern.properties as AstNode[]) ?? []) {
			if (prop.type === "Property") {
				bindPatternTaint(
					prop.value as AstNode,
					sourceTaint,
					taintMap,
					observedCredentials,
					claimedWebhookNodes,
					evalTaint,
				);
			} else if (prop.type === "RestElement") {
				bindPatternTaint(
					prop.argument as AstNode,
					sourceTaint,
					taintMap,
					observedCredentials,
					claimedWebhookNodes,
					evalTaint,
				);
			}
		}
		return;
	}
	if (pattern.type === "ArrayPattern") {
		for (const elem of (pattern.elements as (AstNode | null)[]) ?? []) {
			bindPatternTaint(
				elem,
				sourceTaint,
				taintMap,
				observedCredentials,
				claimedWebhookNodes,
				evalTaint,
			);
		}
	}
}

const CALLBACK_RECEIVER_METHODS = new Set([
	"forEach",
	"map",
	"flatMap",
	"filter",
	"find",
	"findIndex",
	"findLast",
	"findLastIndex",
	"some",
	"every",
	"reduce",
	"reduceRight",
	"sort",
	"toSorted",
	"replace",
	"replaceAll",
	"match",
	"matchAll",
	"search",
	"split",
	"then",
	"catch",
	"finally",
]);

const SYMBOL_MATCH_STRING_METHODS = new Set([
	"match",
	"matchAll",
	"search",
	"split",
]);

function isStaticStringOrRegexLiteral(
	node: AstNode | null | undefined,
): boolean {
	const target = unwrapNoAwait(node);
	if (!target) return false;
	if (staticString(target) !== null) return true;
	return (
		target.type === "Literal" &&
		typeof target.regex === "object" &&
		target.regex !== null
	);
}

const TS_TYPE_ONLY_PARENT_TYPES = new Set([
	"TSTypeReference",
	"TSTypeQuery",
	"TSQualifiedName",
	"TSImportType",
	"TSInterfaceDeclaration",
	"TSTypeAliasDeclaration",
	"TSTypeParameter",
	"TSPropertySignature",
	"TSMethodSignature",
	"TSTypeAnnotation",
	"TSTypeLiteral",
	"TSTypePredicate",
]);

function isTypeOnlyIdentifierPosition(parent: AstNode | undefined): boolean {
	return Boolean(parent?.type && TS_TYPE_ONLY_PARENT_TYPES.has(parent.type));
}

function walkParamValueExpressions(
	params: AstNode[],
	visitor: (node: AstNode, parents: AstNode[]) => undefined | false,
): void {
	const scanParam = (
		pNode: AstNode | null | undefined,
		pParents: AstNode[],
	): void => {
		if (!pNode) return;
		const nextParents = [...pParents, pNode];
		if (pNode.type === "TSParameterProperty") {
			scanParam(pNode.parameter as AstNode | undefined, nextParents);
		} else if (pNode.type === "AssignmentPattern") {
			scanParam(pNode.left as AstNode | undefined, nextParents);
			if (isAstNode(pNode.right)) {
				walk(pNode.right, visitor, nextParents);
			}
		} else if (pNode.type === "ObjectPattern") {
			for (const prop of (pNode.properties as AstNode[]) ?? []) {
				scanParam(prop, nextParents);
			}
		} else if (pNode.type === "Property") {
			if (pNode.computed && isAstNode(pNode.key)) {
				walk(pNode.key, visitor, nextParents);
			}
			scanParam(pNode.value as AstNode | undefined, nextParents);
		} else if (pNode.type === "ArrayPattern") {
			for (const elem of (pNode.elements as (AstNode | null)[]) ?? []) {
				if (elem) scanParam(elem, nextParents);
			}
		} else if (pNode.type === "RestElement") {
			scanParam(pNode.argument as AstNode | undefined, nextParents);
		}
	};
	for (const param of params) {
		scanParam(param, []);
	}
}

function collectNestedBlockShadowNames(stmt: AstNode, out: Set<string>): void {
	walk(stmt, (sub) => {
		if (
			sub.type === "FunctionDeclaration" &&
			isAstNode(sub.id) &&
			typeof sub.id.name === "string"
		) {
			out.add(sub.id.name);
			return false;
		}
		if (
			(sub.type === "ClassDeclaration" || sub.type === "ClassExpression") &&
			isAstNode(sub.id) &&
			typeof sub.id.name === "string"
		) {
			out.add(sub.id.name);
			return undefined;
		}
		if (isFunctionLike(sub)) return false;
		if (sub.type === "VariableDeclarator") {
			collectParamNames(sub.id as AstNode, out);
		} else if (sub.type === "CatchClause" && isAstNode(sub.param)) {
			collectParamNames(sub.param, out);
		}
		return undefined;
	});
}

function buildModuleHelperMap(ctx: FileContext): Map<string, HelperEntry> {
	const helpers = new Map<string, HelperEntry>();
	const statements = (ctx.program.body as AstNode[]) ?? [];
	for (const stmt of statements) {
		const target = unwrapExportDecl(stmt);
		if (
			target.type === "FunctionDeclaration" &&
			isAstNode(target.id) &&
			typeof target.id.name === "string"
		) {
			if (
				ctx.moduleNonFnShadows.has(target.id.name) ||
				ctx.reassignedNames.has(target.id.name)
			)
				continue;
			helpers.set(target.id.name, {
				fn: target as FunctionLike,
				enclosingParams: new Set<string>(),
				opaqueBindings: new Set<string>(ctx.moduleNonFnShadows),
				enclosingHelpers: helpers,
			});
		} else if (target.type === "VariableDeclaration") {
			for (const decl of (target.declarations as AstNode[]) ?? []) {
				const fb = ctx.factoryBindings.get(decl);
				if (fb) {
					if (
						target.kind !== "const" ||
						ctx.moduleNonFnShadows.has(fb.name) ||
						ctx.reassignedNames.has(fb.name)
					)
						continue;
					helpers.set(fb.name, {
						fn: fb.entry.fn,
						enclosingParams: new Set<string>(),
						opaqueBindings: new Set<string>([
							...ctx.moduleNonFnShadows,
							...fb.entry.opaqueBindings,
						]),
						enclosingHelpers: helpers,
					});
					continue;
				}
				const init = unwrapNoAwait(decl.init as AstNode | undefined);
				if (
					target.kind === "const" &&
					isAstNode(decl.id) &&
					decl.id.type === "Identifier" &&
					typeof decl.id.name === "string" &&
					isFunctionLike(init) &&
					!ctx.reassignedNames.has(decl.id.name)
				) {
					if (ctx.moduleNonFnShadows.has(decl.id.name)) continue;
					helpers.set(decl.id.name, {
						fn: init,
						enclosingParams: new Set<string>(),
						opaqueBindings: new Set<string>(ctx.moduleNonFnShadows),
						enclosingHelpers: helpers,
					});
				}
			}
		}
	}
	return helpers;
}

function analyzeCallbackTaint(
	ctx: FileContext,
	fn: FunctionLike,
	initialParamTaints: Map<number, TaintState>,
	localFunctions: Map<string, HelperEntry>,
	injectedParams: Set<string>,
	symbol: string,
	cache: Map<string, FileContext>,
	visitedHelpers: Set<string>,
	opaqueBindings: Set<string> = new Set<string>(),
): {
	observedCredentials: Set<CredentialKind>;
	destinations: Map<CredentialKind, Set<DestinationClass>>;
} {
	const taintMap = new Map<string, TaintState>();
	const observedCredentials = new Set<CredentialKind>();
	const destinations = new Map<CredentialKind, Set<DestinationClass>>();

	const record = (
		kinds: Iterable<CredentialKind>,
		dest: DestinationClass,
	): void => {
		for (const kind of kinds) {
			observedCredentials.add(kind);
			let set = destinations.get(kind);
			if (!set) {
				set = new Set<DestinationClass>();
				destinations.set(kind, set);
			}
			set.add(dest);
		}
	};

	for (const [paramIndex, state] of initialParamTaints) {
		const param = fn.params[paramIndex];
		if (!param || param.type === "RestElement") {
			record(state.kinds, "unclassified.exit");
			if (!param) continue;
		}
		bindPatternTaint(
			param,
			state,
			taintMap,
			observedCredentials,
			ctx.claimedWebhookNodes,
		);
	}

	// Build strictly lexical helper and shadowing maps for fn without re-inserting shadowed topFunctions.
	const scopedFunctions = new Map<string, HelperEntry>(localFunctions);
	const effectiveInjected = new Set<string>(injectedParams);
	const shadowedByNonFunction = new Set<string>();
	const effectiveOpaque = new Set<string>(opaqueBindings);

	// Named FunctionExpression self-binding and own parameters shadow any outer helpers,
	// opaque bindings, or caller injectedParams (including createHmac and global no-ops).
	if (
		fn.type === "FunctionExpression" &&
		isAstNode(fn.id) &&
		typeof fn.id.name === "string"
	) {
		scopedFunctions.delete(fn.id.name);
		effectiveInjected.delete(fn.id.name);
		effectiveOpaque.delete(fn.id.name);
		shadowedByNonFunction.add(fn.id.name);
	}
	const ownParams = new Set<string>();
	for (const param of fn.params) collectParamNames(param, ownParams);
	for (const p of ownParams) {
		scopedFunctions.delete(p);
		effectiveInjected.delete(p);
		effectiveOpaque.delete(p);
		shadowedByNonFunction.add(p);
	}

	// Track local functions directly declared inside fn.body for returned-closure alias tracing.
	const fnLocalFunctions = new Map<string, FunctionLike>();

	// Inspect fn.params and fn.body (including expression-bodied arrows, ClassDeclaration.superClass,
	// VariableDeclarator.id, and BlockStatement direct declarations in 2 passes) so nested ClassExpression.id
	// and StaticBlock bindings always shadow outer helpers, createHmac, and global allowlists.
	const collectBodyDirectDeclarations = (bodyNode: AstNode): void => {
		const applyNestedShadows = (target: AstNode | null | undefined): void => {
			if (!target) return;
			const nestedShadows = new Set<string>();
			collectNestedBlockShadowNames(target, nestedShadows);
			for (const nestedName of nestedShadows) {
				scopedFunctions.delete(nestedName);
				effectiveInjected.delete(nestedName);
				effectiveOpaque.delete(nestedName);
				shadowedByNonFunction.add(nestedName);
			}
		};
		for (const param of fn.params) {
			applyNestedShadows(param);
		}
		if (bodyNode.type !== "BlockStatement") {
			applyNestedShadows(bodyNode);
			return;
		}
		const statements = (bodyNode.body as AstNode[]) ?? [];

		// Pass 1: collect all non-function direct declarations, mutable/reassigned bindings, classes, and nested-block declarations as shadows.
		for (const stmt of statements) {
			if (stmt.type === "FunctionDeclaration") {
				if (
					isAstNode(stmt.id) &&
					typeof stmt.id.name === "string" &&
					ctx.reassignedNames.has(stmt.id.name)
				) {
					scopedFunctions.delete(stmt.id.name);
					effectiveInjected.delete(stmt.id.name);
					effectiveOpaque.delete(stmt.id.name);
					shadowedByNonFunction.add(stmt.id.name);
				}
				continue;
			}
			if (
				stmt.type === "ClassDeclaration" &&
				isAstNode(stmt.id) &&
				typeof stmt.id.name === "string"
			) {
				const name = stmt.id.name;
				scopedFunctions.delete(name);
				effectiveInjected.delete(name);
				effectiveOpaque.delete(name);
				shadowedByNonFunction.add(name);
				applyNestedShadows(stmt.superClass as AstNode | undefined);
				applyNestedShadows(stmt.body as AstNode | undefined);
			} else if (stmt.type === "VariableDeclaration") {
				for (const decl of (stmt.declarations as AstNode[]) ?? []) {
					applyNestedShadows(decl.id as AstNode | undefined);
					const init = unwrapNoAwait(decl.init as AstNode | undefined);
					if (init && !isFunctionLike(init)) {
						applyNestedShadows(init);
					}
					if (stmt.kind === "const" && ctx.factoryBindings.has(decl)) continue;
					if (
						stmt.kind === "const" &&
						isAstNode(decl.id) &&
						decl.id.type === "Identifier" &&
						typeof decl.id.name === "string" &&
						isFunctionLike(init) &&
						!ctx.reassignedNames.has(decl.id.name)
					) {
						continue;
					}
					const nonFnNames = new Set<string>();
					collectParamNames(decl.id as AstNode, nonFnNames);
					for (const name of nonFnNames) {
						scopedFunctions.delete(name);
						effectiveInjected.delete(name);
						effectiveOpaque.delete(name);
						shadowedByNonFunction.add(name);
					}
				}
			} else {
				applyNestedShadows(stmt);
			}
		}

		// Pass 2: register direct unreassigned function declarations, const function-valued declarators, and const factory bindings.
		const addedHere: HelperEntry[] = [];
		for (const stmt of statements) {
			if (
				stmt.type === "FunctionDeclaration" &&
				isAstNode(stmt.id) &&
				typeof stmt.id.name === "string"
			) {
				const name = stmt.id.name;
				fnLocalFunctions.set(name, stmt as FunctionLike);
				if (
					!ownParams.has(name) &&
					!shadowedByNonFunction.has(name) &&
					!ctx.reassignedNames.has(name)
				) {
					effectiveInjected.delete(name);
					effectiveOpaque.delete(name);
					const entry: HelperEntry = {
						fn: stmt as FunctionLike,
						enclosingParams: new Set(effectiveInjected),
						opaqueBindings: new Set([
							...effectiveOpaque,
							...shadowedByNonFunction,
						]),
						enclosingHelpers: new Map(scopedFunctions),
					};
					scopedFunctions.set(name, entry);
					addedHere.push(entry);
				} else {
					scopedFunctions.delete(name);
					shadowedByNonFunction.add(name);
				}
			} else if (stmt.type === "VariableDeclaration") {
				for (const decl of (stmt.declarations as AstNode[]) ?? []) {
					const fb =
						stmt.kind === "const" ? ctx.factoryBindings.get(decl) : undefined;
					if (fb) {
						fnLocalFunctions.set(fb.name, fb.entry.fn);
						if (
							!ownParams.has(fb.name) &&
							!shadowedByNonFunction.has(fb.name) &&
							!ctx.reassignedNames.has(fb.name)
						) {
							effectiveInjected.delete(fb.name);
							effectiveOpaque.delete(fb.name);
							scopedFunctions.set(fb.name, {
								fn: fb.entry.fn,
								enclosingParams: new Set<string>(),
								opaqueBindings: new Set(fb.entry.opaqueBindings),
								enclosingHelpers: buildModuleHelperMap(ctx),
							});
						} else {
							scopedFunctions.delete(fb.name);
							shadowedByNonFunction.add(fb.name);
						}
						continue;
					}
					const init = unwrapNoAwait(decl.init as AstNode | undefined);
					if (
						stmt.kind === "const" &&
						isAstNode(decl.id) &&
						decl.id.type === "Identifier" &&
						typeof decl.id.name === "string" &&
						isFunctionLike(init) &&
						!ctx.reassignedNames.has(decl.id.name)
					) {
						const name = decl.id.name;
						fnLocalFunctions.set(name, init);
						if (!ownParams.has(name) && !shadowedByNonFunction.has(name)) {
							effectiveInjected.delete(name);
							effectiveOpaque.delete(name);
							const entry: HelperEntry = {
								fn: init,
								enclosingParams: new Set(effectiveInjected),
								opaqueBindings: new Set([
									...effectiveOpaque,
									...shadowedByNonFunction,
								]),
								enclosingHelpers: new Map(scopedFunctions),
							};
							scopedFunctions.set(name, entry);
							addedHere.push(entry);
						} else {
							scopedFunctions.delete(name);
							shadowedByNonFunction.add(name);
						}
					}
				}
			}
		}

		// Finalize sibling snapshots so every direct local helper sees the complete shadow/helper state.
		for (const entry of addedHere) {
			entry.enclosingParams = new Set(effectiveInjected);
			entry.opaqueBindings = new Set([
				...effectiveOpaque,
				...shadowedByNonFunction,
			]);
			entry.enclosingHelpers = new Map(scopedFunctions);
		}
	};
	collectBodyDirectDeclarations(fn.body);

	const evalTaintWith = (
		rootExpr: AstNode | null | undefined,
		allowArguments: boolean,
	): TaintState | null => {
		const evalTaint = (node: AstNode | null | undefined): TaintState | null => {
			const expr = unwrap(node);
			if (!expr) return null;
			if (expr.type === "Identifier" && typeof expr.name === "string") {
				if (
					allowArguments &&
					expr.name === "arguments" &&
					initialParamTaints.size > 0
				) {
					return makeTaint(
						[...initialParamTaints.values()].flatMap((t) => [...t.kinds]),
						false,
					);
				}
				const t = taintMap.get(expr.name);
				return t ? cloneTaint(t) : null;
			}
			if (expr.type === "MemberExpression") {
				const objTaint = evalTaint(expr.object as AstNode | undefined);
				if (!objTaint) return null;
				const key = propertyKeyName(
					expr.property as AstNode | undefined,
					Boolean(expr.computed),
				);
				if (objTaint.wholeObject) {
					if (key === "token") {
						observedCredentials.add("token");
						return makeTaint(["token"]);
					}
					if (key === "webhookKey") {
						ctx.claimedWebhookNodes.add(expr);
						observedCredentials.add("webhookKey");
						return makeTaint(["webhookKey"]);
					}
					if (key === null && expr.computed) {
						observedCredentials.add("token");
						observedCredentials.add("webhookKey");
						return makeTaint(["token", "webhookKey"]);
					}
					return null;
				}
				return key === "length" || key === "byteLength"
					? null
					: makeTaint(objTaint.kinds);
			}
			if (expr.type === "TemplateLiteral") {
				if (isBearerTemplateOrConcat(expr, evalTaint)) {
					return makeTaint(["token"], false, true);
				}
				let combined: TaintState | null = null;
				for (const sub of (expr.expressions as AstNode[]) ?? []) {
					combined = mergeTaint(combined, evalTaint(sub));
				}
				return combined ? makeTaint(combined.kinds, false, false) : null;
			}
			if (expr.type === "BinaryExpression" && expr.operator === "+") {
				if (isBearerTemplateOrConcat(expr, evalTaint)) {
					return makeTaint(["token"], false, true);
				}
				const combined = mergeTaint(
					evalTaint(expr.left as AstNode),
					evalTaint(expr.right as AstNode),
				);
				return combined ? makeTaint(combined.kinds, false, false) : null;
			}
			if (expr.type === "ObjectExpression") {
				let hasWholeSpread = false;
				let hasNonWholeTaint = false;
				let combined: TaintState | null = null;
				for (const prop of (expr.properties as AstNode[]) ?? []) {
					if (prop.type === "SpreadElement") {
						const st = evalTaint(prop.argument as AstNode);
						if (st) {
							if (st.wholeObject) hasWholeSpread = true;
							else hasNonWholeTaint = true;
							combined = mergeTaint(combined, st);
						}
					} else if (prop.type === "Property") {
						if (prop.computed) {
							const kt = evalTaint(prop.key as AstNode);
							if (kt) {
								hasNonWholeTaint = true;
								combined = mergeTaint(combined, kt);
							}
						}
						const vt = evalTaint(prop.value as AstNode);
						if (vt) {
							hasNonWholeTaint = true;
							combined = mergeTaint(combined, vt);
						}
					}
				}
				return combined
					? makeTaint(
							combined.kinds,
							hasWholeSpread && !hasNonWholeTaint,
							false,
						)
					: null;
			}
			if (expr.type === "ArrayExpression") {
				let combined: TaintState | null = null;
				for (const elem of (expr.elements as (AstNode | null)[]) ?? []) {
					if (!elem) continue;
					const target =
						elem.type === "SpreadElement" ? (elem.argument as AstNode) : elem;
					combined = mergeTaint(combined, evalTaint(target));
				}
				return combined ? makeTaint(combined.kinds, false, false) : null;
			}
			if (expr.type === "ConditionalExpression") {
				return mergeTaint(
					evalTaint(expr.consequent as AstNode),
					evalTaint(expr.alternate as AstNode),
				);
			}
			if (expr.type === "LogicalExpression") {
				return mergeTaint(
					evalTaint(expr.left as AstNode),
					evalTaint(expr.right as AstNode),
				);
			}
			if (expr.type === "ImportExpression") {
				const combined = mergeTaint(
					evalTaint(expr.source as AstNode | undefined),
					evalTaint(expr.options as AstNode | undefined),
				);
				return combined ? makeTaint(combined.kinds, false, false) : null;
			}
			if (
				expr.type === "ClassExpression" &&
				isAstNode(expr.body) &&
				Array.isArray(expr.body.body)
			) {
				let found: TaintState | null = evalTaint(
					expr.superClass as AstNode | undefined,
				);
				for (const member of expr.body.body as AstNode[]) {
					if (
						member.type === "PropertyDefinition" ||
						member.type === "AccessorProperty"
					) {
						if (member.computed)
							found = mergeTaint(found, evalTaint(member.key as AstNode));
						found = mergeTaint(found, evalTaint(member.value as AstNode));
					} else if (member.type === "StaticBlock") {
						for (const child of childNodes(member)) {
							found = mergeTaint(found, evalTaint(child));
						}
					} else if (member.type === "MethodDefinition" && member.computed) {
						found = mergeTaint(found, evalTaint(member.key as AstNode));
					}
				}
				return found ? makeTaint(found.kinds, false, false) : null;
			}
			if (expr.type === "AssignmentExpression") {
				if (expr.operator === "=") {
					return evalTaint(expr.right as AstNode | undefined);
				}
				const combined = mergeTaint(
					evalTaint(expr.left as AstNode | undefined),
					evalTaint(expr.right as AstNode | undefined),
				);
				return combined ? makeTaint(combined.kinds, false, false) : null;
			}
			if (expr.type === "SequenceExpression") {
				const exprs = (expr.expressions as AstNode[]) ?? [];
				return exprs.length > 0 ? evalTaint(exprs[exprs.length - 1]) : null;
			}
			if (expr.type === "NewExpression") {
				const callee = unwrapNoAwait(expr.callee as AstNode | undefined);
				if (
					callee?.type === "Identifier" &&
					(callee.name === "Uint8Array" || callee.name === "Buffer")
				) {
					let combined: TaintState | null = null;
					for (const arg of (expr.arguments as AstNode[]) ?? []) {
						const target =
							arg.type === "SpreadElement" ? (arg.argument as AstNode) : arg;
						combined = mergeTaint(combined, evalTaint(target));
					}
					return combined;
				}
			}
			if (expr.type === "CallExpression") {
				const callee = unwrapNoAwait(expr.callee as AstNode | undefined);
				if (callee?.type === "MemberExpression") {
					const obj = unwrapNoAwait(callee.object as AstNode | undefined);
					const prop = propertyKeyName(
						callee.property as AstNode | undefined,
						Boolean(callee.computed),
					);
					const receiver = evalTaint(obj);
					if (
						receiver &&
						!["includes", "test", "startsWith", "endsWith", "indexOf"].includes(
							prop ?? "",
						)
					)
						return makeTaint(receiver.kinds);
					if (
						obj?.type === "Identifier" &&
						obj.name === "Object" &&
						(prop === "assign" || prop === "values" || prop === "entries")
					) {
						let combined: TaintState | null = null;
						for (const arg of (expr.arguments as AstNode[]) ?? []) {
							const target =
								arg.type === "SpreadElement" ? (arg.argument as AstNode) : arg;
							combined = mergeTaint(combined, evalTaint(target));
						}
						if (combined) {
							return makeTaint(
								combined.kinds,
								prop === "assign" && combined.wholeObject,
								false,
							);
						}
					}
					if (
						obj?.type === "Identifier" &&
						obj.name === "Buffer" &&
						prop === "from"
					) {
						const arg0 = (expr.arguments as AstNode[])?.[0];
						const target =
							arg0?.type === "SpreadElement"
								? (arg0.argument as AstNode)
								: arg0;
						return evalTaint(target);
					}
				}
				if (
					callee?.type === "Identifier" &&
					callee.name === "structuredClone"
				) {
					const arg0 = (expr.arguments as AstNode[])?.[0];
					const target =
						arg0?.type === "SpreadElement" ? (arg0.argument as AstNode) : arg0;
					return evalTaint(target);
				}
			}
			return null;
		};
		return evalTaint(rootExpr);
	};
	const evalTaint = (
		node: AstNode | null | undefined,
		allowArguments = true,
	): TaintState | null => evalTaintWith(node, allowArguments);

	// Fixed-point local variable/assignment taint propagation inside fn (params + body).
	while (true) {
		const before = bindingWeight(taintMap);
		for (let i = 0; i < fn.params.length; i++) {
			const param = fn.params[i];
			const initial = initialParamTaints.get(i) ?? null;
			bindPatternTaint(
				param,
				initial,
				taintMap,
				observedCredentials,
				ctx.claimedWebhookNodes,
				evalTaint,
			);
		}
		const propagateTaintNode = (
			node: AstNode,
			parents: AstNode[],
		): undefined | false => {
			if (isFunctionLike(node)) {
				const paramEval =
					node.type === "ArrowFunctionExpression"
						? evalTaint
						: (n: AstNode | null | undefined) => evalTaint(n, false);
				for (const param of node.params) {
					bindPatternTaint(
						param,
						null,
						taintMap,
						observedCredentials,
						ctx.claimedWebhookNodes,
						paramEval,
					);
				}
			}
			if (node.type === "VariableDeclarator") {
				const initTaint = evalTaint(node.init as AstNode | undefined);
				bindPatternTaint(
					node.id as AstNode,
					initTaint,
					taintMap,
					observedCredentials,
					ctx.claimedWebhookNodes,
					evalTaint,
				);
			} else if (node.type === "CatchClause" && isAstNode(node.param)) {
				bindPatternTaint(
					node.param,
					null,
					taintMap,
					observedCredentials,
					ctx.claimedWebhookNodes,
					evalTaint,
				);
			} else if (
				node.type === "ForOfStatement" ||
				node.type === "ForInStatement"
			) {
				const rhsTaint =
					node.type === "ForOfStatement"
						? evalIterableElementTaint(
								node.right as AstNode | undefined,
								evalTaint,
							)
						: (() => {
								const t = evalTaint(node.right as AstNode | undefined);
								return t && !t.wholeObject
									? makeTaint(t.kinds, false, false)
									: null;
							})();
				const rawLeft = node.left as AstNode | undefined;
				if (rawLeft?.type === "VariableDeclaration") {
					for (const decl of (rawLeft.declarations as AstNode[]) ?? []) {
						bindPatternTaint(
							decl.id as AstNode,
							rhsTaint,
							taintMap,
							observedCredentials,
							ctx.claimedWebhookNodes,
							evalTaint,
						);
					}
				} else {
					const left = unwrapNoAwait(rawLeft);
					if (left) {
						if (left.type === "ObjectPattern" || left.type === "ArrayPattern") {
							bindPatternTaint(
								left,
								rhsTaint,
								taintMap,
								observedCredentials,
								ctx.claimedWebhookNodes,
								evalTaint,
							);
						} else if (rhsTaint) {
							if (
								left.type === "Identifier" &&
								typeof left.name === "string" &&
								isLexicallyDeclaredLocal(left.name, parents, fn)
							) {
								joinBinding(taintMap, left.name, rhsTaint);
							} else if (left.type === "MemberExpression") {
								const target = unwrap(left.object as AstNode);
								if (
									target?.type === "Identifier" &&
									typeof target.name === "string"
								) {
									joinBinding(taintMap, target.name, makeTaint(rhsTaint.kinds));
								}
								record(rhsTaint.kinds, "unclassified.exit");
							}
						}
					}
				}
			} else if (
				node.type === "ClassDeclaration" &&
				isAstNode(node.id) &&
				typeof node.id.name === "string"
			) {
				let classTaint = evalTaint(node.superClass as AstNode | undefined);
				if (isAstNode(node.body)) {
					for (const member of (node.body.body as AstNode[]) ?? []) {
						if (
							member.type === "PropertyDefinition" ||
							member.type === "AccessorProperty"
						) {
							classTaint = mergeTaint(
								classTaint,
								evalTaint(member.value as AstNode | undefined),
							);
							if (member.computed) {
								classTaint = mergeTaint(
									classTaint,
									evalTaint(member.key as AstNode | undefined),
								);
							}
						} else if (member.type === "MethodDefinition" && member.computed) {
							classTaint = mergeTaint(
								classTaint,
								evalTaint(member.key as AstNode | undefined),
							);
						}
					}
				}
				if (classTaint) {
					joinBinding(
						taintMap,
						node.id.name,
						makeTaint(classTaint.kinds, false, false),
					);
				}
			} else if (node.type === "AssignmentExpression") {
				const rightTaint = evalTaint(node.right as AstNode | undefined);
				const left = unwrapNoAwait(node.left as AstNode);
				if (!left) return undefined;
				if (left.type === "ObjectPattern" || left.type === "ArrayPattern") {
					bindPatternTaint(
						left,
						rightTaint,
						taintMap,
						observedCredentials,
						ctx.claimedWebhookNodes,
						evalTaint,
					);
				}
				if (rightTaint) {
					if (left.type === "MemberExpression") {
						const target = unwrap(left.object as AstNode);
						if (
							target?.type === "Identifier" &&
							typeof target.name === "string"
						)
							joinBinding(taintMap, target.name, makeTaint(rightTaint.kinds));
						record(rightTaint.kinds, "unclassified.exit");
					}
					if (
						left.type === "Identifier" &&
						typeof left.name === "string" &&
						isLexicallyDeclaredLocal(left.name, parents, fn)
					) {
						const assigned =
							node.operator === "="
								? rightTaint
								: makeTaint(rightTaint.kinds, false, false);
						joinBinding(taintMap, left.name, assigned);
					}
				} else if (
					node.operator !== "=" &&
					left.type === "Identifier" &&
					typeof left.name === "string" &&
					isLexicallyDeclaredLocal(left.name, parents, fn) &&
					taintMap.has(left.name)
				) {
					const existing = taintMap.get(left.name);
					if (existing) {
						joinBinding(
							taintMap,
							left.name,
							makeTaint(existing.kinds, false, false),
						);
					}
				}
			}
			return undefined;
		};
		walkParamValueExpressions(fn.params, propagateTaintNode);
		walk(fn.body, propagateTaintNode);
		if (bindingWeight(taintMap) === before) break;
	}

	// Track nodes already classified as safe Request Authorization headers so inner expressions aren't double-counted as unclassified.
	const classifiedRequestNodes = new Set<AstNode>();

	const checkPatternAssignmentEscapes = (
		pattern: AstNode | null | undefined,
		sourceTaint: TaintState | null,
		parents: AstNode[],
	): void => {
		const unwrapped = unwrapNoAwait(pattern);
		if (!unwrapped) return;
		if (unwrapped !== pattern) {
			checkPatternAssignmentEscapes(unwrapped, sourceTaint, parents);
			return;
		}
		if (pattern.type === "AssignmentPattern") {
			const effective = mergeTaint(
				sourceTaint,
				evalTaint(pattern.right as AstNode | undefined),
			);
			checkPatternAssignmentEscapes(
				pattern.left as AstNode,
				effective,
				parents,
			);
			return;
		}
		if (pattern.type === "RestElement") {
			checkPatternAssignmentEscapes(
				pattern.argument as AstNode,
				sourceTaint ? makeTaint(sourceTaint.kinds) : null,
				parents,
			);
			return;
		}
		if (pattern.type === "Identifier" && typeof pattern.name === "string") {
			if (sourceTaint && !isLexicallyDeclaredLocal(pattern.name, parents, fn)) {
				record(sourceTaint.kinds, "escape.return_or_throw");
			}
			return;
		}
		if (pattern.type === "MemberExpression") {
			if (sourceTaint) {
				record(sourceTaint.kinds, "unclassified.exit");
			}
			return;
		}
		if (pattern.type === "ObjectPattern") {
			const extracted = new Set<CredentialKind>();
			for (const prop of (pattern.properties as AstNode[]) ?? []) {
				if (prop.type === "Property") {
					if (sourceTaint?.wholeObject) {
						const key = propertyKeyName(
							prop.key as AstNode,
							Boolean(prop.computed),
						);
						if (key === "token") {
							extracted.add("token");
							checkPatternAssignmentEscapes(
								prop.value as AstNode,
								makeTaint(["token"]),
								parents,
							);
						} else if (key === "webhookKey") {
							extracted.add("webhookKey");
							checkPatternAssignmentEscapes(
								prop.value as AstNode,
								makeTaint(["webhookKey"]),
								parents,
							);
						} else if (key === null && prop.computed) {
							checkPatternAssignmentEscapes(
								prop.value as AstNode,
								makeTaint(["token", "webhookKey"]),
								parents,
							);
						} else {
							checkPatternAssignmentEscapes(
								prop.value as AstNode,
								null,
								parents,
							);
						}
					} else {
						checkPatternAssignmentEscapes(
							prop.value as AstNode,
							sourceTaint,
							parents,
						);
					}
				} else if (prop.type === "RestElement") {
					if (sourceTaint?.wholeObject) {
						const remaining = (["token", "webhookKey"] as const).filter(
							(k) => !extracted.has(k),
						);
						checkPatternAssignmentEscapes(
							prop.argument as AstNode,
							remaining.length > 0 ? makeTaint(remaining, true) : null,
							parents,
						);
					} else {
						checkPatternAssignmentEscapes(
							prop.argument as AstNode,
							sourceTaint,
							parents,
						);
					}
				}
			}
			return;
		}
		if (pattern.type === "ArrayPattern") {
			for (const elem of (pattern.elements as (AstNode | null)[]) ?? []) {
				checkPatternAssignmentEscapes(elem, sourceTaint, parents);
			}
		}
	};

	// Classify every sink across fn.params (default initializers / computed keys) and fn.body without pruning nested call arguments.
	const isGlobalShadowed = (globalName: string): boolean =>
		effectiveOpaque.has(globalName) ||
		shadowedByNonFunction.has(globalName) ||
		effectiveInjected.has(globalName) ||
		scopedFunctions.has(globalName) ||
		ctx.ambiguousHelpers.has(globalName) ||
		ctx.relativeImports.has(globalName) ||
		ctx.moduleNonFnShadows.has(globalName);

	const visitSinks = (
		node: AstNode,
		parents: AstNode[],
	): boolean | undefined => {
		// 1. CallExpression sinks
		if (node.type === "CallExpression") {
			const callee = unwrapNoAwait(node.callee as AstNode | undefined);
			const args = (node.arguments as AstNode[]) ?? [];

			// Check for injected send(new Request(url, { redirect: 'error', credentials: 'omit', headers: { Authorization: `Bearer ${token}` } }))
			if (args.length >= 1 && isInjectedCallback(callee, effectiveInjected)) {
				const firstArg = unwrapNoAwait(args[0]);
				if (
					firstArg?.type === "NewExpression" &&
					unwrapNoAwait(firstArg.callee as AstNode)?.type === "Identifier" &&
					(unwrapNoAwait(firstArg.callee as AstNode)?.name as string) ===
						"Request" &&
					!isGlobalShadowed("Request")
				) {
					for (const extra of args.slice(1)) {
						const passed = evalTaint(
							extra.type === "SpreadElement"
								? (extra.argument as AstNode)
								: extra,
						);
						if (passed) record(passed.kinds, "provider.http.non_auth_field");
					}
					const reqArgs = (firstArg.arguments as AstNode[]) ?? [];
					const urlTaint = evalTaint(reqArgs[0]);
					if (urlTaint) {
						record(urlTaint.kinds, "provider.http.non_auth_field");
					}
					const init = unwrapNoAwait(reqArgs[1]);
					// Leave indirect options, spreads and extra arguments to the
					// conservative NewExpression classifier below.
					if (
						init?.type === "ObjectExpression" &&
						reqArgs.length === 2 &&
						reqArgs[0].type !== "SpreadElement"
					) {
						classifiedRequestNodes.add(firstArg);
						for (const prop of (init.properties as AstNode[]) ?? []) {
							if (prop.type === "SpreadElement") {
								const st = evalTaint(prop.argument as AstNode);
								if (st) record(st.kinds, "provider.http.non_auth_field");
								continue;
							}
							if (prop.type !== "Property") continue;
							if (prop.computed) {
								const initKeyTaint = evalTaint(prop.key as AstNode);
								if (initKeyTaint) {
									record(initKeyTaint.kinds, "provider.http.non_auth_field");
								}
							}
							const key = propertyKeyName(
								prop.key as AstNode,
								Boolean(prop.computed),
							);
							if (key === "headers") {
								const headersObj = unwrapNoAwait(prop.value as AstNode);
								if (headersObj?.type === "ObjectExpression") {
									for (const hProp of (headersObj.properties as AstNode[]) ??
										[]) {
										if (hProp.type === "SpreadElement") {
											const st = evalTaint(hProp.argument as AstNode);
											if (st) record(st.kinds, "provider.http.non_auth_field");
											continue;
										}
										if (hProp.type !== "Property") continue;
										if (hProp.computed) {
											const headerKeyTaint = evalTaint(hProp.key as AstNode);
											if (headerKeyTaint) {
												record(
													headerKeyTaint.kinds,
													"provider.http.non_auth_field",
												);
											}
										}
										const valTaint = evalTaint(hProp.value as AstNode);
										if (!valTaint) continue;
										if (
											valTaint.bearerFormatted &&
											valTaint.kinds.size === 1 &&
											valTaint.kinds.has("token") &&
											isSafeRequestInit(init, prop, hProp)
										) {
											record(["token"], "provider.http.authorization");
										} else {
											record(valTaint.kinds, "provider.http.non_auth_field");
										}
									}
								} else {
									const ht = evalTaint(prop.value as AstNode);
									if (ht) record(ht.kinds, "provider.http.non_auth_field");
								}
							} else {
								const pt = evalTaint(prop.value as AstNode);
								if (pt) record(pt.kinds, "provider.http.non_auth_field");
							}
						}
					}
					return undefined;
				}
			}

			// Evaluate tainted arguments for all other CallExpressions.
			const taintedArgs: Array<{ index: number; taint: TaintState }> = [];
			for (let i = 0; i < args.length; i++) {
				const argNode =
					args[i].type === "SpreadElement"
						? (args[i].argument as AstNode)
						: args[i];
				const t = evalTaint(argNode);
				if (t) taintedArgs.push({ index: i, taint: t });
			}

			// Always inspect calls on a tainted receiver (even when another argument is also tainted).
			// Fail closed immediately on dynamically computed method names and on any callback-taking
			// method invoked on tainted data (except static string literal replace/replaceAll).
			if (callee?.type === "MemberExpression") {
				const receiverTaint = evalTaint(callee.object as AstNode | undefined);
				if (receiverTaint) {
					const methodProp = propertyKeyName(
						callee.property as AstNode | undefined,
						Boolean(callee.computed),
					);
					if (callee.computed && methodProp === null) {
						record(receiverTaint.kinds, "unclassified.exit");
					} else if (methodProp && CALLBACK_RECEIVER_METHODS.has(methodProp)) {
						const hasSpread = args.some((arg) => arg.type === "SpreadElement");
						const cbArgIndex =
							methodProp === "replace" || methodProp === "replaceAll" ? 1 : 0;
						const cbArg = unwrapNoAwait(args[cbArgIndex]);
						const isStaticStringReplace =
							!hasSpread &&
							(methodProp === "replace" || methodProp === "replaceAll") &&
							isStaticStringOrRegexLiteral(args[0]) &&
							cbArg !== null &&
							staticString(cbArg) !== null;
						const isStaticSymbolMatchOp =
							!hasSpread &&
							SYMBOL_MATCH_STRING_METHODS.has(methodProp) &&
							(args.length === 0 || isStaticStringOrRegexLiteral(args[0])) &&
							(methodProp !== "split" ||
								args.length <= 1 ||
								unwrapNoAwait(args[1])?.type === "Literal");
						if (!isStaticStringReplace && !isStaticSymbolMatchOp) {
							if (
								!hasSpread &&
								cbArg?.type === "Identifier" &&
								typeof cbArg.name === "string"
							) {
								const cbName = cbArg.name;
								if (GLOBAL_FETCH_NAMES.has(cbName)) {
									record(receiverTaint.kinds, "network.global_fetch");
								} else if (FS_WRITE_NAMES.has(cbName)) {
									record(receiverTaint.kinds, "storage.filesystem");
								} else if (PROCESS_SPAWN_NAMES.has(cbName)) {
									record(receiverTaint.kinds, "process.subprocess");
								} else if (SERIALIZATION_NAMES.has(cbName)) {
									record(receiverTaint.kinds, "serialization.encode");
								} else {
									record(receiverTaint.kinds, "unclassified.exit");
								}
							} else if (!hasSpread && cbArg?.type === "MemberExpression") {
								const cbObj = unwrapNoAwait(
									cbArg.object as AstNode | undefined,
								);
								const cbProp = propertyKeyName(
									cbArg.property as AstNode | undefined,
									Boolean(cbArg.computed),
								);
								if (cbObj?.type === "Identifier" && cbObj.name === "console") {
									record(receiverTaint.kinds, "log.output");
								} else if (
									cbObj?.type === "Identifier" &&
									cbObj.name === "Bun" &&
									cbProp === "fetch"
								) {
									record(receiverTaint.kinds, "network.global_fetch");
								} else if (
									cbObj?.type === "Identifier" &&
									cbObj.name === "JSON" &&
									cbProp === "stringify"
								) {
									record(receiverTaint.kinds, "serialization.encode");
								} else {
									record(receiverTaint.kinds, "unclassified.exit");
								}
							} else {
								record(receiverTaint.kinds, "unclassified.exit");
							}
						}
						if (taintedArgs.length === 0) return undefined;
					}
				}
			}

			if (taintedArgs.length > 0) {
				if (args.some((arg) => arg.type === "SpreadElement")) {
					for (const { taint } of taintedArgs)
						record(taint.kinds, "unclassified.exit");
					return undefined;
				}
				// 1a. createHmac(alg, webhookKey) — only when not lexically shadowed or opaque.
				const isCryptoShadowed = (target: AstNode | null): boolean => {
					if (!target) return false;
					if (target.type === "Identifier" && typeof target.name === "string") {
						return (
							effectiveOpaque.has(target.name) ||
							shadowedByNonFunction.has(target.name) ||
							effectiveInjected.has(target.name) ||
							scopedFunctions.has(target.name) ||
							ctx.ambiguousHelpers.has(target.name)
						);
					}
					if (target.type === "MemberExpression") {
						const obj = unwrapNoAwait(target.object as AstNode | undefined);
						if (obj?.type === "Identifier" && typeof obj.name === "string") {
							return (
								effectiveOpaque.has(obj.name) ||
								shadowedByNonFunction.has(obj.name) ||
								effectiveInjected.has(obj.name) ||
								scopedFunctions.has(obj.name) ||
								ctx.ambiguousHelpers.has(obj.name)
							);
						}
					}
					return false;
				};
				if (!isCryptoShadowed(callee) && isCreateHmacCallee(callee, ctx)) {
					for (const { index, taint } of taintedArgs) {
						if (
							index === 1 &&
							taint.kinds.size === 1 &&
							taint.kinds.has("webhookKey") &&
							!taint.wholeObject
						) {
							record(["webhookKey"], "crypto.hmac.verify");
						} else {
							record(taint.kinds, "unclassified.exit");
						}
					}
					return undefined;
				}
				if (
					!isCryptoShadowed(callee) &&
					callee?.type === "Identifier" &&
					typeof callee.name === "string" &&
					ctx.responseFilterIds.has(callee.name)
				) {
					const canonical = ctx.responseFilterIds.get(callee.name);
					const optionsIndex = canonical === "createResponseFilter" ? 0 : 1;
					for (const { index, taint } of taintedArgs) {
						if (index !== optionsIndex) {
							record(taint.kinds, "unclassified.exit");
							continue;
						}
						const optArg = unwrapNoAwait(args[optionsIndex]);
						if (optArg?.type !== "ObjectExpression") {
							record(taint.kinds, "unclassified.exit");
							continue;
						}
						let recordedAny = false;
						for (const prop of (optArg.properties as AstNode[]) ?? []) {
							if (prop.type === "SpreadElement") {
								record(taint.kinds, "unclassified.exit");
								recordedAny = true;
								continue;
							}
							if (prop.type !== "Property") continue;
							if (prop.computed) {
								const keyTaint = evalTaint(prop.key as AstNode | undefined);
								if (keyTaint) {
									record(keyTaint.kinds, "unclassified.exit");
									recordedAny = true;
								}
							}
							const key = propertyKeyName(
								prop.key as AstNode,
								Boolean(prop.computed),
							);
							const propTaint = evalTaint(prop.value as AstNode | undefined);
							if (!propTaint) continue;
							recordedAny = true;
							if (
								prop.kind === "init" &&
								(key === "credentials" || key === "priorCredentials")
							) {
								record(propTaint.kinds, "memory.redaction_check");
							} else {
								record(propTaint.kinds, "unclassified.exit");
							}
						}
						if (!recordedAny) {
							record(taint.kinds, "unclassified.exit");
						}
					}
					return undefined;
				}

				// 1b. Member call sinks: .includes(token), regex.test(token), console.*, process.std*.write, Bun.*, JSON.stringify, fs.*, db.query
				if (callee?.type === "MemberExpression") {
					const obj = unwrapNoAwait(callee.object as AstNode | undefined);
					const prop = propertyKeyName(
						callee.property as AstNode | undefined,
						Boolean(callee.computed),
					);
					if (prop === "includes" && args.length >= 1) {
						for (const { taint } of taintedArgs) {
							if (
								taint.kinds.size === 1 &&
								taint.kinds.has("token") &&
								!taint.wholeObject
							) {
								record(["token"], "memory.redaction_check");
							} else {
								record(taint.kinds, "unclassified.exit");
							}
						}
						return undefined;
					}
					if (prop === "test" && args.length >= 1) {
						const isRegex =
							obj?.type === "Literal" && "regex" in obj && Boolean(obj.regex);
						for (const { taint } of taintedArgs) {
							if (
								isRegex &&
								taint.kinds.size === 1 &&
								taint.kinds.has("token") &&
								!taint.wholeObject
							) {
								record(["token"], "memory.format_check");
							} else {
								record(taint.kinds, "unclassified.exit");
							}
						}
						return undefined;
					}
					if (obj?.type === "Identifier" && obj.name === "console") {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "log.output");
						return undefined;
					}
					if (
						obj?.type === "MemberExpression" &&
						unwrapNoAwait(obj.object as AstNode)?.type === "Identifier" &&
						(unwrapNoAwait(obj.object as AstNode)?.name as string) ===
							"process" &&
						(propertyKeyName(obj.property as AstNode, Boolean(obj.computed)) ===
							"stdout" ||
							propertyKeyName(
								obj.property as AstNode,
								Boolean(obj.computed),
							) === "stderr")
					) {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "log.output");
						return undefined;
					}
					if (obj?.type === "Identifier" && obj.name === "Bun") {
						const dest: DestinationClass =
							prop === "fetch"
								? "network.global_fetch"
								: prop === "write"
									? "storage.filesystem"
									: prop === "spawn" || prop === "spawnSync"
										? "process.subprocess"
										: "unclassified.exit";
						for (const { taint } of taintedArgs) record(taint.kinds, dest);
						return undefined;
					}
					if (
						obj?.type === "Identifier" &&
						obj.name === "JSON" &&
						prop === "stringify"
					) {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "serialization.encode");
						return undefined;
					}
					if (
						obj?.type === "Identifier" &&
						obj.name === "Object" &&
						(prop === "values" || prop === "entries") &&
						!isGlobalShadowed("Object")
					) {
						return undefined;
					}
					if (
						obj?.type === "Identifier" &&
						obj.name === "Buffer" &&
						prop === "from" &&
						!isGlobalShadowed("Buffer")
					) {
						return undefined;
					}
					if (prop && FS_WRITE_NAMES.has(prop)) {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "storage.filesystem");
						return undefined;
					}
					if (prop && PROCESS_SPAWN_NAMES.has(prop)) {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "process.subprocess");
						return undefined;
					}
					if (prop === "query" || prop === "execute") {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "storage.database");
						return undefined;
					}
					if (prop === "push" || prop === "set" || prop === "add") {
						if (
							obj?.type === "Identifier" &&
							typeof obj.name === "string" &&
							!isLexicallyDeclaredLocal(obj.name, parents, fn, ownParams)
						) {
							for (const { taint } of taintedArgs)
								record(taint.kinds, "escape.return_or_throw");
							return undefined;
						}
					}
					if (isInjectedCallback(callee, effectiveInjected)) {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "provider.adapter.callback");
						return undefined;
					}
				}

				// 1c. Identifier callees: global fetch, fs writes, process spawn, serialization, opaque/shadowed, injected callbacks, local helpers, imported relative helpers.
				if (callee?.type === "Identifier" && typeof callee.name === "string") {
					const name = callee.name;
					if (GLOBAL_FETCH_NAMES.has(name)) {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "network.global_fetch");
						return undefined;
					}
					if (FS_WRITE_NAMES.has(name)) {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "storage.filesystem");
						return undefined;
					}
					if (PROCESS_SPAWN_NAMES.has(name)) {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "process.subprocess");
						return undefined;
					}
					if (SERIALIZATION_NAMES.has(name)) {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "serialization.encode");
						return undefined;
					}
					// Factory-bound parameters/locals and non-function local shadowers fail closed.
					if (effectiveOpaque.has(name) || shadowedByNonFunction.has(name)) {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "unclassified.exit");
						return undefined;
					}
					// In-scope enclosing parameters take precedence over unrelated helpers elsewhere in the file.
					if (effectiveInjected.has(name) && !scopedFunctions.has(name)) {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "provider.adapter.callback");
						return undefined;
					}
					// Local helper function in lexical scope (including factory-returned functions like authenticate = verifier(...))
					if (ctx.ambiguousHelpers.has(name)) {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "unclassified.exit");
						return undefined;
					}
					const localHelper = scopedFunctions.get(name);
					if (localHelper) {
						const helperKey = `${ctx.relPath}#${name}:${taintedArgs.map((a) => `${a.index}:${[...a.taint.kinds].sort().join(",")}`).join(";")}`;
						if (!visitedHelpers.has(helperKey)) {
							const activeHelpers = new Set(visitedHelpers).add(helperKey);
							const helperParamTaints = new Map<number, TaintState>();
							for (const { index, taint } of taintedArgs) {
								helperParamTaints.set(index, taint);
							}
							const sub = analyzeCallbackTaint(
								ctx,
								localHelper.fn,
								helperParamTaints,
								localHelper.enclosingHelpers,
								localHelper.enclosingParams,
								symbol,
								cache,
								activeHelpers,
								localHelper.opaqueBindings,
							);
							for (const [k, set] of sub.destinations) {
								for (const d of set) record([k], d);
							}
						}
						return undefined;
					}
					// Static relative imported helper (e.g. evidence from ./alerts)
					const relImport = ctx.relativeImports.get(name);
					if (relImport) {
						const absTarget = resolve(ctx.root, relImport.targetFile);
						if (existsSync(absTarget)) {
							const targetSource = readFileSync(absTarget, "utf8");
							const parsedTarget = parseFileContext(
								ctx.root,
								relImport.targetFile,
								targetSource,
								cache,
							);
							const targetFn = parsedTarget.context?.exportedFunctions.get(
								relImport.importedName,
							);
							if (parsedTarget.context && targetFn) {
								parsedTarget.context.credentialHelper = true;
								if (
									parsedTarget.context.ambiguousHelpers.has(
										relImport.importedName,
									) ||
									parsedTarget.context.moduleNonFnShadows.has(
										relImport.importedName,
									) ||
									parsedTarget.context.reassignedNames.has(
										relImport.importedName,
									)
								) {
									for (const { taint } of taintedArgs) {
										record(taint.kinds, "unclassified.exit");
									}
									return undefined;
								}
								const helperKey = `${relImport.targetFile}#${relImport.importedName}:${taintedArgs.map((a) => `${a.index}:${[...a.taint.kinds].sort().join(",")}`).join(";")}`;
								if (!visitedHelpers.has(helperKey)) {
									const activeHelpers = new Set(visitedHelpers).add(helperKey);
									const helperParamTaints = new Map<number, TaintState>();
									for (const { index, taint } of taintedArgs) {
										helperParamTaints.set(index, taint);
									}
									const targetHelpers = buildModuleHelperMap(
										parsedTarget.context,
									);
									const exportedEntry =
										parsedTarget.context.exportedHelpers.get(
											relImport.importedName,
										);
									const sub = analyzeCallbackTaint(
										parsedTarget.context,
										targetFn,
										helperParamTaints,
										targetHelpers,
										new Set<string>(),
										symbol,
										cache,
										activeHelpers,
										new Set<string>([
											...parsedTarget.context.moduleNonFnShadows,
											...(exportedEntry?.opaqueBindings ?? []),
										]),
									);
									for (const [k, set] of sub.destinations) {
										for (const d of set) record([k], d);
									}
								}
								return undefined;
							}
						}
						// Relative import exists but does not export a clean FunctionLike (e.g. `export const structuredClone = fetch`).
						for (const { taint } of taintedArgs) {
							record(taint.kinds, "unclassified.exit");
						}
						return undefined;
					}
					if (effectiveInjected.has(name)) {
						for (const { taint } of taintedArgs)
							record(taint.kinds, "provider.adapter.callback");
						return undefined;
					}
					if (name === "structuredClone" && !isGlobalShadowed(name)) {
						return undefined;
					}
				}

				// Fallback: any other function call receiving tainted credential material fails closed.
				for (const { taint } of taintedArgs) {
					record(taint.kinds, "unclassified.exit");
				}
				return undefined;
			}
		}

		// 2. TaggedTemplateExpression (SQL templates like db`...${token}...` / tx`...`)
		if (node.type === "TaggedTemplateExpression") {
			const quasi = node.quasi as AstNode;
			for (const expr of (quasi.expressions as AstNode[]) ?? []) {
				const t = evalTaint(expr);
				if (t) record(t.kinds, "storage.database");
			}
			return undefined;
		}

		// 3. NewExpression (e.g. new Request(...) outside send(), new Error(token), new URL(..., token))
		if (node.type === "NewExpression") {
			if (classifiedRequestNodes.has(node)) return undefined;
			const callee = unwrapNoAwait(node.callee as AstNode | undefined);
			const newArgs = (node.arguments as AstNode[]) ?? [];
			if (
				callee?.type === "Identifier" &&
				(callee.name === "Uint8Array" || callee.name === "Buffer") &&
				!isGlobalShadowed(callee.name) &&
				!newArgs.some((arg) => arg.type === "SpreadElement")
			) {
				return undefined;
			}
			for (const arg of newArgs) {
				const target =
					arg.type === "SpreadElement" ? (arg.argument as AstNode) : arg;
				const t = evalTaint(target);
				if (!t) continue;
				if (
					callee?.type === "Identifier" &&
					callee.name === "Error" &&
					!isGlobalShadowed("Error")
				) {
					record(t.kinds, "escape.return_or_throw");
				} else if (
					callee?.type === "Identifier" &&
					callee.name === "Request" &&
					!isGlobalShadowed("Request")
				) {
					record(t.kinds, "provider.http.non_auth_field");
				} else {
					record(t.kinds, "unclassified.exit");
				}
			}
		}

		const isExemptBoolPredicate = (
			fnNode: FunctionLike,
			parent: AstNode | undefined,
		): boolean => {
			if (
				parent?.type !== "CallExpression" ||
				!Array.isArray(parent.arguments) ||
				(parent.arguments as AstNode[]).length !== 1 ||
				(parent.arguments as AstNode[])[0] !== fnNode ||
				!fnNode.params.every((p) => p.type === "Identifier")
			) {
				return false;
			}
			const pCallee = unwrapNoAwait(parent.callee as AstNode | undefined);
			if (pCallee?.type !== "MemberExpression") return false;
			const pProp = propertyKeyName(
				pCallee.property as AstNode | undefined,
				Boolean(pCallee.computed),
			);
			if (
				(pProp !== "some" && pProp !== "every") ||
				evalTaint(pCallee.object as AstNode | undefined) !== null ||
				fnNode.body.type === "BlockStatement"
			) {
				return false;
			}
			let predExpr = unwrapNoAwait(fnNode.body);
			if (predExpr?.type === "UnaryExpression" && predExpr.operator === "!") {
				predExpr = unwrapNoAwait(predExpr.argument as AstNode | undefined);
			}
			if (
				predExpr?.type === "CallExpression" &&
				((predExpr.arguments as AstNode[]) ?? []).length === 1 &&
				((predExpr.arguments as AstNode[]) ?? [])[0]?.type !== "SpreadElement"
			) {
				const predCallee = unwrapNoAwait(
					predExpr.callee as AstNode | undefined,
				);
				return (
					predCallee?.type === "MemberExpression" &&
					propertyKeyName(
						predCallee.property as AstNode | undefined,
						Boolean(predCallee.computed),
					) === "includes" &&
					evalTaint(predCallee.object as AstNode | undefined) === null
				);
			}
			if (
				predExpr?.type === "BinaryExpression" &&
				(predExpr.operator === "===" || predExpr.operator === "!==")
			) {
				let hasCall = false;
				walk(predExpr, (sub) => {
					if (sub.type === "CallExpression") hasCall = true;
					return undefined;
				});
				return !hasCall;
			}
			return false;
		};

		const checkReturnedClosures = (
			expr: AstNode | null | undefined,
			allowOuterArguments = true,
		): void => {
			const unwrappedExpr = unwrapNoAwait(expr);
			if (!unwrappedExpr) return;
			const canCaptureOuterArgs =
				allowOuterArguments &&
				fn.type !== "ArrowFunctionExpression" &&
				initialParamTaints.size > 0;
			const visitedClosures = new Set<FunctionLike>();
			const inspectClosureFn = (
				child: FunctionLike,
				capturesOuterArguments: boolean,
			): void => {
				if (visitedClosures.has(child)) return;
				visitedClosures.add(child);
				const innerParams = new Set<string>();
				for (const p of child.params) collectParamNames(p, innerParams);
				const scanLexical = (
					subNode: AstNode | null | undefined,
					shadowSet: Set<string>,
					parentNode: AstNode | null,
				): void => {
					if (!subNode) return;
					if (subNode.type === "BlockStatement") {
						const blockShadow = new Set<string>(shadowSet);
						for (const st of (subNode.body as AstNode[]) ?? []) {
							if (
								(st.type === "FunctionDeclaration" ||
									st.type === "ClassDeclaration") &&
								isAstNode(st.id) &&
								typeof st.id.name === "string"
							) {
								blockShadow.add(st.id.name);
							} else if (st.type === "VariableDeclaration") {
								for (const d of (st.declarations as AstNode[]) ?? []) {
									collectParamNames(d.id as AstNode, blockShadow);
								}
							} else {
								collectHoistedVarNames(st, blockShadow);
							}
						}
						for (const st of (subNode.body as AstNode[]) ?? []) {
							scanLexical(st, blockShadow, subNode);
						}
						return;
					}
					if (subNode.type === "CatchClause") {
						if (isAstNode(subNode.param)) {
							walkParamValueExpressions(
								[subNode.param],
								(exprNode, exprParents) => {
									scanLexical(
										exprNode,
										shadowSet,
										exprParents[exprParents.length - 1] ?? null,
									);
									return false;
								},
							);
						}
						const catchShadow = new Set<string>(shadowSet);
						if (isAstNode(subNode.param))
							collectParamNames(subNode.param, catchShadow);
						scanLexical(subNode.body as AstNode, catchShadow, subNode);
						return;
					}
					if (
						subNode.type === "ForStatement" ||
						subNode.type === "ForInStatement" ||
						subNode.type === "ForOfStatement"
					) {
						const loopShadow = new Set<string>(shadowSet);
						const initOrLeft = (
							subNode.type === "ForStatement" ? subNode.init : subNode.left
						) as AstNode | undefined;
						if (initOrLeft?.type === "VariableDeclaration") {
							for (const d of (initOrLeft.declarations as AstNode[]) ?? []) {
								collectParamNames(d.id as AstNode, loopShadow);
							}
						}
						for (const c of childNodes(subNode)) {
							scanLexical(c, loopShadow, subNode);
						}
						return;
					}
					if (subNode !== child && isFunctionLike(subNode)) {
						inspectClosureFn(
							subNode,
							subNode.type === "ArrowFunctionExpression" &&
								capturesOuterArguments &&
								!shadowSet.has("arguments"),
						);
						return;
					}
					if (
						subNode.type === "Identifier" &&
						typeof subNode.name === "string"
					) {
						if (shadowSet.has(subNode.name)) return;
						if (
							parentNode?.type === "MemberExpression" &&
							!parentNode.computed &&
							parentNode.property === subNode
						) {
							return;
						}
						if (
							parentNode?.type === "Property" &&
							!parentNode.computed &&
							parentNode.key === subNode &&
							parentNode.value !== subNode
						) {
							return;
						}
						if (subNode.name === "arguments" && capturesOuterArguments) {
							record(
								[...initialParamTaints.values()].flatMap((t) => [...t.kinds]),
								"escape.return_or_throw",
							);
							return;
						}
						const capture = taintMap.get(subNode.name);
						if (capture) record(capture.kinds, "escape.return_or_throw");
						const refFn = fnLocalFunctions.get(subNode.name);
						if (refFn) {
							inspectClosureFn(
								refFn,
								refFn.type === "ArrowFunctionExpression" && canCaptureOuterArgs,
							);
						}
						return;
					}
					for (const c of childNodes(subNode)) {
						scanLexical(c, shadowSet, subNode);
					}
				};
				const priorUntaintedParams = new Set<string>();
				for (const p of child.params) {
					walkParamValueExpressions([p], (exprNode, exprParents) => {
						scanLexical(
							exprNode,
							priorUntaintedParams,
							exprParents[exprParents.length - 1] ?? null,
						);
						return false;
					});
					const boundHere = new Set<string>();
					collectParamNames(p, boundHere);
					for (const name of boundHere) {
						if (!taintMap.has(name)) {
							priorUntaintedParams.add(name);
						}
					}
				}
				scanLexical(child.body, innerParams, child);
			};
			walk(unwrappedExpr, (child, childParents) => {
				if (isFunctionLike(child)) {
					const parent = childParents[childParents.length - 1];
					if (!isExemptBoolPredicate(child, parent)) {
						inspectClosureFn(
							child,
							child.type === "ArrowFunctionExpression" && canCaptureOuterArgs,
						);
					}
					return false;
				}
				if (child.type === "Identifier" && typeof child.name === "string") {
					const parent = childParents[childParents.length - 1];
					if (
						parent?.type === "Property" &&
						!parent.computed &&
						parent.key === child &&
						parent.value !== child
					) {
						return undefined;
					}
					const refFn = fnLocalFunctions.get(child.name);
					if (refFn) {
						inspectClosureFn(
							refFn,
							refFn.type === "ArrowFunctionExpression" && canCaptureOuterArgs,
						);
					}
				}
				return undefined;
			});
		};

		// 4. ReturnStatement / ThrowStatement / YieldExpression / PropertyDefinition escaping secret
		const allowOuterArgsHere = !parents.some(
			(anc) => isFunctionLike(anc) && anc.type !== "ArrowFunctionExpression",
		);
		if (node.type === "ReturnStatement") {
			checkReturnedClosures(
				node.argument as AstNode | undefined,
				allowOuterArgsHere,
			);
			const t = evalTaint(
				node.argument as AstNode | undefined,
				allowOuterArgsHere,
			);
			if (t) record(t.kinds, "escape.return_or_throw");
		} else if (node.type === "ThrowStatement") {
			checkReturnedClosures(
				node.argument as AstNode | undefined,
				allowOuterArgsHere,
			);
			const t = evalTaint(
				node.argument as AstNode | undefined,
				allowOuterArgsHere,
			);
			if (t) record(t.kinds, "escape.return_or_throw");
		} else if (node.type === "YieldExpression") {
			checkReturnedClosures(
				node.argument as AstNode | undefined,
				allowOuterArgsHere,
			);
			const t = evalTaint(
				node.argument as AstNode | undefined,
				allowOuterArgsHere,
			);
			if (t) record(t.kinds, "escape.return_or_throw");
		} else if (
			node.type === "PropertyDefinition" ||
			node.type === "AccessorProperty"
		) {
			checkReturnedClosures(
				node.value as AstNode | undefined,
				allowOuterArgsHere,
			);
			const vt = evalTaint(
				node.value as AstNode | undefined,
				allowOuterArgsHere,
			);
			if (vt) record(vt.kinds, "escape.return_or_throw");
			if (node.computed) {
				const kt = evalTaint(
					node.key as AstNode | undefined,
					allowOuterArgsHere,
				);
				if (kt) record(kt.kinds, "escape.return_or_throw");
			}
		} else if (node.type === "MethodDefinition" && node.computed) {
			const kt = evalTaint(node.key as AstNode | undefined);
			if (kt) record(kt.kinds, "unclassified.exit");
		} else if (node.type === "ImportExpression") {
			const srcTaint = evalTaint(node.source as AstNode | undefined);
			if (srcTaint) record(srcTaint.kinds, "unclassified.exit");
			const optTaint = evalTaint(node.options as AstNode | undefined);
			if (optTaint) record(optTaint.kinds, "unclassified.exit");
		} else if (
			(node.type === "ClassDeclaration" || node.type === "ClassExpression") &&
			isAstNode(node.superClass)
		) {
			const superTaint = evalTaint(node.superClass);
			if (superTaint) record(superTaint.kinds, "unclassified.exit");
		} else if (node.type === "Decorator") {
			const decTaint = evalTaint(node.expression as AstNode | undefined);
			if (decTaint) record(decTaint.kinds, "unclassified.exit");
		} else if (node.type === "WithStatement") {
			const withTaint = evalTaint(node.object as AstNode | undefined);
			if (withTaint) record(withTaint.kinds, "unclassified.exit");
		} else if (node.type === "BinaryExpression" && node.operator === "in") {
			const leftTaint = evalTaint(node.left as AstNode | undefined);
			if (leftTaint) record(leftTaint.kinds, "unclassified.exit");
			const rightTaint = evalTaint(node.right as AstNode | undefined);
			if (rightTaint) record(rightTaint.kinds, "unclassified.exit");
		} else if (
			node.type === "BinaryExpression" &&
			node.operator === "instanceof"
		) {
			const t = evalTaint(node.left as AstNode | undefined);
			if (t) {
				const rhs = unwrapNoAwait(node.right as AstNode | undefined);
				const isSafeUint8ArrayRhs =
					(rhs?.type === "Identifier" &&
						rhs.name === "Uint8Array" &&
						!isGlobalShadowed("Uint8Array")) ||
					(rhs?.type === "MemberExpression" &&
						unwrapNoAwait(rhs.object as AstNode | undefined)?.type ===
							"Identifier" &&
						(unwrapNoAwait(rhs.object as AstNode | undefined)
							?.name as string) === "globalThis" &&
						propertyKeyName(
							rhs.property as AstNode | undefined,
							Boolean(rhs.computed),
						) === "Uint8Array" &&
						!isGlobalShadowed("globalThis"));
				const isSafeWebhookInstanceof =
					isSafeUint8ArrayRhs &&
					t.kinds.size === 1 &&
					t.kinds.has("webhookKey") &&
					!t.wholeObject;
				if (!isSafeWebhookInstanceof) {
					record(t.kinds, "unclassified.exit");
				}
			}
		}

		// Computed keys carry data independently of the value being assigned.
		if (
			node.computed &&
			(node.type === "Property" || node.type === "MemberExpression")
		) {
			const keyed = evalTaint(
				(node.type === "Property" ? node.key : node.property) as AstNode,
			);
			if (keyed)
				record(
					keyed.kinds,
					parents.some((parent) => classifiedRequestNodes.has(parent))
						? "provider.http.non_auth_field"
						: "unclassified.exit",
				);
		}
		// 5. Outer-scope variable or property assignment escaping secret (including pattern defaults & loop targets)
		if (node.type === "AssignmentExpression") {
			const rightTaint = evalTaint(node.right as AstNode | undefined);
			const left = unwrapNoAwait(node.left as AstNode);
			if (left?.type === "ObjectPattern" || left?.type === "ArrayPattern") {
				checkPatternAssignmentEscapes(left, rightTaint, parents);
			} else if (left && rightTaint) {
				if (
					left.type === "Identifier" &&
					typeof left.name === "string" &&
					!isLexicallyDeclaredLocal(left.name, parents, fn)
				) {
					record(rightTaint.kinds, "escape.return_or_throw");
				} else if (left.type === "MemberExpression") {
					const obj = unwrapNoAwait(left.object as AstNode | undefined);
					if (
						obj?.type !== "Identifier" ||
						!isLexicallyDeclaredLocal(
							obj.name as string,
							parents,
							fn,
							ownParams,
						)
					) {
						record(rightTaint.kinds, "escape.return_or_throw");
					}
				}
			}
		}
		if (
			(node.type === "ForOfStatement" || node.type === "ForInStatement") &&
			isAstNode(node.left) &&
			node.left.type !== "VariableDeclaration"
		) {
			const loopTaint =
				node.type === "ForOfStatement"
					? evalIterableElementTaint(
							node.right as AstNode | undefined,
							evalTaint,
						)
					: (() => {
							const t = evalTaint(node.right as AstNode | undefined);
							return t && !t.wholeObject
								? makeTaint(t.kinds, false, false)
								: null;
						})();
			const left = unwrapNoAwait(node.left);
			if (left?.type === "ObjectPattern" || left?.type === "ArrayPattern") {
				checkPatternAssignmentEscapes(left, loopTaint, parents);
			} else if (left && loopTaint) {
				if (
					left.type === "Identifier" &&
					typeof left.name === "string" &&
					!isLexicallyDeclaredLocal(left.name, parents, fn)
				) {
					record(loopTaint.kinds, "escape.return_or_throw");
				} else if (left.type === "MemberExpression") {
					const obj = unwrapNoAwait(left.object as AstNode | undefined);
					if (
						obj?.type !== "Identifier" ||
						!isLexicallyDeclaredLocal(
							obj.name as string,
							parents,
							fn,
							ownParams,
						)
					) {
						record(loopTaint.kinds, "escape.return_or_throw");
					}
				}
			}
		}

		// 6. typeof token / token.length checks
		if (node.type === "UnaryExpression" && node.operator === "typeof") {
			const t = evalTaint(node.argument as AstNode | undefined);
			if (t && t.kinds.size === 1 && t.kinds.has("token") && !t.wholeObject) {
				record(["token"], "memory.format_check");
			}
		}

		// 7. Dynamic computed property access on whole Credentials object fails closed.
		if (node.type === "MemberExpression" && node.computed) {
			const objTaint = evalTaint(node.object as AstNode | undefined);
			const key = propertyKeyName(node.property as AstNode | undefined, true);
			if (objTaint?.wholeObject && key === null) {
				record(["token", "webhookKey"], "unclassified.exit");
			}
		}

		// 8. Structural fail-closed check: any nested closure capturing a tainted credential fails closed
		// regardless of escape channel (return, throw, local wrapper, reassignment, outer assignment,
		// nested block, or call argument), except direct arg-0 pure boolean predicates on untainted .some()/.every().
		if (isFunctionLike(node) && node !== fn) {
			const parent = parents[parents.length - 1];
			if (!isExemptBoolPredicate(node, parent)) {
				const hasInterveningNonArrow = parents.some(
					(anc) =>
						isFunctionLike(anc) && anc.type !== "ArrowFunctionExpression",
				);
				checkReturnedClosures(node, !hasInterveningNonArrow);
			}
		}

		// 9. Check expression-bodied arrow function returning tainted credential or capturing closure directly.
		if (
			parents.length === 0 &&
			node === fn.body &&
			node.type !== "BlockStatement"
		) {
			checkReturnedClosures(node);
			const t = evalTaint(node);
			if (t) record(t.kinds, "escape.return_or_throw");
		}

		void classifiedRequestNodes;
		return undefined;
	};

	for (const param of fn.params) {
		walk(param, visitSinks);
	}
	walk(fn.body, visitSinks);

	// Record dead/unused credential reads explicitly so undeclared reads are never silent.
	for (const kind of observedCredentials) {
		if (!destinations.has(kind) || destinations.get(kind)?.size === 0) {
			record([kind], "memory.unused_read");
		}
	}

	return { observedCredentials, destinations };
}

function analyzeBrokerCustodyFile(ctx: FileContext): void {
	const connectFn = ctx.exportedFunctions.get("connect");
	if (!connectFn) return;

	const connectParams = new Set<string>();
	for (const p of connectFn.params) collectParamNames(p, connectParams);
	const brokerParamName = connectParams.has("broker") ? "broker" : null;
	const verifyParamName = connectParams.has("verify") ? "verify" : null;

	// Derive custody variables strictly from actual connect() parameters, verify() calls, and declarations
	// (never pre-seeding local names such as `copy`, `verified`, or `value`).
	const custodyVars = new Map<string, TaintState>();
	if (connectParams.has("credentials")) {
		custodyVars.set("credentials", makeTaint(["token", "webhookKey"], true));
	}

	// Find inner `read` function inside `connect` along with its full ancestor chain inside connectFn.body.
	let readFn: FunctionLike | null = null;
	let readFnParents: AstNode[] = [];
	walk(connectFn.body, (node, parents) => {
		if (
			node.type === "FunctionDeclaration" &&
			isAstNode(node.id) &&
			node.id.name === "read"
		) {
			readFn = node as FunctionLike;
			readFnParents = [...parents, node];
			return false;
		}
		return undefined;
	});
	const resolvedReadFn = readFn as FunctionLike | null;
	const readParams = new Set<string>();
	if (resolvedReadFn) {
		for (const p of resolvedReadFn.params) collectParamNames(p, readParams);
	}
	const allCustodyParams = new Set<string>([...connectParams, ...readParams]);
	const runParamName =
		resolvedReadFn?.params[2]?.type === "Identifier"
			? String(resolvedReadFn.params[2].name)
			: null;

	// Track any name lexically declared inside resolvedReadFn.body (including `var`, `let`, `const`,
	// catch params, functions, classes, and nested params) so `var run = ...` or shadowed `run`
	// cannot bypass dispatch checks or drop taint in evalCustody.
	const readBodyDeclaredNames = new Set<string>();
	if (resolvedReadFn) {
		walk(resolvedReadFn.body, (node) => {
			if (node.type === "VariableDeclarator") {
				collectParamNames(node.id as AstNode, readBodyDeclaredNames);
			} else if (node.type === "CatchClause" && isAstNode(node.param)) {
				collectParamNames(node.param, readBodyDeclaredNames);
			} else if (
				(node.type === "FunctionDeclaration" ||
					node.type === "FunctionExpression" ||
					node.type === "ClassDeclaration" ||
					node.type === "ClassExpression") &&
				isAstNode(node.id) &&
				typeof node.id.name === "string"
			) {
				readBodyDeclaredNames.add(node.id.name);
			}
			if (isFunctionLike(node)) {
				for (const p of node.params)
					collectParamNames(p, readBodyDeclaredNames);
			}
			return undefined;
		});
	}
	const isRunParamUnmodifiedInRead =
		runParamName !== null &&
		resolvedReadFn !== null &&
		!ctx.reassignedNames.has(runParamName) &&
		!readBodyDeclaredNames.has(runParamName);

	// Strict reference & declaration check on `broker`: reject any `var`/`let`/`const`/catch/fn/class
	// redeclaration anywhere in connectFn.body (including read()), any reassignment, and ANY value-position
	// reference to `broker` other than a direct non-computed method call `broker.<method>(...)` or `void broker`.
	// This structurally blocks `var broker = evil`, `broker.issue = ...`, `delete broker.issue`,
	// `Object.assign(broker, ...)`, `Object.defineProperty(broker, ...)`, `const b = broker`, and `(0, broker)`.
	let isBrokerUnmodified =
		brokerParamName !== null && !ctx.reassignedNames.has(brokerParamName);
	if (isBrokerUnmodified && brokerParamName !== null) {
		// Reject a default initializer directly on the `broker` parameter (`broker = evilBroker`).
		for (const p of connectFn.params) {
			walk(p, (sub) => {
				if (sub.type === "AssignmentPattern" && isAstNode(sub.left)) {
					const leftNames = new Set<string>();
					collectParamNames(sub.left, leftNames);
					if (leftNames.has(brokerParamName)) isBrokerUnmodified = false;
				}
				return undefined;
			});
		}
		const inspectBrokerNode = (
			node: AstNode,
			parents: AstNode[],
		): undefined | false => {
			if (!isBrokerUnmodified) return false;
			if (node.type === "VariableDeclarator") {
				const bound = new Set<string>();
				collectParamNames(node.id as AstNode, bound);
				if (bound.has(brokerParamName)) isBrokerUnmodified = false;
			} else if (node.type === "CatchClause" && isAstNode(node.param)) {
				const bound = new Set<string>();
				collectParamNames(node.param, bound);
				if (bound.has(brokerParamName)) isBrokerUnmodified = false;
			} else if (
				(node.type === "FunctionDeclaration" ||
					node.type === "FunctionExpression" ||
					node.type === "ClassDeclaration" ||
					node.type === "ClassExpression") &&
				isAstNode(node.id) &&
				node.id.name === brokerParamName
			) {
				isBrokerUnmodified = false;
			} else if (isFunctionLike(node)) {
				const paramNames = new Set<string>();
				for (const p of node.params) collectParamNames(p, paramNames);
				if (paramNames.has(brokerParamName)) isBrokerUnmodified = false;
			} else if (node.type === "Identifier" && node.name === brokerParamName) {
				const parent = parents[parents.length - 1];
				const grandParent = parents[parents.length - 2];
				// Ignore pure non-value identifier positions (never skipping TS runtime expression wrappers).
				if (
					(parent?.type === "MemberExpression" &&
						!parent.computed &&
						parent.property === node) ||
					(parent?.type === "Property" &&
						!parent.computed &&
						parent.key === node &&
						parent.value !== node) ||
					isTypeOnlyIdentifierPosition(parent)
				) {
					return undefined;
				}
				const SAFE_BROKER_METHODS = new Set(["current", "issue", "use"]);
				const isDirectMethodCallReceiver =
					parent?.type === "MemberExpression" &&
					!parent.computed &&
					parent.object === node &&
					SAFE_BROKER_METHODS.has(
						propertyKeyName(parent.property as AstNode, false) ?? "",
					) &&
					grandParent?.type === "CallExpression" &&
					grandParent.callee === parent;
				const isNoopVoid =
					parent?.type === "UnaryExpression" && parent.operator === "void";
				if (!isDirectMethodCallReceiver && !isNoopVoid) {
					isBrokerUnmodified = false;
				}
			}
			return undefined;
		};
		walkParamValueExpressions(connectFn.params, inspectBrokerNode);
		walk(connectFn.body, inspectBrokerNode);
	}

	const isUnshadowedUnreassignedBroker = (
		node: AstNode | null | undefined,
		parents: AstNode[],
	): boolean => {
		const target = unwrapNoAwait(node);
		return (
			isBrokerUnmodified &&
			brokerParamName !== null &&
			target?.type === "Identifier" &&
			target.name === brokerParamName &&
			!isLexicallyDeclaredLocal(
				brokerParamName,
				parents,
				connectFn,
				connectParams,
			)
		);
	};

	const isUnshadowedUnreassignedRun = (
		node: AstNode | null | undefined,
		parents: AstNode[],
	): boolean => {
		const target = unwrapNoAwait(node);
		return (
			isRunParamUnmodifiedInRead &&
			runParamName !== null &&
			resolvedReadFn !== null &&
			target?.type === "Identifier" &&
			target.name === runParamName &&
			!isLexicallyDeclaredLocal(
				runParamName,
				parents,
				resolvedReadFn,
				readParams,
			)
		);
	};

	const isCustodyGlobalShadowed = (
		globalName: string,
		parents: AstNode[],
	): boolean =>
		ctx.moduleNonFnShadows.has(globalName) ||
		ctx.topFunctions.has(globalName) ||
		ctx.relativeImports.has(globalName) ||
		ctx.ambiguousHelpers.has(globalName) ||
		isLexicallyDeclaredLocal(globalName, parents, connectFn);

	const isUint8ArrayCallee = (
		callee: AstNode | null | undefined,
		parents: AstNode[],
	): boolean => {
		const target = unwrapNoAwait(callee);
		if (!target) return false;
		if (target.type === "Identifier" && target.name === "Uint8Array") {
			return !isCustodyGlobalShadowed("Uint8Array", parents);
		}
		if (target.type === "MemberExpression") {
			const obj = unwrapNoAwait(target.object as AstNode | undefined);
			const prop = propertyKeyName(
				target.property as AstNode | undefined,
				Boolean(target.computed),
			);
			return (
				obj?.type === "Identifier" &&
				obj.name === "globalThis" &&
				prop === "Uint8Array" &&
				!isCustodyGlobalShadowed("globalThis", parents)
			);
		}
		return false;
	};

	const isSafeUint8ArrayCopy = (
		expr: AstNode | null | undefined,
		evalFn: (n: AstNode | null | undefined) => TaintState | null,
		parents: AstNode[],
	): boolean => {
		const target = unwrapNoAwait(expr);
		if (target?.type !== "NewExpression") return false;
		const newArgs = (target.arguments as AstNode[]) ?? [];
		if (
			!isUint8ArrayCallee(target.callee as AstNode, parents) ||
			newArgs.length !== 1 ||
			newArgs[0].type === "SpreadElement"
		) {
			return false;
		}
		const argTaint = evalFn(newArgs[0]);
		return (
			!!argTaint &&
			argTaint.kinds.size === 1 &&
			argTaint.kinds.has("webhookKey") &&
			!argTaint.wholeObject
		);
	};

	const evalCustody = (node: AstNode | null | undefined): TaintState | null => {
		const expr = unwrap(node);
		if (!expr) return null;
		if (expr.type === "Identifier" && typeof expr.name === "string") {
			if (expr.name === "arguments") {
				return makeTaint(["token", "webhookKey"], false);
			}
			return custodyVars.get(expr.name) ?? null;
		}
		if (expr.type === "MemberExpression") {
			const obj = evalCustody(expr.object as AstNode | undefined);
			if (!obj) return null;
			const key = propertyKeyName(
				expr.property as AstNode | undefined,
				Boolean(expr.computed),
			);
			if (obj.wholeObject) {
				if (key === "token") return makeTaint(["token"]);
				if (key === "webhookKey") {
					ctx.claimedWebhookNodes.add(expr);
					return makeTaint(["webhookKey"]);
				}
				if (key === null && expr.computed) {
					return makeTaint(["token", "webhookKey"]);
				}
				return null;
			}
			return key === "length" || key === "byteLength"
				? null
				: makeTaint(obj.kinds);
		}
		if (expr.type === "ObjectExpression") {
			let hasWholeSpread = false;
			let hasNonWholeTaint = false;
			let hasCleanTokenProp = false;
			let hasCleanWebhookProp = false;
			let hasOtherTaintedProp = false;
			let combined: TaintState | null = null;
			for (const prop of (expr.properties as AstNode[]) ?? []) {
				if (prop.type === "SpreadElement") {
					const st = evalCustody(prop.argument as AstNode);
					if (st) {
						if (st.wholeObject) hasWholeSpread = true;
						else hasNonWholeTaint = true;
						combined = mergeTaint(combined, st);
					}
				} else if (prop.type === "Property") {
					if (prop.computed) {
						const kt = evalCustody(prop.key as AstNode);
						if (kt) {
							hasNonWholeTaint = true;
							hasOtherTaintedProp = true;
							combined = mergeTaint(combined, kt);
						}
					}
					const propKey = propertyKeyName(
						prop.key as AstNode,
						Boolean(prop.computed),
					);
					const vt = evalCustody(prop.value as AstNode);
					if (vt) {
						if (
							!prop.computed &&
							prop.kind === "init" &&
							propKey === "token" &&
							!vt.wholeObject &&
							vt.kinds.size === 1 &&
							vt.kinds.has("token")
						) {
							hasCleanTokenProp = true;
						} else if (
							!prop.computed &&
							prop.kind === "init" &&
							propKey === "webhookKey" &&
							!vt.wholeObject &&
							vt.kinds.size === 1 &&
							vt.kinds.has("webhookKey")
						) {
							hasCleanWebhookProp = true;
						} else {
							hasOtherTaintedProp = true;
						}
						hasNonWholeTaint = true;
						combined = mergeTaint(combined, vt);
					}
				}
			}
			const isWholeCredentialsLiteral =
				hasCleanTokenProp && hasCleanWebhookProp && !hasOtherTaintedProp;
			return combined
				? makeTaint(
						combined.kinds,
						(hasWholeSpread && !hasNonWholeTaint) || isWholeCredentialsLiteral,
						false,
					)
				: null;
		}
		if (expr.type === "CallExpression") {
			const callee = unwrapNoAwait(expr.callee as AstNode | undefined);
			const args = (expr.arguments as AstNode[]) ?? [];
			if (
				verifyParamName !== null &&
				callee?.type === "Identifier" &&
				callee.name === verifyParamName
			) {
				return makeTaint(["token", "webhookKey"], true);
			}
			if (callee?.type === "MemberExpression") {
				const prop = propertyKeyName(
					callee.property as AstNode | undefined,
					Boolean(callee.computed),
				);
				if (
					(prop === "then" || prop === "catch") &&
					evalCustody(callee.object as AstNode | undefined)?.wholeObject ===
						true
				) {
					return makeTaint(["token", "webhookKey"], true);
				}
			}
			// Safe broker dispatch `run(credentials, abort)` returns the adapter's staged result, not raw credentials,
			// only when `run` is neither reassigned nor lexically shadowed inside `read()`.
			if (
				isRunParamUnmodifiedInRead &&
				callee?.type === "Identifier" &&
				callee.name === runParamName &&
				!args.some((a) => a.type === "SpreadElement") &&
				args.slice(1).every((a) => evalCustody(a) === null)
			) {
				return null;
			}
			let found: TaintState | null = null;
			for (const child of childNodes(expr)) {
				found = mergeTaint(found, evalCustody(child));
			}
			return found ? makeTaint(found.kinds, false, false) : null;
		}
		if (expr.type === "ImportExpression") {
			const combined = mergeTaint(
				evalCustody(expr.source as AstNode | undefined),
				evalCustody(expr.options as AstNode | undefined),
			);
			return combined ? makeTaint(combined.kinds, false, false) : null;
		}
		if (
			[
				"TemplateLiteral",
				"ArrayExpression",
				"BinaryExpression",
				"ConditionalExpression",
				"LogicalExpression",
				"NewExpression",
				"SpreadElement",
			].includes(expr.type)
		) {
			let found: TaintState | null = null;
			for (const child of childNodes(expr)) {
				found = mergeTaint(found, evalCustody(child));
			}
			return found ? makeTaint(found.kinds, false, false) : null;
		}
		if (expr.type === "AssignmentExpression") {
			if (expr.operator === "=") {
				return evalCustody(expr.right as AstNode | undefined);
			}
			const combined = mergeTaint(
				evalCustody(expr.left as AstNode | undefined),
				evalCustody(expr.right as AstNode | undefined),
			);
			return combined ? makeTaint(combined.kinds, false, false) : null;
		}
		if (
			expr.type === "ClassExpression" &&
			isAstNode(expr.body) &&
			Array.isArray(expr.body.body)
		) {
			let found: TaintState | null = evalCustody(
				expr.superClass as AstNode | undefined,
			);
			for (const member of expr.body.body as AstNode[]) {
				if (
					member.type === "PropertyDefinition" ||
					member.type === "AccessorProperty"
				) {
					if (member.computed)
						found = mergeTaint(found, evalCustody(member.key as AstNode));
					found = mergeTaint(found, evalCustody(member.value as AstNode));
				} else if (member.type === "StaticBlock") {
					for (const child of childNodes(member)) {
						found = mergeTaint(found, evalCustody(child));
					}
				} else if (member.type === "MethodDefinition" && member.computed) {
					found = mergeTaint(found, evalCustody(member.key as AstNode));
				}
			}
			return found ? makeTaint(found.kinds, false, false) : null;
		}
		if (expr.type === "SequenceExpression") {
			const exprs = (expr.expressions as AstNode[]) ?? [];
			return exprs.length > 0 ? evalCustody(exprs[exprs.length - 1]) : null;
		}
		return null;
	};

	// Pre-seed callback parameters of `verify().then((value) => ...)` so `const copy = { ...value }`
	// derives its wholeObject taint strictly from verify() rather than a hardcoded name list.
	walk(connectFn.body, (node) => {
		if (node === resolvedReadFn) return false;
		if (node.type === "CallExpression") {
			const callee = unwrapNoAwait(node.callee as AstNode | undefined);
			const args = (node.arguments as AstNode[]) ?? [];
			if (
				callee?.type === "MemberExpression" &&
				propertyKeyName(
					callee.property as AstNode | undefined,
					Boolean(callee.computed),
				) === "then" &&
				evalCustody(callee.object as AstNode | undefined)?.wholeObject === true
			) {
				const cb = unwrapNoAwait(args[0]);
				if (isFunctionLike(cb) && cb.params[0]) {
					bindPatternTaint(
						cb.params[0],
						makeTaint(["token", "webhookKey"], true),
						custodyVars,
						new Set<CredentialKind>(),
						ctx.claimedWebhookNodes,
						evalCustody,
					);
				}
			}
		}
		return undefined;
	});

	// Track unique, unreassigned, lexically-declared `const` variables inside connect()
	// initialized directly from a plain ObjectExpression literal that spreads a known wholeObject
	// custody object (e.g. `const copy = { ...value }`), with NO getters/setters, computed keys,
	// __proto__, or non-custody spreads, NO other lexical binding of the same name anywhere in
	// connectFn.body, AND a strict value-position reference allowlist: every single Identifier
	// occurrence of `name` in connectFn.body MUST be one of:
	//   1. its own VariableDeclarator.id,
	//   2. the direct object of `name.webhookKey = ...` (non-computed `=` AssignmentExpression.left),
	//   3. a read-only non-computed custody property access (`name.token`, `name.webhookKey`, `name.expiresAt`),
	//   4. `return name` directly inside a `verify().then(...)` callback.
	// Any other reference (`const alias = copy`, `(0, copy)`, `delete copy.webhookKey`, `copy.__proto__ = ...`,
	// `Object.setPrototypeOf(copy, ...)`, etc.) disqualifies `name` by construction.
	const isSafePlainCustodyObjectLiteral = (obj: AstNode): boolean => {
		if (obj.type !== "ObjectExpression") return false;
		let hasCustodySpread = false;
		for (const prop of (obj.properties as AstNode[]) ?? []) {
			if (prop.type === "SpreadElement") {
				if (
					evalCustody(prop.argument as AstNode | undefined)?.wholeObject !==
					true
				) {
					return false;
				}
				hasCustodySpread = true;
				continue;
			}
			if (prop.type !== "Property") return false;
			if (prop.kind !== "init" || prop.computed || prop.method) return false;
			if (propertyKeyName(prop.key as AstNode, false) === "__proto__") {
				return false;
			}
		}
		return hasCustodySpread;
	};
	const custodyDeclCounts = new Map<string, number>();
	const bumpCustodyDecl = (name: string): void => {
		custodyDeclCounts.set(name, (custodyDeclCounts.get(name) ?? 0) + 1);
	};
	const freshObjectCandidates = new Map<string, AstNode>();
	const inspectCustodyDecls = (
		node: AstNode,
		parents: AstNode[],
	): undefined | false => {
		if (node.type === "VariableDeclarator") {
			const bound = new Set<string>();
			collectParamNames(node.id as AstNode, bound);
			for (const name of bound) bumpCustodyDecl(name);
			const parentVarDecl = parents[parents.length - 1];
			const init = unwrapNoAwait(node.init as AstNode | undefined);
			if (
				!parents.includes(resolvedReadFn as AstNode) &&
				parentVarDecl?.type === "VariableDeclaration" &&
				parentVarDecl.kind === "const" &&
				isAstNode(node.id) &&
				node.id.type === "Identifier" &&
				typeof node.id.name === "string" &&
				init &&
				isSafePlainCustodyObjectLiteral(init) &&
				!ctx.reassignedNames.has(node.id.name)
			) {
				freshObjectCandidates.set(node.id.name, node.id);
			}
		} else if (node.type === "CatchClause" && isAstNode(node.param)) {
			const bound = new Set<string>();
			collectParamNames(node.param, bound);
			for (const name of bound) bumpCustodyDecl(name);
		} else if (
			(node.type === "FunctionDeclaration" ||
				node.type === "FunctionExpression" ||
				node.type === "ClassDeclaration" ||
				node.type === "ClassExpression") &&
			isAstNode(node.id) &&
			typeof node.id.name === "string"
		) {
			bumpCustodyDecl(node.id.name);
		}
		if (isFunctionLike(node)) {
			const paramNames = new Set<string>();
			for (const p of node.params) collectParamNames(p, paramNames);
			for (const name of paramNames) bumpCustodyDecl(name);
		}
		return undefined;
	};
	walkParamValueExpressions(connectFn.params, inspectCustodyDecls);
	walk(connectFn.body, inspectCustodyDecls);

	const SAFE_CUSTODY_READ_PROPS = new Set(["token", "webhookKey", "expiresAt"]);
	const isInsideVerifyThenCallback = (parents: AstNode[]): boolean =>
		parents.some((anc, idx) => {
			if (!isFunctionLike(anc)) return false;
			const call = parents[idx - 1];
			if (call?.type !== "CallExpression") return false;
			const callee = unwrapNoAwait(call.callee as AstNode | undefined);
			return (
				callee?.type === "MemberExpression" &&
				propertyKeyName(
					callee.property as AstNode | undefined,
					Boolean(callee.computed),
				) === "then" &&
				evalCustody(callee.object as AstNode | undefined)?.wholeObject === true
			);
		});

	const disqualifiedCustodyLocals = new Set<string>();
	if (freshObjectCandidates.size > 0) {
		const inspectCustodyRefs = (
			node: AstNode,
			parents: AstNode[],
		): undefined | false => {
			if (node.type !== "Identifier" || typeof node.name !== "string") {
				return undefined;
			}
			const declIdNode = freshObjectCandidates.get(node.name);
			if (!declIdNode || disqualifiedCustodyLocals.has(node.name)) {
				return undefined;
			}
			// 1. Its own VariableDeclarator.id.
			if (node === declIdNode) return undefined;

			const parent = parents[parents.length - 1];
			const grandParent = parents[parents.length - 2];

			// Pure non-value identifier positions (never skipping TS runtime expression wrappers).
			if (
				(parent?.type === "MemberExpression" &&
					!parent.computed &&
					parent.property === node) ||
				(parent?.type === "Property" &&
					!parent.computed &&
					parent.key === node &&
					parent.value !== node) ||
				isTypeOnlyIdentifierPosition(parent)
			) {
				return undefined;
			}

			// 2 & 3. Direct non-computed MemberExpression on the candidate (`copy.<prop>`).
			if (
				parent?.type === "MemberExpression" &&
				!parent.computed &&
				parent.object === node
			) {
				const propName = propertyKeyName(parent.property as AstNode, false);
				// 2. Exact static `copy.webhookKey = ...` assignment target.
				if (
					propName === "webhookKey" &&
					grandParent?.type === "AssignmentExpression" &&
					grandParent.operator === "=" &&
					grandParent.left === parent
				) {
					return undefined;
				}
				// 3. Read-only access to a safe custody property (not mutated, deleted, or called).
				// Climb transparent expression wrappers (ChainExpression, parens, TS casts/non-null/satisfies)
				// so `delete copy?.webhookKey`, `delete (copy.webhookKey)`, `delete copy.webhookKey!`,
				// and `delete (copy.webhookKey as any)` are all detected as mutations.
				const TRANSPARENT_WRAPPERS = new Set([
					"ChainExpression",
					"ParenthesizedExpression",
					"TSAsExpression",
					"TSNonNullExpression",
					"TSSatisfiesExpression",
					"TSTypeAssertion",
					"TSInstantiationExpression",
				]);
				let effectiveChild: AstNode = parent;
				let effectiveParentIdx = parents.length - 2;
				while (
					effectiveParentIdx >= 0 &&
					TRANSPARENT_WRAPPERS.has(parents[effectiveParentIdx].type)
				) {
					effectiveChild = parents[effectiveParentIdx];
					effectiveParentIdx--;
				}
				const effectiveParent =
					effectiveParentIdx >= 0 ? parents[effectiveParentIdx] : undefined;
				const isMutatedOrCalled =
					(effectiveParent?.type === "AssignmentExpression" &&
						effectiveParent.left === effectiveChild) ||
					(effectiveParent?.type === "UpdateExpression" &&
						effectiveParent.argument === effectiveChild) ||
					(effectiveParent?.type === "UnaryExpression" &&
						effectiveParent.operator === "delete" &&
						effectiveParent.argument === effectiveChild) ||
					((effectiveParent?.type === "ForInStatement" ||
						effectiveParent?.type === "ForOfStatement") &&
						effectiveParent.left === effectiveChild) ||
					(effectiveParent?.type === "CallExpression" &&
						effectiveParent.callee === effectiveChild) ||
					parents.some(
						(anc) =>
							anc.type === "ObjectPattern" || anc.type === "ArrayPattern",
					);
				if (
					propName !== null &&
					SAFE_CUSTODY_READ_PROPS.has(propName) &&
					!isMutatedOrCalled
				) {
					return undefined;
				}
			}

			// 4. `return copy` inside a `verify().then(...)` callback (matches connection.ts).
			if (
				parent?.type === "ReturnStatement" &&
				parent.argument === node &&
				isInsideVerifyThenCallback(parents)
			) {
				return undefined;
			}

			// Any other reference (`const alias = copy`, `(0, copy)`, `(copy as any)`, `delete copy.x`,
			// `copy.__proto__`, `Object.setPrototypeOf(copy, ...)`, etc.) disqualifies this candidate.
			disqualifiedCustodyLocals.add(node.name);
			return undefined;
		};
		walkParamValueExpressions(connectFn.params, inspectCustodyRefs);
		walk(connectFn.body, inspectCustodyRefs);
	}

	const freshCustodyLocals = new Set<string>();
	for (const name of freshObjectCandidates.keys()) {
		if (
			custodyDeclCounts.get(name) === 1 &&
			!allCustodyParams.has(name) &&
			!disqualifiedCustodyLocals.has(name)
		) {
			freshCustodyLocals.add(name);
		}
	}

	// Propagate any local aliases, param defaults, catch defaults, loop targets, local object property writes, or destructuring of custody variables.
	for (let pass = 0; pass < 16; pass++) {
		const before = bindingWeight(custodyVars);
		for (const param of connectFn.params) {
			bindPatternTaint(
				param,
				null,
				custodyVars,
				new Set<CredentialKind>(),
				ctx.claimedWebhookNodes,
				evalCustody,
			);
		}
		if (resolvedReadFn) {
			for (const param of resolvedReadFn.params) {
				bindPatternTaint(
					param,
					null,
					custodyVars,
					new Set<CredentialKind>(),
					ctx.claimedWebhookNodes,
					evalCustody,
				);
			}
		}
		const propagateCustodyNode = (
			node: AstNode,
			parents: AstNode[],
		): undefined | false => {
			if (isFunctionLike(node)) {
				for (const param of node.params) {
					bindPatternTaint(
						param,
						null,
						custodyVars,
						new Set<CredentialKind>(),
						ctx.claimedWebhookNodes,
						evalCustody,
					);
				}
			}
			if (node.type === "VariableDeclarator") {
				const initTaint = evalCustody(node.init as AstNode | undefined);
				bindPatternTaint(
					node.id as AstNode,
					initTaint,
					custodyVars,
					new Set<CredentialKind>(),
					ctx.claimedWebhookNodes,
					evalCustody,
				);
			} else if (node.type === "CatchClause" && isAstNode(node.param)) {
				bindPatternTaint(
					node.param,
					null,
					custodyVars,
					new Set<CredentialKind>(),
					ctx.claimedWebhookNodes,
					evalCustody,
				);
			} else if (
				node.type === "ForOfStatement" ||
				node.type === "ForInStatement"
			) {
				const rhsTaint =
					node.type === "ForOfStatement"
						? evalIterableElementTaint(
								node.right as AstNode | undefined,
								evalCustody,
							)
						: (() => {
								const t = evalCustody(node.right as AstNode | undefined);
								return t && !t.wholeObject
									? makeTaint(t.kinds, false, false)
									: null;
							})();
				const rawLeft = node.left as AstNode | undefined;
				if (rawLeft?.type === "VariableDeclaration") {
					for (const decl of (rawLeft.declarations as AstNode[]) ?? []) {
						bindPatternTaint(
							decl.id as AstNode,
							rhsTaint,
							custodyVars,
							new Set<CredentialKind>(),
							ctx.claimedWebhookNodes,
							evalCustody,
						);
					}
				} else {
					const left = unwrapNoAwait(rawLeft);
					if (left) {
						if (left.type === "ObjectPattern" || left.type === "ArrayPattern") {
							bindPatternTaint(
								left,
								rhsTaint,
								custodyVars,
								new Set<CredentialKind>(),
								ctx.claimedWebhookNodes,
								evalCustody,
							);
						} else if (rhsTaint) {
							if (
								left.type === "Identifier" &&
								typeof left.name === "string" &&
								isLexicallyDeclaredLocal(left.name, parents, connectFn)
							) {
								joinBinding(custodyVars, left.name, rhsTaint);
							} else if (left.type === "MemberExpression") {
								const obj = unwrapNoAwait(left.object as AstNode | undefined);
								if (
									obj?.type === "Identifier" &&
									typeof obj.name === "string" &&
									isLexicallyDeclaredLocal(
										obj.name,
										parents,
										connectFn,
										allCustodyParams,
									)
								) {
									joinBinding(
										custodyVars,
										obj.name,
										makeTaint(rhsTaint.kinds, false, false),
									);
								}
							}
						}
					}
				}
			} else if (
				node.type === "ClassDeclaration" &&
				isAstNode(node.id) &&
				typeof node.id.name === "string"
			) {
				let classTaint = evalCustody(node.superClass as AstNode | undefined);
				if (isAstNode(node.body)) {
					for (const member of (node.body.body as AstNode[]) ?? []) {
						if (
							member.type === "PropertyDefinition" ||
							member.type === "AccessorProperty"
						) {
							classTaint = mergeTaint(
								classTaint,
								evalCustody(member.value as AstNode | undefined),
							);
							if (member.computed) {
								classTaint = mergeTaint(
									classTaint,
									evalCustody(member.key as AstNode | undefined),
								);
							}
						} else if (member.type === "MethodDefinition" && member.computed) {
							classTaint = mergeTaint(
								classTaint,
								evalCustody(member.key as AstNode | undefined),
							);
						}
					}
				}
				if (classTaint) {
					joinBinding(
						custodyVars,
						node.id.name,
						makeTaint(classTaint.kinds, false, false),
					);
				}
			} else if (node.type === "AssignmentExpression") {
				const left = unwrapNoAwait(node.left as AstNode);
				if (!left) return undefined;
				const rightTaint = evalCustody(node.right as AstNode | undefined);
				if (left.type === "ObjectPattern" || left.type === "ArrayPattern") {
					bindPatternTaint(
						left,
						rightTaint,
						custodyVars,
						new Set<CredentialKind>(),
						ctx.claimedWebhookNodes,
						evalCustody,
					);
				} else if (
					rightTaint &&
					left.type === "Identifier" &&
					typeof left.name === "string" &&
					isLexicallyDeclaredLocal(left.name, parents, connectFn)
				) {
					joinBinding(custodyVars, left.name, rightTaint);
				} else if (rightTaint && left.type === "MemberExpression") {
					const obj = unwrapNoAwait(left.object as AstNode | undefined);
					const prop = propertyKeyName(
						left.property as AstNode | undefined,
						Boolean(left.computed),
					);
					const isSafeWebhookSelfCopy =
						prop === "webhookKey" &&
						obj?.type === "Identifier" &&
						typeof obj.name === "string" &&
						freshCustodyLocals.has(obj.name) &&
						custodyVars.get(obj.name)?.wholeObject === true &&
						isLexicallyDeclaredLocal(
							obj.name,
							parents,
							connectFn,
							allCustodyParams,
						) &&
						isSafeUint8ArrayCopy(node.right as AstNode, evalCustody, parents);
					if (
						!isSafeWebhookSelfCopy &&
						obj?.type === "Identifier" &&
						typeof obj.name === "string" &&
						isLexicallyDeclaredLocal(
							obj.name,
							parents,
							connectFn,
							allCustodyParams,
						)
					) {
						joinBinding(
							custodyVars,
							obj.name,
							makeTaint(rightTaint.kinds, false, false),
						);
					}
				}
			}
			return undefined;
		};
		walkParamValueExpressions(connectFn.params, propagateCustodyNode);
		if (resolvedReadFn) {
			walkParamValueExpressions(resolvedReadFn.params, propagateCustodyNode);
		}
		walk(connectFn.body, propagateCustodyNode);
		if (bindingWeight(custodyVars) === before) break;
	}

	const classifyCustodyCall = (
		callee: AstNode | null | undefined,
	): DestinationClass => {
		if (callee?.type === "MemberExpression") {
			const obj = unwrapNoAwait(callee.object as AstNode);
			const prop = propertyKeyName(
				callee.property as AstNode,
				Boolean(callee.computed),
			);
			if (obj?.type === "Identifier" && obj.name === "console") {
				return "log.output";
			}
			if (
				obj?.type === "MemberExpression" &&
				unwrapNoAwait(obj.object as AstNode)?.type === "Identifier" &&
				(unwrapNoAwait(obj.object as AstNode)?.name as string) === "process" &&
				(propertyKeyName(obj.property as AstNode, Boolean(obj.computed)) ===
					"stdout" ||
					propertyKeyName(obj.property as AstNode, Boolean(obj.computed)) ===
						"stderr")
			) {
				return "log.output";
			}
			if (obj?.type === "Identifier" && obj.name === "Bun") {
				return prop === "fetch"
					? "network.global_fetch"
					: prop === "write"
						? "storage.filesystem"
						: prop === "spawn" || prop === "spawnSync"
							? "process.subprocess"
							: "unclassified.exit";
			}
			if (
				obj?.type === "Identifier" &&
				obj.name === "JSON" &&
				prop === "stringify"
			) {
				return "serialization.encode";
			}
			if (prop && FS_WRITE_NAMES.has(prop)) return "storage.filesystem";
			if (prop && PROCESS_SPAWN_NAMES.has(prop)) return "process.subprocess";
		} else if (
			callee?.type === "Identifier" &&
			typeof callee.name === "string"
		) {
			if (GLOBAL_FETCH_NAMES.has(callee.name)) return "network.global_fetch";
			if (FS_WRITE_NAMES.has(callee.name)) return "storage.filesystem";
			if (PROCESS_SPAWN_NAMES.has(callee.name)) return "process.subprocess";
			if (SERIALIZATION_NAMES.has(callee.name)) return "serialization.encode";
		}
		return "unclassified.exit";
	};

	const checkCustodyAssignmentEscape = (
		site: "connect" | "connect.read",
		left: AstNode,
		rightTaint: TaintState | null,
		parents: AstNode[],
		rootFn: FunctionLike,
		excludeParams: Set<string>,
	): void => {
		const checkPattern = (
			pattern: AstNode | null | undefined,
			taint: TaintState | null,
		): void => {
			const unwrapped = unwrapNoAwait(pattern);
			if (!unwrapped) return;
			if (unwrapped !== pattern) {
				checkPattern(unwrapped, taint);
				return;
			}
			if (pattern.type === "AssignmentPattern") {
				const effective = mergeTaint(
					taint,
					evalCustody(pattern.right as AstNode | undefined),
				);
				checkPattern(pattern.left as AstNode, effective);
				return;
			}
			if (pattern.type === "RestElement") {
				checkPattern(
					pattern.argument as AstNode,
					taint ? makeTaint(taint.kinds) : null,
				);
				return;
			}
			if (pattern.type === "Identifier" && typeof pattern.name === "string") {
				if (taint && !isLexicallyDeclaredLocal(pattern.name, parents, rootFn)) {
					for (const k of taint.kinds) {
						addObservation(ctx.readSites, site, k, "escape.return_or_throw");
					}
				}
				return;
			}
			if (pattern.type === "MemberExpression") {
				if (taint) {
					const obj = unwrapNoAwait(pattern.object as AstNode | undefined);
					// Property writes onto caller parameters or external objects escape custody immediately;
					// property writes onto local containers/aliases fail closed as unclassified.exit (mirroring analyzeCallbackTaint).
					if (
						obj?.type !== "Identifier" ||
						!isLexicallyDeclaredLocal(
							obj.name as string,
							parents,
							rootFn,
							excludeParams,
						)
					) {
						for (const k of taint.kinds) {
							addObservation(ctx.readSites, site, k, "escape.return_or_throw");
						}
					} else {
						for (const k of taint.kinds) {
							addObservation(ctx.readSites, site, k, "unclassified.exit");
						}
					}
				}
				return;
			}
			if (pattern.type === "ObjectPattern") {
				const extracted = new Set<CredentialKind>();
				for (const prop of (pattern.properties as AstNode[]) ?? []) {
					if (prop.type === "Property") {
						if (taint?.wholeObject) {
							const key = propertyKeyName(
								prop.key as AstNode,
								Boolean(prop.computed),
							);
							if (key === "token") {
								extracted.add("token");
								checkPattern(prop.value as AstNode, makeTaint(["token"]));
							} else if (key === "webhookKey") {
								extracted.add("webhookKey");
								checkPattern(prop.value as AstNode, makeTaint(["webhookKey"]));
							} else if (key === null && prop.computed) {
								checkPattern(
									prop.value as AstNode,
									makeTaint(["token", "webhookKey"]),
								);
							} else {
								checkPattern(prop.value as AstNode, null);
							}
						} else {
							checkPattern(prop.value as AstNode, taint);
						}
					} else if (prop.type === "RestElement") {
						if (taint?.wholeObject) {
							const remaining = (["token", "webhookKey"] as const).filter(
								(k) => !extracted.has(k),
							);
							checkPattern(
								prop.argument as AstNode,
								remaining.length > 0 ? makeTaint(remaining, true) : null,
							);
						} else {
							checkPattern(prop.argument as AstNode, taint);
						}
					}
				}
				return;
			}
			if (pattern.type === "ArrayPattern") {
				for (const elem of (pattern.elements as (AstNode | null)[]) ?? []) {
					checkPattern(elem, taint);
				}
			}
		};
		checkPattern(left, rightTaint);
	};

	const collectLocalFnMap = (
		body: AstNode,
		skipFn?: FunctionLike | null,
	): Map<string, FunctionLike> => {
		const map = new Map<string, FunctionLike>();
		walk(body, (node) => {
			if (skipFn && node === skipFn) return false;
			if (
				node.type === "FunctionDeclaration" &&
				isAstNode(node.id) &&
				typeof node.id.name === "string"
			) {
				map.set(node.id.name, node as FunctionLike);
			} else if (node.type === "VariableDeclarator") {
				const init = unwrapNoAwait(node.init as AstNode | undefined);
				if (
					isAstNode(node.id) &&
					node.id.type === "Identifier" &&
					typeof node.id.name === "string" &&
					isFunctionLike(init)
				) {
					map.set(node.id.name, init);
				}
			}
			return undefined;
		});
		return map;
	};

	const connectLocalFns = collectLocalFnMap(connectFn.body, resolvedReadFn);
	const readLocalFns = resolvedReadFn
		? new Map([
				...connectLocalFns,
				...collectLocalFnMap(resolvedReadFn.body, null),
			])
		: connectLocalFns;

	const checkCustodyReturnedClosures = (
		site: "connect" | "connect.read",
		expr: AstNode | null | undefined,
		skipFn: FunctionLike | null,
		allowOuterArguments = true,
	): void => {
		const unwrappedExpr = unwrapNoAwait(expr);
		if (!unwrappedExpr) return;
		const localFnMap = site === "connect" ? connectLocalFns : readLocalFns;
		const canCaptureOuterArgs =
			allowOuterArguments &&
			(site === "connect"
				? connectFn.type !== "ArrowFunctionExpression"
				: resolvedReadFn?.type !== "ArrowFunctionExpression");
		const visitedLocalFns = new Set<FunctionLike>();
		const inspectFunctionCapture = (
			fnNode: FunctionLike,
			capturesOuterArguments: boolean,
		): void => {
			if (fnNode === skipFn || visitedLocalFns.has(fnNode)) return;
			visitedLocalFns.add(fnNode);
			const innerParams = new Set<string>();
			for (const p of fnNode.params) collectParamNames(p, innerParams);
			const scanLexical = (
				sub: AstNode | null | undefined,
				shadowSet: Set<string>,
				parentNode: AstNode | null,
			): void => {
				if (!sub) return;
				if (sub.type === "BlockStatement") {
					const blockShadow = new Set<string>(shadowSet);
					for (const st of (sub.body as AstNode[]) ?? []) {
						if (
							(st.type === "FunctionDeclaration" ||
								st.type === "ClassDeclaration") &&
							isAstNode(st.id) &&
							typeof st.id.name === "string"
						) {
							blockShadow.add(st.id.name);
						} else if (st.type === "VariableDeclaration") {
							for (const d of (st.declarations as AstNode[]) ?? []) {
								collectParamNames(d.id as AstNode, blockShadow);
							}
						} else {
							collectHoistedVarNames(st, blockShadow);
						}
					}
					for (const st of (sub.body as AstNode[]) ?? []) {
						scanLexical(st, blockShadow, sub);
					}
					return;
				}
				if (sub.type === "CatchClause") {
					if (isAstNode(sub.param)) {
						walkParamValueExpressions([sub.param], (exprNode, exprParents) => {
							scanLexical(
								exprNode,
								shadowSet,
								exprParents[exprParents.length - 1] ?? null,
							);
							return false;
						});
					}
					const catchShadow = new Set<string>(shadowSet);
					if (isAstNode(sub.param)) collectParamNames(sub.param, catchShadow);
					scanLexical(sub.body as AstNode, catchShadow, sub);
					return;
				}
				if (
					sub.type === "ForStatement" ||
					sub.type === "ForInStatement" ||
					sub.type === "ForOfStatement"
				) {
					const loopShadow = new Set<string>(shadowSet);
					const initOrLeft = (
						sub.type === "ForStatement" ? sub.init : sub.left
					) as AstNode | undefined;
					if (initOrLeft?.type === "VariableDeclaration") {
						for (const d of (initOrLeft.declarations as AstNode[]) ?? []) {
							collectParamNames(d.id as AstNode, loopShadow);
						}
					}
					for (const c of childNodes(sub)) {
						scanLexical(c, loopShadow, sub);
					}
					return;
				}
				if (sub !== fnNode && isFunctionLike(sub)) {
					inspectFunctionCapture(
						sub,
						sub.type === "ArrowFunctionExpression" &&
							capturesOuterArguments &&
							!shadowSet.has("arguments"),
					);
					return;
				}
				if (sub.type === "Identifier" && typeof sub.name === "string") {
					if (shadowSet.has(sub.name)) return;
					if (
						parentNode?.type === "MemberExpression" &&
						!parentNode.computed &&
						parentNode.property === sub
					) {
						return;
					}
					if (
						parentNode?.type === "Property" &&
						!parentNode.computed &&
						parentNode.key === sub &&
						parentNode.value !== sub
					) {
						return;
					}
					if (sub.name === "arguments" && capturesOuterArguments) {
						addObservation(
							ctx.readSites,
							site,
							"token",
							"escape.return_or_throw",
						);
						addObservation(
							ctx.readSites,
							site,
							"webhookKey",
							"escape.return_or_throw",
						);
						return;
					}
					const capture = custodyVars.get(sub.name);
					if (capture) {
						if (
							capture.wholeObject &&
							parentNode?.type === "MemberExpression" &&
							parentNode.object === sub
						) {
							const prop = propertyKeyName(
								parentNode.property as AstNode,
								Boolean(parentNode.computed),
							);
							if (prop === "token") {
								addObservation(
									ctx.readSites,
									site,
									"token",
									"escape.return_or_throw",
								);
								return;
							}
							if (prop === "webhookKey") {
								addObservation(
									ctx.readSites,
									site,
									"webhookKey",
									"escape.return_or_throw",
								);
								return;
							}
						}
						for (const k of capture.kinds) {
							addObservation(ctx.readSites, site, k, "escape.return_or_throw");
						}
					}
					const nestedLocalFn = localFnMap.get(sub.name);
					if (nestedLocalFn) {
						inspectFunctionCapture(
							nestedLocalFn,
							nestedLocalFn.type === "ArrowFunctionExpression" &&
								canCaptureOuterArgs,
						);
					}
					return;
				}
				for (const c of childNodes(sub)) {
					scanLexical(c, shadowSet, sub);
				}
			};
			const priorUntaintedParams = new Set<string>();
			for (const p of fnNode.params) {
				walkParamValueExpressions([p], (exprNode, exprParents) => {
					scanLexical(
						exprNode,
						priorUntaintedParams,
						exprParents[exprParents.length - 1] ?? null,
					);
					return false;
				});
				const boundHere = new Set<string>();
				collectParamNames(p, boundHere);
				for (const name of boundHere) {
					if (!custodyVars.has(name)) {
						priorUntaintedParams.add(name);
					}
				}
			}
			scanLexical(fnNode.body, innerParams, fnNode);
		};

		walk(unwrappedExpr, (child, childParents) => {
			if (child.type === "CallExpression") {
				const callCallee = unwrapNoAwait(child.callee as AstNode | undefined);
				if (
					callCallee?.type === "MemberExpression" &&
					propertyKeyName(
						callCallee.property as AstNode | undefined,
						Boolean(callCallee.computed),
					) === "issue"
				) {
					return false;
				}
			}
			if (isFunctionLike(child)) {
				inspectFunctionCapture(
					child,
					child.type === "ArrowFunctionExpression" && canCaptureOuterArgs,
				);
				return false;
			}
			if (child.type === "Identifier" && typeof child.name === "string") {
				const parent = childParents[childParents.length - 1];
				if (
					parent?.type === "Property" &&
					!parent.computed &&
					parent.key === child &&
					parent.value !== child
				) {
					return undefined;
				}
				const localFn = localFnMap.get(child.name);
				if (localFn) {
					inspectFunctionCapture(
						localFn,
						localFn.type === "ArrowFunctionExpression" && canCaptureOuterArgs,
					);
				}
			}
			return undefined;
		});
	};

	const inspectCustodyReceiverCall = (
		site: "connect" | "connect.read",
		callee: AstNode | null,
		args: AstNode[],
	): void => {
		if (callee?.type !== "MemberExpression") return;
		const receiverTaint = evalCustody(callee.object as AstNode | undefined);
		if (!receiverTaint) return;
		const methodProp = propertyKeyName(
			callee.property as AstNode | undefined,
			Boolean(callee.computed),
		);
		if (callee.computed && methodProp === null) {
			for (const k of receiverTaint.kinds) {
				addObservation(ctx.readSites, site, k, "unclassified.exit");
			}
			return;
		}
		if (methodProp && CALLBACK_RECEIVER_METHODS.has(methodProp)) {
			const hasSpread = args.some((a) => a.type === "SpreadElement");
			const cbArgIndex =
				methodProp === "replace" || methodProp === "replaceAll" ? 1 : 0;
			const cbArg = unwrapNoAwait(args[cbArgIndex]);
			const isStaticStringReplace =
				!hasSpread &&
				(methodProp === "replace" || methodProp === "replaceAll") &&
				isStaticStringOrRegexLiteral(args[0]) &&
				cbArg !== null &&
				staticString(cbArg) !== null;
			const isStaticSymbolMatchOp =
				!hasSpread &&
				SYMBOL_MATCH_STRING_METHODS.has(methodProp) &&
				(args.length === 0 || isStaticStringOrRegexLiteral(args[0])) &&
				(methodProp !== "split" ||
					args.length <= 1 ||
					unwrapNoAwait(args[1])?.type === "Literal");
			const isVerifyPromiseChain = (
				target: AstNode | null | undefined,
			): boolean => {
				const expr = unwrapNoAwait(target);
				if (expr?.type !== "CallExpression") return false;
				const c = unwrapNoAwait(expr.callee as AstNode | undefined);
				if (
					verifyParamName !== null &&
					!ctx.reassignedNames.has(verifyParamName) &&
					!custodyDeclCounts.has(verifyParamName) &&
					c?.type === "Identifier" &&
					c.name === verifyParamName
				) {
					return true;
				}
				if (c?.type === "MemberExpression") {
					const p = propertyKeyName(
						c.property as AstNode | undefined,
						Boolean(c.computed),
					);
					return (
						(p === "then" || p === "catch") &&
						isVerifyPromiseChain(c.object as AstNode | undefined)
					);
				}
				return false;
			};
			const isSafeVerifyChainInlineCallback =
				site === "connect" &&
				!hasSpread &&
				(methodProp === "then" || methodProp === "catch") &&
				args.length === 1 &&
				isFunctionLike(cbArg) &&
				cbArg.params.every((p) => p.type === "Identifier") &&
				isVerifyPromiseChain(callee.object as AstNode | undefined);
			if (
				!isStaticStringReplace &&
				!isStaticSymbolMatchOp &&
				!isSafeVerifyChainInlineCallback
			) {
				const dest: DestinationClass =
					!hasSpread &&
					(cbArg?.type === "Identifier" || cbArg?.type === "MemberExpression")
						? classifyCustodyCall(cbArg)
						: "unclassified.exit";
				for (const k of receiverTaint.kinds) {
					addObservation(ctx.readSites, site, k, dest);
				}
			}
		}
	};

	// Scan connect() (including default parameter expressions) outside inner read().
	const visitConnectCustody = (
		node: AstNode,
		parents: AstNode[],
	): undefined | false => {
		if (node === resolvedReadFn) return false;

		// Safe custody patterns:
		// 1. typeof verified.token, regex.test(verified.token), instanceof Uint8Array, .byteLength
		if (
			node.type === "UnaryExpression" &&
			node.operator === "typeof" &&
			evalCustody(node.argument as AstNode)
		) {
			const t = evalCustody(node.argument as AstNode);
			if (t)
				for (const k of t.kinds)
					addObservation(ctx.readSites, "connect", k, "broker.custody");
			return undefined;
		}
		if (node.type === "BinaryExpression" && node.operator === "instanceof") {
			const t = evalCustody(node.left as AstNode);
			if (t) {
				const isSafeWebhookInstanceof =
					isUint8ArrayCallee(node.right as AstNode, parents) &&
					t.kinds.size === 1 &&
					t.kinds.has("webhookKey") &&
					!t.wholeObject;
				for (const k of t.kinds)
					addObservation(
						ctx.readSites,
						"connect",
						k,
						isSafeWebhookInstanceof ? "broker.custody" : "unclassified.exit",
					);
				return undefined;
			}
		}
		if (
			node.computed &&
			(node.type === "Property" || node.type === "MemberExpression")
		) {
			const keyed = evalCustody(
				(node.type === "Property" ? node.key : node.property) as AstNode,
			);
			if (keyed) {
				const parent = parents[parents.length - 1];
				const isOuterMemberWrite =
					node.type === "MemberExpression" &&
					parent?.type === "AssignmentExpression" &&
					parent.left === node &&
					(() => {
						const obj = unwrapNoAwait(node.object as AstNode | undefined);
						return (
							obj?.type !== "Identifier" ||
							!isLexicallyDeclaredLocal(
								obj.name as string,
								parents,
								connectFn,
								connectParams,
							)
						);
					})();
				for (const k of keyed.kinds) {
					addObservation(
						ctx.readSites,
						"connect",
						k,
						isOuterMemberWrite ? "escape.return_or_throw" : "unclassified.exit",
					);
				}
			}
		}
		if (node.type === "MemberExpression") {
			const prop = propertyKeyName(
				node.property as AstNode,
				Boolean(node.computed),
			);
			if (prop === "byteLength") {
				const t = evalCustody(node.object as AstNode);
				if (t) {
					for (const k of t.kinds)
						addObservation(ctx.readSites, "connect", k, "broker.custody");
					return undefined;
				}
			}
		}
		if (node.type === "NewExpression") {
			const callee = unwrapNoAwait(node.callee as AstNode);
			const newArgs = (node.arguments as AstNode[]) ?? [];
			if (isSafeUint8ArrayCopy(node, evalCustody, parents)) {
				addObservation(
					ctx.readSites,
					"connect",
					"webhookKey",
					"broker.custody",
				);
				// Continue walking arguments so nested side-effects inside new Uint8Array(...) are inspected.
				return undefined;
			}
			for (const arg of newArgs) {
				const target =
					arg.type === "SpreadElement" ? (arg.argument as AstNode) : arg;
				const t = evalCustody(target);
				if (!t) continue;
				const dest: DestinationClass =
					callee?.type === "Identifier" && callee.name === "Error"
						? "escape.return_or_throw"
						: callee?.type === "Identifier" && callee.name === "Request"
							? "provider.http.non_auth_field"
							: "unclassified.exit";
				for (const k of t.kinds)
					addObservation(ctx.readSites, "connect", k, dest);
			}
		}
		if (node.type === "CallExpression") {
			const callee = unwrapNoAwait(node.callee as AstNode);
			const args = (node.arguments as AstNode[]) ?? [];
			inspectCustodyReceiverCall("connect", callee, args);
			if (callee?.type === "MemberExpression") {
				const prop = propertyKeyName(
					callee.property as AstNode,
					Boolean(callee.computed),
				);
				// .fill(0) zeroization
				if (prop === "fill") {
					const objTaint = evalCustody(callee.object as AstNode);
					if (
						objTaint &&
						args.length === 1 &&
						args[0].type === "Literal" &&
						args[0].value === 0
					) {
						for (const k of objTaint.kinds)
							addObservation(ctx.readSites, "connect", k, "broker.custody");
						return undefined;
					}
				}
				// regex.test(verified.token)
				if (prop === "test") {
					const obj = unwrapNoAwait(callee.object as AstNode);
					const argTaint = evalCustody(args[0]);
					if (
						obj?.type === "Literal" &&
						"regex" in obj &&
						obj.regex &&
						argTaint
					) {
						for (const k of argTaint.kinds)
							addObservation(ctx.readSites, "connect", k, "broker.custody");
						return undefined;
					}
				}
			}
			const taintedArgs = args
				.map((arg) =>
					evalCustody(
						arg.type === "SpreadElement" ? (arg.argument as AstNode) : arg,
					),
				)
				.filter((t): t is TaintState => t !== null);
			if (taintedArgs.length > 0) {
				const dest = classifyCustodyCall(callee);
				for (const t of taintedArgs) {
					for (const k of t.kinds) {
						addObservation(ctx.readSites, "connect", k, dest);
					}
				}
			}
		}
		if (node.type === "TaggedTemplateExpression") {
			const quasi = node.quasi as AstNode;
			for (const expr of (quasi.expressions as AstNode[]) ?? []) {
				const t = evalCustody(expr);
				if (t) {
					for (const k of t.kinds)
						addObservation(ctx.readSites, "connect", k, "storage.database");
				}
			}
		}
		if (node.type === "ThrowStatement" || node.type === "YieldExpression") {
			checkCustodyReturnedClosures(
				"connect",
				node.argument as AstNode | undefined,
				resolvedReadFn,
			);
			const t = evalCustody(node.argument as AstNode | undefined);
			if (t) {
				for (const k of t.kinds)
					addObservation(ctx.readSites, "connect", k, "escape.return_or_throw");
			}
		}
		if (
			node.type === "PropertyDefinition" ||
			node.type === "AccessorProperty"
		) {
			checkCustodyReturnedClosures(
				"connect",
				node.value as AstNode | undefined,
				resolvedReadFn,
			);
			const vt = evalCustody(node.value as AstNode | undefined);
			if (vt) {
				for (const k of vt.kinds)
					addObservation(ctx.readSites, "connect", k, "escape.return_or_throw");
			}
			if (node.computed) {
				const kt = evalCustody(node.key as AstNode | undefined);
				if (kt) {
					for (const k of kt.kinds)
						addObservation(
							ctx.readSites,
							"connect",
							k,
							"escape.return_or_throw",
						);
				}
			}
		}
		if (node.type === "MethodDefinition" && node.computed) {
			const kt = evalCustody(node.key as AstNode | undefined);
			if (kt) {
				for (const k of kt.kinds)
					addObservation(ctx.readSites, "connect", k, "unclassified.exit");
			}
		}
		if (node.type === "ImportExpression") {
			for (const part of [
				node.source as AstNode | undefined,
				node.options as AstNode | undefined,
			]) {
				const t = evalCustody(part);
				if (t) {
					for (const k of t.kinds)
						addObservation(ctx.readSites, "connect", k, "unclassified.exit");
				}
			}
		}
		if (
			(node.type === "ClassDeclaration" || node.type === "ClassExpression") &&
			isAstNode(node.superClass)
		) {
			const superTaint = evalCustody(node.superClass);
			if (superTaint) {
				for (const k of superTaint.kinds)
					addObservation(ctx.readSites, "connect", k, "unclassified.exit");
			}
		}
		if (node.type === "Decorator") {
			const decTaint = evalCustody(node.expression as AstNode | undefined);
			if (decTaint) {
				for (const k of decTaint.kinds)
					addObservation(ctx.readSites, "connect", k, "unclassified.exit");
			}
		}
		if (node.type === "WithStatement") {
			const withTaint = evalCustody(node.object as AstNode | undefined);
			if (withTaint) {
				for (const k of withTaint.kinds)
					addObservation(ctx.readSites, "connect", k, "unclassified.exit");
			}
		}
		if (node.type === "BinaryExpression" && node.operator === "in") {
			for (const side of [
				node.left as AstNode | undefined,
				node.right as AstNode | undefined,
			]) {
				const t = evalCustody(side);
				if (t) {
					for (const k of t.kinds)
						addObservation(ctx.readSites, "connect", k, "unclassified.exit");
				}
			}
		}
		if (node.type === "AssignmentExpression") {
			const left = node.left as AstNode;
			const leftTaint = evalCustody(left);
			// Clearing credentials.token = "" or defensive single-arg non-spread Uint8Array copy
			if (
				leftTaint?.kinds.has("token") &&
				staticString(node.right as AstNode) === ""
			) {
				addObservation(ctx.readSites, "connect", "token", "broker.custody");
				return undefined;
			}
			const leftObj =
				left.type === "MemberExpression"
					? unwrapNoAwait(left.object as AstNode | undefined)
					: null;
			const leftProp =
				left.type === "MemberExpression"
					? propertyKeyName(left.property as AstNode, Boolean(left.computed))
					: null;
			if (
				leftObj?.type === "Identifier" &&
				typeof leftObj.name === "string" &&
				freshCustodyLocals.has(leftObj.name) &&
				custodyVars.get(leftObj.name)?.wholeObject === true &&
				isLexicallyDeclaredLocal(
					leftObj.name,
					parents,
					connectFn,
					connectParams,
				) &&
				leftProp === "webhookKey" &&
				isSafeUint8ArrayCopy(node.right as AstNode, evalCustody, parents)
			) {
				addObservation(
					ctx.readSites,
					"connect",
					"webhookKey",
					"broker.custody",
				);
				// Do NOT return false: keep walking RHS so nested sinks inside new Uint8Array(...) are inspected.
				return undefined;
			}
			checkCustodyAssignmentEscape(
				"connect",
				left,
				evalCustody(node.right as AstNode | undefined),
				parents,
				connectFn,
				connectParams,
			);
		}
		if (
			(node.type === "ForOfStatement" || node.type === "ForInStatement") &&
			isAstNode(node.left) &&
			node.left.type !== "VariableDeclaration"
		) {
			const loopTaint =
				node.type === "ForOfStatement"
					? evalIterableElementTaint(
							node.right as AstNode | undefined,
							evalCustody,
						)
					: (() => {
							const t = evalCustody(node.right as AstNode | undefined);
							return t && !t.wholeObject
								? makeTaint(t.kinds, false, false)
								: null;
						})();
			checkCustodyAssignmentEscape(
				"connect",
				node.left,
				loopTaint,
				parents,
				connectFn,
				connectParams,
			);
			if (unwrapNoAwait(node.left)?.type === "MemberExpression" && loopTaint) {
				for (const k of loopTaint.kinds) {
					addObservation(ctx.readSites, "connect", k, "unclassified.exit");
				}
			}
		}
		// Structural fail-closed check: any nested closure in connect() capturing custody variables
		// fails closed regardless of escape channel (return, throw, local wrapper, reassignment,
		// outer assignment, or call argument), except the abort zeroer and binding-key comparator.
		if (isFunctionLike(node) && node !== resolvedReadFn) {
			const parent = parents[parents.length - 1];
			let isExemptCustodyCallback = false;
			if (
				parent?.type === "CallExpression" &&
				Array.isArray(parent.arguments) &&
				(parent.arguments as AstNode[]).includes(node)
			) {
				const pCallee = unwrapNoAwait(parent.callee as AstNode | undefined);
				if (pCallee?.type === "MemberExpression") {
					const pProp = propertyKeyName(
						pCallee.property as AstNode | undefined,
						Boolean(pCallee.computed),
					);
					const pArgs = parent.arguments as AstNode[];
					// Exempt `lifetime.addEventListener("abort", () => { credentials.token = ""; credentials.webhookKey.fill(0); })`
					if (
						pProp === "addEventListener" &&
						pArgs[1] === node &&
						staticString(pArgs[0]) === "abort" &&
						node.params.length === 0 &&
						node.body.type === "BlockStatement"
					) {
						const stmts = (node.body.body as AstNode[]) ?? [];
						const onlyZeroes =
							stmts.length > 0 &&
							stmts.every((st) => {
								if (st.type !== "ExpressionStatement") return false;
								const expr = unwrapNoAwait(st.expression as AstNode);
								if (expr?.type === "AssignmentExpression") {
									return (
										evalCustody(expr.left as AstNode)?.kinds.has("token") ===
											true && staticString(expr.right as AstNode) === ""
									);
								}
								if (expr?.type === "CallExpression") {
									const c = unwrapNoAwait(expr.callee as AstNode);
									const fillArgs = (expr.arguments as AstNode[]) ?? [];
									return (
										c?.type === "MemberExpression" &&
										propertyKeyName(
											c.property as AstNode,
											Boolean(c.computed),
										) === "fill" &&
										evalCustody(c.object as AstNode)?.kinds.has(
											"webhookKey",
										) === true &&
										fillArgs.length === 1 &&
										fillArgs[0]?.type === "Literal" &&
										fillArgs[0].value === 0
									);
								}
								return false;
							});
						if (onlyZeroes) isExemptCustodyCallback = true;
					}
					// Exempt `(Object.keys(binding)).some((key) => binding[key] !== verified[key])`
					if (
						(pProp === "some" || pProp === "every") &&
						pArgs.length === 1 &&
						pArgs[0] === node &&
						node.params.every((p) => p.type === "Identifier") &&
						evalCustody(pCallee.object as AstNode | undefined) === null &&
						node.body.type === "BinaryExpression" &&
						(node.body.operator === "!==" || node.body.operator === "===")
					) {
						const ownPredParams = new Set<string>();
						for (const p of node.params) collectParamNames(p, ownPredParams);
						let readsSecret = false;
						walk(node.body, (sub, subParents) => {
							if (
								sub.type === "CallExpression" ||
								sub.type === "NewExpression"
							) {
								readsSecret = true;
								return undefined;
							}
							if (sub.type === "MemberExpression") {
								const objTaint = evalCustody(sub.object as AstNode | undefined);
								const k = propertyKeyName(
									sub.property as AstNode,
									Boolean(sub.computed),
								);
								if (k === "token" || k === "webhookKey") {
									readsSecret = true;
								} else if (objTaint && !objTaint.wholeObject) {
									readsSecret = true;
								} else if (
									objTaint?.wholeObject &&
									sub.computed &&
									k === null
								) {
									// Allow `verified[key]` only when `key` is the predicate's plain Identifier param iterating binding keys.
									const propId = unwrapNoAwait(
										sub.property as AstNode | undefined,
									);
									if (
										propId?.type !== "Identifier" ||
										!ownPredParams.has(propId.name as string)
									) {
										readsSecret = true;
									}
								}
								return undefined;
							}
							if (sub.type === "Identifier" && typeof sub.name === "string") {
								const p = subParents[subParents.length - 1];
								if (
									p?.type === "MemberExpression" &&
									!p.computed &&
									p.property === sub
								) {
									return undefined;
								}
								if (p?.type === "MemberExpression" && p.object === sub) {
									return undefined;
								}
								const t = evalCustody(sub);
								if (t && !ownPredParams.has(sub.name)) {
									readsSecret = true;
								}
							}
							return undefined;
						});
						if (!readsSecret) isExemptCustodyCallback = true;
					}
				}
			}
			if (!isExemptCustodyCallback) {
				const nearestNonArrowIdx = (() => {
					for (let i = parents.length - 1; i >= 0; i--) {
						if (
							isFunctionLike(parents[i]) &&
							parents[i].type !== "ArrowFunctionExpression"
						) {
							return i;
						}
					}
					return -1;
				})();
				const allowOuterArgs =
					nearestNonArrowIdx === -1 ||
					(() => {
						const call = parents[nearestNonArrowIdx - 1];
						if (call?.type !== "CallExpression") return false;
						const callee = unwrapNoAwait(call.callee as AstNode | undefined);
						return (
							callee?.type === "MemberExpression" &&
							propertyKeyName(
								callee.property as AstNode | undefined,
								Boolean(callee.computed),
							) === "then" &&
							evalCustody(callee.object as AstNode | undefined)?.wholeObject ===
								true
						);
					})();
				checkCustodyReturnedClosures(
					"connect",
					node,
					resolvedReadFn,
					allowOuterArgs,
				);
			}
		}
		// Return from connect() itself (including returned methods, getters, and closures) must never leak credentials!
		if (node.type === "ReturnStatement") {
			const enclosingFn = [...parents].reverse().find(isFunctionLike);
			if (!enclosingFn) {
				checkCustodyReturnedClosures(
					"connect",
					node.argument as AstNode | undefined,
					resolvedReadFn,
				);
				const arg = unwrapNoAwait(node.argument as AstNode);
				if (arg?.type === "ObjectExpression") {
					for (const prop of (arg.properties as AstNode[]) ?? []) {
						if (prop.type === "Property" && prop.computed) {
							const kt = evalCustody(prop.key as AstNode | undefined);
							if (kt) {
								for (const k of kt.kinds)
									addObservation(
										ctx.readSites,
										"connect",
										k,
										"escape.return_or_throw",
									);
							}
						}
						const target =
							prop.type === "SpreadElement"
								? (prop.argument as AstNode)
								: (prop.value as AstNode);
						const t = evalCustody(target);
						if (t) {
							for (const k of t.kinds)
								addObservation(
									ctx.readSites,
									"connect",
									k,
									"escape.return_or_throw",
								);
						}
					}
				} else {
					const t = evalCustody(arg);
					if (t) {
						for (const k of t.kinds)
							addObservation(
								ctx.readSites,
								"connect",
								k,
								"escape.return_or_throw",
							);
					}
				}
			}
		}
		return undefined;
	};
	for (const param of connectFn.params) {
		walk(param, visitConnectCustody);
	}
	walk(connectFn.body, visitConnectCustody);

	// Scan connect.read() (including default parameter expressions) to verify credentials only flow
	// to run(credentials, abort) inside broker.issue and never escape.
	if (resolvedReadFn) {
		// Shared single source of truth for `broker.issue(..., { ..., run: (abort) => ... })` callbacks:
		// requires a plain non-computed `init` Property named `run` whose value is the callback function
		// (rejecting getters like `{ get run() { ... } }`, computed keys, and eager direct arguments).
		const isAuthorizedBrokerIssueCallback = (
			fnNode: AstNode,
			fnParents: AstNode[],
		): boolean => {
			const parent = fnParents[fnParents.length - 1];
			const grandParent = fnParents[fnParents.length - 2];
			const greatGrandParent = fnParents[fnParents.length - 3];
			const greatGrandCallee =
				greatGrandParent?.type === "CallExpression"
					? unwrapNoAwait(greatGrandParent.callee as AstNode)
					: null;
			return (
				isFunctionLike(fnNode) &&
				fnNode.params.every((p) => p.type === "Identifier") &&
				parent?.type === "Property" &&
				parent.kind === "init" &&
				!parent.computed &&
				parent.value === fnNode &&
				propertyKeyName(parent.key as AstNode, false) === "run" &&
				grandParent?.type === "ObjectExpression" &&
				greatGrandCallee?.type === "MemberExpression" &&
				propertyKeyName(
					greatGrandCallee.property as AstNode,
					Boolean(greatGrandCallee.computed),
				) === "issue" &&
				isUnshadowedUnreassignedBroker(
					greatGrandCallee.object as AstNode | undefined,
					[
						...readFnParents,
						...fnParents.slice(0, Math.max(0, fnParents.length - 3)),
					],
				)
			);
		};

		const visitReadCustody = (
			node: AstNode,
			parents: AstNode[],
		): undefined | false => {
			if (node.type === "CallExpression") {
				const callee = unwrapNoAwait(node.callee as AstNode);
				const args = (node.arguments as AstNode[]) ?? [];
				inspectCustodyReceiverCall("connect.read", callee, args);
				const hasSpread = args.some((a) => a.type === "SpreadElement");
				const taintedArgs = args
					.map((a, i) => ({
						index: i,
						taint: evalCustody(
							a.type === "SpreadElement" ? (a.argument as AstNode) : a,
						),
					}))
					.filter(
						(entry): entry is { index: number; taint: TaintState } =>
							entry.taint !== null,
					);
				if (taintedArgs.length === 0) return undefined;

				const insideBrokerIssue = parents.some(
					(anc, idx) =>
						isFunctionLike(anc) &&
						isAuthorizedBrokerIssueCallback(anc, parents.slice(0, idx)),
				);

				if (
					isUnshadowedUnreassignedRun(callee, parents) &&
					insideBrokerIssue &&
					!hasSpread &&
					taintedArgs.every((a) => a.index === 0)
				) {
					for (const { taint } of taintedArgs) {
						for (const k of taint.kinds) {
							addObservation(
								ctx.readSites,
								"connect.read",
								k,
								"broker.dispatch",
							);
						}
					}
					// Do NOT return false: keep walking arguments so nested sinks in run(...) are inspected.
					return undefined;
				}
				const dest = classifyCustodyCall(callee);
				for (const { taint } of taintedArgs) {
					for (const k of taint.kinds) {
						addObservation(ctx.readSites, "connect.read", k, dest);
					}
				}
				return undefined;
			}
			if (node.type === "NewExpression") {
				const callee = unwrapNoAwait(node.callee as AstNode);
				for (const arg of (node.arguments as AstNode[]) ?? []) {
					const target =
						arg.type === "SpreadElement" ? (arg.argument as AstNode) : arg;
					const t = evalCustody(target);
					if (!t) continue;
					const dest: DestinationClass =
						callee?.type === "Identifier" && callee.name === "Error"
							? "escape.return_or_throw"
							: callee?.type === "Identifier" && callee.name === "Request"
								? "provider.http.non_auth_field"
								: "unclassified.exit";
					for (const k of t.kinds) {
						addObservation(ctx.readSites, "connect.read", k, dest);
					}
				}
			}
			if (node.type === "TaggedTemplateExpression") {
				const quasi = node.quasi as AstNode;
				for (const expr of (quasi.expressions as AstNode[]) ?? []) {
					const t = evalCustody(expr);
					if (t) {
						for (const k of t.kinds) {
							addObservation(
								ctx.readSites,
								"connect.read",
								k,
								"storage.database",
							);
						}
					}
				}
			}
			if (node.type === "ThrowStatement" || node.type === "YieldExpression") {
				checkCustodyReturnedClosures(
					"connect.read",
					node.argument as AstNode | undefined,
					null,
				);
				const t = evalCustody(node.argument as AstNode | undefined);
				if (t) {
					for (const k of t.kinds) {
						addObservation(
							ctx.readSites,
							"connect.read",
							k,
							"escape.return_or_throw",
						);
					}
				}
			}
			if (
				node.type === "PropertyDefinition" ||
				node.type === "AccessorProperty"
			) {
				checkCustodyReturnedClosures(
					"connect.read",
					node.value as AstNode | undefined,
					null,
				);
				const vt = evalCustody(node.value as AstNode | undefined);
				if (vt) {
					for (const k of vt.kinds) {
						addObservation(
							ctx.readSites,
							"connect.read",
							k,
							"escape.return_or_throw",
						);
					}
				}
				if (node.computed) {
					const kt = evalCustody(node.key as AstNode | undefined);
					if (kt) {
						for (const k of kt.kinds) {
							addObservation(
								ctx.readSites,
								"connect.read",
								k,
								"escape.return_or_throw",
							);
						}
					}
				}
			}
			if (node.type === "MethodDefinition" && node.computed) {
				const kt = evalCustody(node.key as AstNode | undefined);
				if (kt) {
					for (const k of kt.kinds) {
						addObservation(
							ctx.readSites,
							"connect.read",
							k,
							"unclassified.exit",
						);
					}
				}
			}
			if (node.type === "ImportExpression") {
				for (const part of [
					node.source as AstNode | undefined,
					node.options as AstNode | undefined,
				]) {
					const t = evalCustody(part);
					if (t) {
						for (const k of t.kinds) {
							addObservation(
								ctx.readSites,
								"connect.read",
								k,
								"unclassified.exit",
							);
						}
					}
				}
			}
			if (
				(node.type === "ClassDeclaration" || node.type === "ClassExpression") &&
				isAstNode(node.superClass)
			) {
				const superTaint = evalCustody(node.superClass);
				if (superTaint) {
					for (const k of superTaint.kinds) {
						addObservation(
							ctx.readSites,
							"connect.read",
							k,
							"unclassified.exit",
						);
					}
				}
			}
			if (node.type === "Decorator") {
				const decTaint = evalCustody(node.expression as AstNode | undefined);
				if (decTaint) {
					for (const k of decTaint.kinds) {
						addObservation(
							ctx.readSites,
							"connect.read",
							k,
							"unclassified.exit",
						);
					}
				}
			}
			if (node.type === "WithStatement") {
				const withTaint = evalCustody(node.object as AstNode | undefined);
				if (withTaint) {
					for (const k of withTaint.kinds) {
						addObservation(
							ctx.readSites,
							"connect.read",
							k,
							"unclassified.exit",
						);
					}
				}
			}
			if (node.type === "BinaryExpression" && node.operator === "in") {
				for (const side of [
					node.left as AstNode | undefined,
					node.right as AstNode | undefined,
				]) {
					const t = evalCustody(side);
					if (t) {
						for (const k of t.kinds) {
							addObservation(
								ctx.readSites,
								"connect.read",
								k,
								"unclassified.exit",
							);
						}
					}
				}
			}
			if (node.type === "BinaryExpression" && node.operator === "instanceof") {
				const t = evalCustody(node.left as AstNode);
				if (t) {
					const fullReadParents = [...readFnParents, ...parents];
					const isSafeWebhookInstanceof =
						isUint8ArrayCallee(node.right as AstNode, fullReadParents) &&
						t.kinds.size === 1 &&
						t.kinds.has("webhookKey") &&
						!t.wholeObject;
					for (const k of t.kinds) {
						addObservation(
							ctx.readSites,
							"connect.read",
							k,
							isSafeWebhookInstanceof ? "broker.custody" : "unclassified.exit",
						);
					}
				}
			}
			if (
				node.computed &&
				(node.type === "Property" || node.type === "MemberExpression")
			) {
				const keyed = evalCustody(
					(node.type === "Property" ? node.key : node.property) as AstNode,
				);
				if (keyed) {
					const parent = parents[parents.length - 1];
					const isOuterMemberWrite =
						node.type === "MemberExpression" &&
						parent?.type === "AssignmentExpression" &&
						parent.left === node &&
						(() => {
							const obj = unwrapNoAwait(node.object as AstNode | undefined);
							return (
								obj?.type !== "Identifier" ||
								!isLexicallyDeclaredLocal(
									obj.name as string,
									parents,
									resolvedReadFn,
									new Set([...connectParams, ...readParams]),
								)
							);
						})();
					for (const k of keyed.kinds) {
						addObservation(
							ctx.readSites,
							"connect.read",
							k,
							isOuterMemberWrite
								? "escape.return_or_throw"
								: "unclassified.exit",
						);
					}
				}
			}
			if (node.type === "AssignmentExpression") {
				checkCustodyAssignmentEscape(
					"connect.read",
					node.left as AstNode,
					evalCustody(node.right as AstNode | undefined),
					parents,
					resolvedReadFn,
					new Set([...connectParams, ...readParams]),
				);
			}
			if (
				(node.type === "ForOfStatement" || node.type === "ForInStatement") &&
				isAstNode(node.left) &&
				node.left.type !== "VariableDeclaration"
			) {
				const loopTaint =
					node.type === "ForOfStatement"
						? evalIterableElementTaint(
								node.right as AstNode | undefined,
								evalCustody,
							)
						: (() => {
								const t = evalCustody(node.right as AstNode | undefined);
								return t && !t.wholeObject
									? makeTaint(t.kinds, false, false)
									: null;
							})();
				checkCustodyAssignmentEscape(
					"connect.read",
					node.left,
					loopTaint,
					parents,
					resolvedReadFn,
					new Set([...connectParams, ...readParams]),
				);
				if (
					unwrapNoAwait(node.left)?.type === "MemberExpression" &&
					loopTaint
				) {
					for (const k of loopTaint.kinds) {
						addObservation(
							ctx.readSites,
							"connect.read",
							k,
							"unclassified.exit",
						);
					}
				}
			}
			if (node.type === "ReturnStatement") {
				checkCustodyReturnedClosures(
					"connect.read",
					node.argument as AstNode | undefined,
					null,
				);
				const t = evalCustody(node.argument as AstNode);
				if (t) {
					for (const k of t.kinds)
						addObservation(
							ctx.readSites,
							"connect.read",
							k,
							"escape.return_or_throw",
						);
				}
			}
			if (isFunctionLike(node)) {
				const isBrokerIssueRunCallback = isAuthorizedBrokerIssueCallback(
					node,
					parents,
				);
				if (!isBrokerIssueRunCallback) {
					const hasInterveningNonArrow = parents.some(
						(anc) =>
							isFunctionLike(anc) && anc.type !== "ArrowFunctionExpression",
					);
					checkCustodyReturnedClosures(
						"connect.read",
						node,
						null,
						!hasInterveningNonArrow,
					);
				}
			}
			if (
				node.type === "ArrowFunctionExpression" &&
				isAstNode(node.body) &&
				node.body.type !== "BlockStatement"
			) {
				checkCustodyReturnedClosures("connect.read", node.body, null);
				const t = evalCustody(node.body);
				if (t) {
					for (const k of t.kinds)
						addObservation(
							ctx.readSites,
							"connect.read",
							k,
							"escape.return_or_throw",
						);
				}
			}
			return undefined;
		};
		for (const param of resolvedReadFn.params) {
			walk(param, visitReadCustody);
		}
		walk(resolvedReadFn.body, visitReadCustody);
	}
}

function analyzeProvisionCallback(
	ctx: FileContext,
	verifyArg: AstNode | undefined,
	symbol: string,
	localFunctions: Map<string, FunctionLike>,
	cache: Map<string, FileContext>,
): void {
	const target = unwrapNoAwait(verifyArg);
	const fn = isFunctionLike(target)
		? target
		: target?.type === "Identifier" && typeof target.name === "string"
			? (localFunctions.get(target.name) ?? ctx.topFunctions.get(target.name))
			: null;

	const provisionClass: AllowedDestinationClass = ctx.relPath.startsWith(
		"evals/",
	)
		? "broker.provision.synthetic"
		: "broker.provision";

	if (!fn) {
		addObservation(ctx.readSites, symbol, "token", provisionClass);
		addObservation(ctx.readSites, symbol, "webhookKey", provisionClass);
		return;
	}

	const supplied = new Set<CredentialKind>();
	walk(fn.body, (node) => {
		if (node.type === "Property") {
			const key = propertyKeyName(node.key as AstNode, Boolean(node.computed));
			if (key === "token") supplied.add("token");
			if (key === "webhookKey") {
				ctx.claimedWebhookNodes.add(node);
				if (isAstNode(node.key)) ctx.claimedWebhookNodes.add(node.key);
				if (isAstNode(node.value)) ctx.claimedWebhookNodes.add(node.value);
				supplied.add("webhookKey");
			}
		} else if (node.type === "SpreadElement") {
			// Spreading an object that may carry Credentials fields.
			supplied.add("token");
			supplied.add("webhookKey");
		}
		return undefined;
	});

	if (supplied.size === 0) {
		supplied.add("token");
		supplied.add("webhookKey");
	}

	for (const kind of supplied) {
		addObservation(ctx.readSites, symbol, kind, provisionClass);
	}

	// Also ensure the verify callback itself does not leak token/webhookKey to logs/network/etc.
	walk(fn.body, (node) => {
		if (node.type === "CallExpression") {
			const callee = unwrapNoAwait(node.callee as AstNode);
			const args = (node.arguments as AstNode[]) ?? [];
			const isConsole =
				callee?.type === "MemberExpression" &&
				unwrapNoAwait(callee.object as AstNode)?.type === "Identifier" &&
				(unwrapNoAwait(callee.object as AstNode)?.name as string) === "console";
			const isFetch =
				callee?.type === "Identifier" &&
				GLOBAL_FETCH_NAMES.has(String(callee.name));
			if (isConsole || isFetch) {
				const dest: DestinationClass = isConsole
					? "log.output"
					: "network.global_fetch";
				for (const arg of args) {
					walk(arg, (sub) => {
						if (sub.type === "Identifier" && sub.name === "token") {
							addObservation(ctx.readSites, symbol, "token", dest);
						} else if (sub.type === "Identifier" && sub.name === "webhookKey") {
							addObservation(ctx.readSites, symbol, "webhookKey", dest);
						}
						return undefined;
					});
				}
			}
		}
		return undefined;
	});
	void cache;
}

function analyzeFile(
	ctx: FileContext,
	cache: Map<string, FileContext>,
): ObservedAccess[] {
	if (ctx.relPath === BROKER_CONNECTION_FILE) {
		analyzeBrokerCustodyFile(ctx);
	} else {
		// Track connection objects, nested wrappers, bound read method aliases, and local functions.
		type BoundArg = { arg: AstNode; parents: AstNode[] };
		type BoundReadInfo = {
			boundArgs: BoundArg[];
			hasSpread: boolean;
		};

		const connectionVars = new Set<string>();
		const wrapperVars = new Map<string, WrapperShape>();
		const readAliasMap = new Map<string, BoundReadInfo>();
		const localFunctions = new Map<string, FunctionLike>([
			...ctx.topFunctions,
			...ctx.declaredHelpers,
		]);
		const credentialsVars = new Set<string>();

		const MAX_WRAPPER_DEPTH = 8;
		const MAX_FIXPOINT_PASSES = 16;

		const cloneType = (shape: TypeShape, depth = 0): TypeShape => ({
			directConnection: shape.directConnection,
			wrapper:
				shape.wrapper && depth < MAX_WRAPPER_DEPTH
					? cloneShape(shape.wrapper, depth)
					: null,
		});

		const cloneShape = (shape: WrapperShape, depth = 0): WrapperShape => {
			const out: WrapperShape = new Map();
			if (depth >= MAX_WRAPPER_DEPTH) return out;
			for (const [k, v] of shape) {
				const cloned = cloneType(v, depth + 1);
				if (
					cloned.directConnection ||
					(cloned.wrapper && cloned.wrapper.size > 0)
				) {
					out.set(k, {
						directConnection: cloned.directConnection,
						wrapper:
							cloned.wrapper && cloned.wrapper.size > 0 ? cloned.wrapper : null,
					});
				}
			}
			return out;
		};

		const mergeShapes = (
			target: WrapperShape,
			source: WrapperShape,
			depth = 0,
		): boolean => {
			if (depth >= MAX_WRAPPER_DEPTH) return false;
			let updated = false;
			for (const [k, v] of source) {
				const existing = target.get(k);
				if (!existing) {
					const cloned = cloneType(v, depth + 1);
					if (
						cloned.directConnection ||
						(cloned.wrapper && cloned.wrapper.size > 0)
					) {
						target.set(k, {
							directConnection: cloned.directConnection,
							wrapper:
								cloned.wrapper && cloned.wrapper.size > 0
									? cloned.wrapper
									: null,
						});
						updated = true;
					}
				} else {
					if (v.directConnection && !existing.directConnection) {
						existing.directConnection = true;
						updated = true;
					}
					if (v.wrapper && depth + 1 < MAX_WRAPPER_DEPTH) {
						if (!existing.wrapper) {
							const cloned = cloneShape(v.wrapper, depth + 1);
							if (cloned.size > 0) {
								existing.wrapper = cloned;
								updated = true;
							}
						} else if (mergeShapes(existing.wrapper, v.wrapper, depth + 1)) {
							updated = true;
						}
					}
				}
			}
			return updated;
		};

		const addConnectionVar = (name: string): boolean => {
			if (connectionVars.has(name)) return false;
			connectionVars.add(name);
			return true;
		};

		const recordReadAlias = (name: string, info: BoundReadInfo): boolean => {
			const existing = readAliasMap.get(name);
			if (!existing) {
				readAliasMap.set(name, {
					boundArgs: [...info.boundArgs],
					hasSpread: info.hasSpread,
				});
				return true;
			}
			if (existing.hasSpread) return false;
			const sameShape =
				!info.hasSpread &&
				existing.boundArgs.length === info.boundArgs.length &&
				existing.boundArgs.every((b, idx) => b.arg === info.boundArgs[idx].arg);
			if (!sameShape) {
				readAliasMap.set(name, { boundArgs: [], hasSpread: true });
				return true;
			}
			return false;
		};

		const unwrapPatternTarget = (
			node: AstNode | null | undefined,
		): AstNode | null => {
			let current = node ?? null;
			while (
				current &&
				(current.type === "AssignmentPattern" ||
					current.type === "TSParameterProperty" ||
					current.type === "RestElement")
			) {
				current =
					current.type === "AssignmentPattern"
						? ((current.left as AstNode | undefined) ?? null)
						: current.type === "TSParameterProperty"
							? ((current.parameter as AstNode | undefined) ?? null)
							: ((current.argument as AstNode | undefined) ?? null);
			}
			return current;
		};

		const extractReadAliasFromPattern = (pattern: AstNode): boolean => {
			if (pattern.type !== "ObjectPattern") return false;
			let updated = false;
			let extractedRead = false;
			for (const prop of (pattern.properties as AstNode[]) ?? []) {
				if (prop.type === "Property") {
					const key = propertyKeyName(
						prop.key as AstNode,
						Boolean(prop.computed),
					);
					if (key === "read") {
						extractedRead = true;
						const val = unwrapPatternTarget(prop.value as AstNode);
						if (val?.type === "Identifier" && typeof val.name === "string") {
							if (
								recordReadAlias(val.name, { boundArgs: [], hasSpread: false })
							)
								updated = true;
						}
					}
				}
			}
			for (const prop of (pattern.properties as AstNode[]) ?? []) {
				if (prop.type === "RestElement" && !extractedRead) {
					const val = unwrapPatternTarget(prop.argument as AstNode);
					if (val?.type === "Identifier" && typeof val.name === "string") {
						if (addConnectionVar(val.name)) updated = true;
					}
				}
			}
			return updated;
		};

		const bindWrapperShape = (
			target: AstNode,
			shape: WrapperShape,
		): boolean => {
			if (shape.size === 0) return false;
			let updated = false;
			if (target.type === "Identifier" && typeof target.name === "string") {
				const existing = wrapperVars.get(target.name);
				if (!existing) {
					const cloned = cloneShape(shape, 0);
					if (cloned.size > 0) {
						wrapperVars.set(target.name, cloned);
						updated = true;
					}
				} else if (mergeShapes(existing, shape, 0)) {
					updated = true;
				}
			} else if (target.type === "ObjectPattern") {
				const extractedKeys = new Set<string>();
				for (const prop of (target.properties as AstNode[]) ?? []) {
					if (prop.type !== "Property") continue;
					const key = propertyKeyName(
						prop.key as AstNode,
						Boolean(prop.computed),
					);
					if (key) extractedKeys.add(key);
					if (!key || !shape.has(key)) continue;
					const entry = shape.get(key);
					const val = unwrapPatternTarget(prop.value as AstNode);
					if (!val || !entry) continue;
					if (entry.directConnection) {
						if (val.type === "Identifier" && typeof val.name === "string") {
							if (addConnectionVar(val.name)) updated = true;
						} else if (val.type === "ObjectPattern") {
							if (extractReadAliasFromPattern(val)) updated = true;
						}
					}
					if (entry.wrapper && bindWrapperShape(val, entry.wrapper)) {
						updated = true;
					}
				}
				for (const prop of (target.properties as AstNode[]) ?? []) {
					if (prop.type !== "RestElement") continue;
					const restTarget = unwrapPatternTarget(prop.argument as AstNode);
					if (!restTarget) continue;
					const remaining: WrapperShape = new Map();
					for (const [k, v] of shape) {
						if (!extractedKeys.has(k)) {
							remaining.set(k, cloneType(v, 0));
						}
					}
					if (remaining.size > 0 && bindWrapperShape(restTarget, remaining)) {
						updated = true;
					}
				}
			}
			return updated;
		};

		const extractTypeShape = (
			ann: AstNode | null | undefined,
			visitedNames: Set<string> = new Set(),
			depth = 0,
		): TypeShape => {
			const empty: TypeShape = {
				directConnection: false,
				wrapper: null,
			};
			if (!ann || depth >= MAX_WRAPPER_DEPTH) return empty;
			let inner: AstNode | undefined =
				ann.type === "TSTypeAnnotation"
					? (ann.typeAnnotation as AstNode | undefined)
					: ann;
			while (inner?.type === "TSParenthesizedType") {
				inner = inner.typeAnnotation as AstNode | undefined;
			}
			if (!inner) return empty;
			if (inner.type === "TSUnionType" || inner.type === "TSIntersectionType") {
				const merged: WrapperShape = new Map();
				let directConnection = false;
				for (const part of (inner.types as AstNode[]) ?? []) {
					const partShape = extractTypeShape(part, visitedNames, depth + 1);
					if (partShape.directConnection) directConnection = true;
					if (partShape.wrapper) mergeShapes(merged, partShape.wrapper, depth);
				}
				return {
					directConnection,
					wrapper: merged.size > 0 ? merged : null,
				};
			}
			if (inner.type === "TSTypeLiteral") {
				const shape: WrapperShape = new Map();
				for (const member of (inner.members as AstNode[]) ?? []) {
					const key = propertyKeyName(
						member.key as AstNode,
						Boolean(member.computed),
					);
					if (!key) continue;
					const sub = extractTypeShape(
						member.typeAnnotation as AstNode | undefined,
						visitedNames,
						depth + 1,
					);
					if (sub.directConnection || sub.wrapper) {
						shape.set(key, sub);
					}
				}
				return {
					directConnection: false,
					wrapper: shape.size > 0 ? shape : null,
				};
			}
			if (
				inner.type === "TSTypeReference" &&
				isAstNode(inner.typeName) &&
				inner.typeName.type === "Identifier" &&
				typeof inner.typeName.name === "string"
			) {
				const refName = inner.typeName.name;
				if (WRAPPER_UTILITY_TYPES.has(refName)) {
					const typeArgContainer = (inner.typeArguments ??
						inner.typeParameters) as AstNode | undefined;
					const typeArg = ((typeArgContainer?.params as AstNode[]) ?? [])[0];
					return typeArg
						? extractTypeShape(typeArg, visitedNames, depth + 1)
						: empty;
				}
				if (ctx.connectionWrapperTypes.has(refName)) {
					if (visitedNames.has(refName)) return empty;
					const refShape = ctx.connectionWrapperTypes.get(refName);
					return {
						directConnection: ctx.connectionTypeNames.has(refName),
						wrapper: refShape ? cloneShape(refShape, depth + 1) : null,
					};
				}
			}
			if (
				typeReferencesAny(
					inner,
					ctx.connectionTypeNames,
					ctx.brokerNamespaces,
					ctx.connectIds,
				)
			) {
				return { directConnection: true, wrapper: null };
			}
			return empty;
		};

		const bindTypedConnectionNode = (
			target: AstNode,
			typeAnn: AstNode | undefined,
		): void => {
			if (!typeAnn) return;
			const shape = extractTypeShape(typeAnn);
			if (shape.wrapper) {
				bindWrapperShape(target, shape.wrapper);
			}
			if (shape.directConnection) {
				if (target.type === "Identifier" && typeof target.name === "string") {
					connectionVars.add(target.name);
				} else if (target.type === "ObjectPattern") {
					extractReadAliasFromPattern(target);
				}
			}
			if (
				target.type === "Identifier" &&
				typeof target.name === "string" &&
				typeReferencesAny(
					typeAnn,
					ctx.credentialsTypeNames,
					ctx.brokerNamespaces,
					ctx.connectIds,
				)
			) {
				credentialsVars.add(target.name);
			}
		};

		// Pass 1: collect typed Connection/Credentials params & vars, and direct connect() results.
		walk(ctx.program, (node) => {
			if (isFunctionLike(node)) {
				for (const param of node.params) {
					const targetParam = unwrapPatternTarget(param);
					if (!targetParam) continue;
					const typeAnn = (targetParam.typeAnnotation as AstNode | undefined)
						?.typeAnnotation as AstNode | undefined;
					bindTypedConnectionNode(targetParam, typeAnn);
				}
			}
			if (node.type === "VariableDeclarator") {
				const init = unwrap(node.init as AstNode | undefined);
				const id = node.id as AstNode;
				const typeAnn = (id.typeAnnotation as AstNode | undefined)
					?.typeAnnotation as AstNode | undefined;
				bindTypedConnectionNode(id, typeAnn);
				if (id.type === "Identifier" && typeof id.name === "string") {
					if (
						init?.type === "CallExpression" &&
						isConnectCallee(
							unwrapNoAwait(init.callee as AstNode | undefined),
							ctx,
						)
					) {
						connectionVars.add(id.name);
					}
				} else if (
					id.type === "ObjectPattern" &&
					init?.type === "CallExpression" &&
					isConnectCallee(
						unwrapNoAwait(init.callee as AstNode | undefined),
						ctx,
					)
				) {
					extractReadAliasFromPattern(id);
				}
			}
			return undefined;
		});

		const mergeTypeShapes = (
			a: TypeShape,
			b: TypeShape,
			depth: number,
		): TypeShape => {
			const directConnection = a.directConnection || b.directConnection;
			if (!a.wrapper && !b.wrapper) {
				return { directConnection, wrapper: null };
			}
			const merged: WrapperShape = new Map();
			if (a.wrapper) mergeShapes(merged, a.wrapper, depth);
			if (b.wrapper) mergeShapes(merged, b.wrapper, depth);
			return {
				directConnection,
				wrapper: merged.size > 0 ? merged : null,
			};
		};

		const resolveExprShape = (
			expr: AstNode | null | undefined,
			depth = 0,
		): TypeShape => {
			const empty: TypeShape = { directConnection: false, wrapper: null };
			if (depth >= MAX_WRAPPER_DEPTH) return empty;
			const target = unwrap(expr);
			if (!target) return empty;
			if (target.type === "Identifier" && typeof target.name === "string") {
				return {
					directConnection: connectionVars.has(target.name),
					wrapper: wrapperVars.get(target.name) ?? null,
				};
			}
			if (target.type === "ConditionalExpression") {
				return mergeTypeShapes(
					resolveExprShape(target.consequent as AstNode, depth + 1),
					resolveExprShape(target.alternate as AstNode, depth + 1),
					depth,
				);
			}
			if (target.type === "LogicalExpression") {
				return mergeTypeShapes(
					resolveExprShape(target.left as AstNode, depth + 1),
					resolveExprShape(target.right as AstNode, depth + 1),
					depth,
				);
			}
			if (target.type === "SequenceExpression") {
				const exprs = (target.expressions as AstNode[]) ?? [];
				return exprs.length > 0
					? resolveExprShape(exprs[exprs.length - 1], depth + 1)
					: empty;
			}
			if (target.type === "MemberExpression") {
				const objShape = resolveExprShape(target.object as AstNode, depth + 1);
				if (!objShape.wrapper) return empty;
				const prop = propertyKeyName(
					target.property as AstNode,
					Boolean(target.computed),
				);
				return prop ? (objShape.wrapper.get(prop) ?? empty) : empty;
			}
			if (target.type === "ObjectExpression") {
				const builtShape: WrapperShape = new Map();
				let directConnection = false;
				for (const prop of (target.properties as AstNode[]) ?? []) {
					if (prop.type === "SpreadElement") {
						const spreadShape = resolveExprShape(
							prop.argument as AstNode,
							depth + 1,
						);
						if (spreadShape.directConnection) directConnection = true;
						if (spreadShape.wrapper)
							mergeShapes(builtShape, spreadShape.wrapper, depth);
						continue;
					}
					if (prop.type !== "Property") continue;
					const key = propertyKeyName(
						prop.key as AstNode,
						Boolean(prop.computed),
					);
					if (!key) continue;
					const propShape = resolveExprShape(prop.value as AstNode, depth + 1);
					if (propShape.directConnection || propShape.wrapper) {
						builtShape.set(key, cloneType(propShape, depth + 1));
					}
				}
				return {
					directConnection,
					wrapper: builtShape.size > 0 ? builtShape : null,
				};
			}
			if (target.type === "CallExpression") {
				return {
					directConnection: isConnectCallee(
						unwrapNoAwait(target.callee as AstNode),
						ctx,
					),
					wrapper: null,
				};
			}
			return empty;
		};

		const isConnectionExpr = (expr: AstNode | null | undefined): boolean =>
			resolveExprShape(expr).directConnection;

		const mergeBoundReadInfo = (
			a: BoundReadInfo | null,
			b: BoundReadInfo | null,
		): BoundReadInfo | null => {
			if (!a) return b;
			if (!b) return a;
			if (a.hasSpread || b.hasSpread) {
				return { boundArgs: [], hasSpread: true };
			}
			const sameShape =
				a.boundArgs.length === b.boundArgs.length &&
				a.boundArgs.every((item, idx) => item.arg === b.boundArgs[idx].arg);
			return sameShape
				? { boundArgs: [...a.boundArgs], hasSpread: false }
				: { boundArgs: [], hasSpread: true };
		};

		const resolveConnectionReadExpr = (
			expr: AstNode | null | undefined,
			currentParents: AstNode[],
			depth = 0,
		): BoundReadInfo | null => {
			if (depth >= MAX_WRAPPER_DEPTH) return null;
			const target = unwrap(expr);
			if (!target) return null;
			if (target.type === "Identifier" && typeof target.name === "string") {
				return readAliasMap.get(target.name) ?? null;
			}
			if (target.type === "ConditionalExpression") {
				return mergeBoundReadInfo(
					resolveConnectionReadExpr(
						target.consequent as AstNode,
						currentParents,
						depth + 1,
					),
					resolveConnectionReadExpr(
						target.alternate as AstNode,
						currentParents,
						depth + 1,
					),
				);
			}
			if (target.type === "LogicalExpression") {
				return mergeBoundReadInfo(
					resolveConnectionReadExpr(
						target.left as AstNode,
						currentParents,
						depth + 1,
					),
					resolveConnectionReadExpr(
						target.right as AstNode,
						currentParents,
						depth + 1,
					),
				);
			}
			if (target.type === "SequenceExpression") {
				const exprs = (target.expressions as AstNode[]) ?? [];
				return exprs.length > 0
					? resolveConnectionReadExpr(
							exprs[exprs.length - 1],
							currentParents,
							depth + 1,
						)
					: null;
			}
			if (target.type === "MemberExpression") {
				const prop = propertyKeyName(
					target.property as AstNode,
					Boolean(target.computed),
				);
				return prop === "read" && isConnectionExpr(target.object as AstNode)
					? { boundArgs: [], hasSpread: false }
					: null;
			}
			if (target.type === "CallExpression") {
				const callee = unwrapNoAwait(target.callee as AstNode);
				if (
					callee?.type === "MemberExpression" &&
					propertyKeyName(
						callee.property as AstNode,
						Boolean(callee.computed),
					) === "bind"
				) {
					const base = resolveConnectionReadExpr(
						callee.object as AstNode,
						currentParents,
						depth + 1,
					);
					if (!base) return null;
					const bindArgs = (target.arguments as AstNode[]) ?? [];
					const spreadInBind =
						base.hasSpread || bindArgs.some((a) => a.type === "SpreadElement");
					if (spreadInBind) {
						return { boundArgs: [...base.boundArgs], hasSpread: true };
					}
					const extra: BoundArg[] = bindArgs.slice(1).map((arg) => ({
						arg,
						parents: [...currentParents],
					}));
					return {
						boundArgs: [...base.boundArgs, ...extra],
						hasSpread: false,
					};
				}
			}
			return null;
		};

		const propagateBinding = (
			lhs: AstNode,
			rhs: AstNode | null | undefined,
			parents: AstNode[],
		): boolean => {
			const init = unwrap(rhs);
			if (!init) return false;
			let updated = false;

			const rhsShape = resolveExprShape(init, 0);
			if (rhsShape.directConnection) {
				if (lhs.type === "Identifier" && typeof lhs.name === "string") {
					if (addConnectionVar(lhs.name)) updated = true;
				} else if (lhs.type === "ObjectPattern") {
					if (extractReadAliasFromPattern(lhs)) updated = true;
				}
			}
			if (rhsShape.wrapper) {
				if (bindWrapperShape(lhs, rhsShape.wrapper)) updated = true;
			}

			const readInfo = resolveConnectionReadExpr(init, parents);
			if (
				readInfo &&
				lhs.type === "Identifier" &&
				typeof lhs.name === "string"
			) {
				if (recordReadAlias(lhs.name, readInfo)) updated = true;
			}
			return updated;
		};

		// Collect helpers lexically visible at a call site in 2 passes (non-function/class shadows
		// first, then functions/factories) so sibling helpers never capture stale pre-shadow snapshots
		// and inner-block declarations never leak upward into outer helpers.
		const collectDirectScopeHelpers = (
			statements: AstNode[],
			out: Map<string, HelperEntry>,
			params: Set<string>,
			shadowed: Set<string>,
			moduleHelpersRef: Map<string, HelperEntry>,
		): void => {
			// Pass 1: non-function variables, mutable/reassigned bindings, classes, and hoisted `var`s in nested blocks shadow outer bindings.
			const blockNonFnShadows = new Set<string>();
			for (const stmt of statements) {
				const target = unwrapExportDecl(stmt);
				if (
					target.type === "FunctionDeclaration" &&
					isAstNode(target.id) &&
					typeof target.id.name === "string"
				) {
					if (ctx.reassignedNames.has(target.id.name)) {
						out.delete(target.id.name);
						params.delete(target.id.name);
						shadowed.add(target.id.name);
						blockNonFnShadows.add(target.id.name);
					}
					continue;
				}
				if (
					target.type === "ClassDeclaration" &&
					isAstNode(target.id) &&
					typeof target.id.name === "string"
				) {
					out.delete(target.id.name);
					params.delete(target.id.name);
					shadowed.add(target.id.name);
					blockNonFnShadows.add(target.id.name);
				} else if (target.type === "VariableDeclaration") {
					for (const decl of (target.declarations as AstNode[]) ?? []) {
						if (target.kind === "const" && ctx.factoryBindings.has(decl))
							continue;
						const init = unwrapNoAwait(decl.init as AstNode | undefined);
						if (
							target.kind === "const" &&
							isAstNode(decl.id) &&
							decl.id.type === "Identifier" &&
							typeof decl.id.name === "string" &&
							isFunctionLike(init) &&
							!ctx.reassignedNames.has(decl.id.name)
						) {
							continue;
						}
						const nonFnNames = new Set<string>();
						collectParamNames(decl.id as AstNode, nonFnNames);
						for (const name of nonFnNames) {
							out.delete(name);
							params.delete(name);
							shadowed.add(name);
							blockNonFnShadows.add(name);
						}
					}
				} else if (target.type !== "FunctionDeclaration") {
					const hoistedVars = new Set<string>();
					collectHoistedVarNames(target, hoistedVars);
					for (const name of hoistedVars) {
						out.delete(name);
						params.delete(name);
						shadowed.add(name);
						blockNonFnShadows.add(name);
					}
				}
			}

			// Pass 2: register direct unreassigned functions, const function-valued declarators, and const factory bindings
			// without ever erasing Pass 1 non-function shadows in the same scope.
			const addedHere: HelperEntry[] = [];
			for (const stmt of statements) {
				const target = unwrapExportDecl(stmt);
				if (
					target.type === "FunctionDeclaration" &&
					isAstNode(target.id) &&
					typeof target.id.name === "string"
				) {
					const name = target.id.name;
					if (blockNonFnShadows.has(name) || ctx.reassignedNames.has(name)) {
						out.delete(name);
						params.delete(name);
						shadowed.add(name);
						continue;
					}
					params.delete(name);
					shadowed.delete(name);
					const entry: HelperEntry = {
						fn: target as FunctionLike,
						enclosingParams: new Set(params),
						opaqueBindings: new Set(shadowed),
						enclosingHelpers: new Map(out),
					};
					out.set(name, entry);
					addedHere.push(entry);
				} else if (target.type === "VariableDeclaration") {
					for (const decl of (target.declarations as AstNode[]) ?? []) {
						const factoryBinding =
							target.kind === "const"
								? ctx.factoryBindings.get(decl)
								: undefined;
						if (factoryBinding) {
							if (
								blockNonFnShadows.has(factoryBinding.name) ||
								ctx.reassignedNames.has(factoryBinding.name)
							) {
								out.delete(factoryBinding.name);
								params.delete(factoryBinding.name);
								shadowed.add(factoryBinding.name);
								continue;
							}
							params.delete(factoryBinding.name);
							shadowed.delete(factoryBinding.name);
							out.set(factoryBinding.name, {
								fn: factoryBinding.entry.fn,
								enclosingParams: new Set<string>(),
								opaqueBindings: new Set(factoryBinding.entry.opaqueBindings),
								enclosingHelpers: moduleHelpersRef,
							});
							continue;
						}
						const init = unwrapNoAwait(decl.init as AstNode | undefined);
						if (
							target.kind === "const" &&
							isAstNode(decl.id) &&
							decl.id.type === "Identifier" &&
							typeof decl.id.name === "string" &&
							isFunctionLike(init) &&
							!ctx.reassignedNames.has(decl.id.name)
						) {
							const name = decl.id.name;
							if (blockNonFnShadows.has(name)) {
								out.delete(name);
								params.delete(name);
								shadowed.add(name);
								continue;
							}
							params.delete(name);
							shadowed.delete(name);
							const entry: HelperEntry = {
								fn: init,
								enclosingParams: new Set(params),
								opaqueBindings: new Set(shadowed),
								enclosingHelpers: new Map(out),
							};
							out.set(name, entry);
							addedHere.push(entry);
						}
					}
				}
			}

			// Finalize sibling snapshots declared in THIS exact block only — never mutate outer helpers!
			for (const entry of addedHere) {
				entry.enclosingParams = new Set(params);
				entry.opaqueBindings = new Set(shadowed);
				entry.enclosingHelpers = new Map(out);
			}
		};

		const moduleHelpers = buildModuleHelperMap(ctx);

		const resolveLexicalScope = (
			parents: AstNode[],
		): {
			scopedHelpers: Map<string, HelperEntry>;
			injectedParams: Set<string>;
			shadowedNames: Set<string>;
		} => {
			const scopedHelpers = new Map<string, HelperEntry>(moduleHelpers);
			const injectedParams = new Set<string>();
			const shadowedNames = new Set<string>(ctx.moduleNonFnShadows);
			for (const s of ctx.moduleNonFnShadows) scopedHelpers.delete(s);
			const applyShadowPattern = (pattern: AstNode): void => {
				const names = new Set<string>();
				collectParamNames(pattern, names);
				for (const name of names) {
					scopedHelpers.delete(name);
					injectedParams.delete(name);
					shadowedNames.add(name);
				}
			};
			for (let i = 0; i < parents.length; i++) {
				const ancestor = parents[i];
				if (isFunctionLike(ancestor)) {
					if (
						ancestor.type === "FunctionExpression" &&
						isAstNode(ancestor.id) &&
						typeof ancestor.id.name === "string"
					) {
						scopedHelpers.delete(ancestor.id.name);
						injectedParams.delete(ancestor.id.name);
						shadowedNames.add(ancestor.id.name);
					}
					const fnParams = new Set<string>();
					for (const param of ancestor.params) {
						collectParamNames(param, fnParams);
					}
					for (const p of fnParams) {
						scopedHelpers.delete(p);
						shadowedNames.delete(p);
						injectedParams.add(p);
					}
					if (
						ancestor.body.type === "BlockStatement" &&
						parents[i + 1] === ancestor.body
					) {
						collectDirectScopeHelpers(
							(ancestor.body.body as AstNode[]) ?? [],
							scopedHelpers,
							injectedParams,
							shadowedNames,
							moduleHelpers,
						);
					}
				} else if (
					ancestor.type === "ClassExpression" &&
					isAstNode(ancestor.id) &&
					typeof ancestor.id.name === "string"
				) {
					scopedHelpers.delete(ancestor.id.name);
					injectedParams.delete(ancestor.id.name);
					shadowedNames.add(ancestor.id.name);
				} else if (ancestor.type === "BlockStatement") {
					collectDirectScopeHelpers(
						(ancestor.body as AstNode[]) ?? [],
						scopedHelpers,
						injectedParams,
						shadowedNames,
						moduleHelpers,
					);
				} else if (ancestor.type === "StaticBlock") {
					collectDirectScopeHelpers(
						(ancestor.body as AstNode[]) ?? [],
						scopedHelpers,
						injectedParams,
						shadowedNames,
						moduleHelpers,
					);
				} else if (ancestor.type === "SwitchStatement") {
					if (parents[i + 1]?.type === "SwitchCase") {
						const allCaseStmts: AstNode[] = [];
						for (const c of (ancestor.cases as AstNode[]) ?? []) {
							allCaseStmts.push(...((c.consequent as AstNode[]) ?? []));
						}
						collectDirectScopeHelpers(
							allCaseStmts,
							scopedHelpers,
							injectedParams,
							shadowedNames,
							moduleHelpers,
						);
					}
				} else if (
					ancestor.type === "CatchClause" &&
					isAstNode(ancestor.param)
				) {
					applyShadowPattern(ancestor.param);
				} else if (
					ancestor.type === "ForStatement" &&
					isAstNode(ancestor.init) &&
					ancestor.init.type === "VariableDeclaration"
				) {
					for (const decl of (ancestor.init.declarations as AstNode[]) ?? []) {
						applyShadowPattern(decl.id as AstNode);
					}
				} else if (
					(ancestor.type === "ForInStatement" ||
						ancestor.type === "ForOfStatement") &&
					isAstNode(ancestor.left) &&
					ancestor.left.type === "VariableDeclaration"
				) {
					for (const decl of (ancestor.left.declarations as AstNode[]) ?? []) {
						applyShadowPattern(decl.id as AstNode);
					}
				}
			}
			return { scopedHelpers, injectedParams, shadowedNames };
		};

		// Pass 2: bounded monotonic fixed-point propagation of connection aliases, wrappers, and bound `read` aliases.
		for (let pass = 0; pass < MAX_FIXPOINT_PASSES; pass++) {
			let passChanged = false;
			walk(ctx.program, (node, parents) => {
				if (node.type === "VariableDeclarator") {
					if (
						propagateBinding(node.id as AstNode, node.init as AstNode, parents)
					) {
						passChanged = true;
					}
				} else if (node.type === "AssignmentExpression") {
					if (
						propagateBinding(
							node.left as AstNode,
							node.right as AstNode,
							parents,
						)
					) {
						passChanged = true;
					}
				}
				return undefined;
			});
			if (!passChanged) break;
		}

		// Pass 3: inspect all connect(...) calls and connection.read(...) / aliased / bound / .call / .apply calls.
		walk(ctx.program, (node, parents) => {
			if (node.type !== "CallExpression") return undefined;
			const callee = unwrapNoAwait(node.callee as AstNode | undefined);
			const args = (node.arguments as AstNode[]) ?? [];

			// 3a. connect(broker, context, expected, verify, expiresAt, signal)
			if (isConnectCallee(callee, ctx)) {
				const sym = enclosingSymbol(parents);
				analyzeProvisionCallback(ctx, args[3], sym, localFunctions, cache);
				// Claim Credentials destructuring inside the same provisioning function.
				const enclosingFn = [...parents].reverse().find(isFunctionLike);
				if (enclosingFn) {
					walk(enclosingFn.body, (sub) => {
						if (sub.type === "VariableDeclarator") {
							const init = unwrapNoAwait(sub.init as AstNode);
							if (
								init?.type === "Identifier" &&
								typeof init.name === "string" &&
								credentialsVars.has(init.name) &&
								isAstNode(sub.id) &&
								sub.id.type === "ObjectPattern"
							) {
								for (const p of (sub.id.properties as AstNode[]) ?? []) {
									if (
										p.type === "Property" &&
										propertyKeyName(p.key as AstNode, Boolean(p.computed)) ===
											"webhookKey"
									) {
										ctx.claimedWebhookNodes.add(p);
										if (isAstNode(p.key)) ctx.claimedWebhookNodes.add(p.key);
									}
								}
							}
						}
						return undefined;
					});
				}
				return undefined;
			}

			// 3b. connection.read(...), aliased read(...), read.bind(...)(...), read.call(...), or read.apply(...)
			let readInfo = resolveConnectionReadExpr(callee, parents);
			let effectiveCallArgs: AstNode[] = args;
			let callDispatchAmbiguous = false;

			if (!readInfo && callee?.type === "MemberExpression") {
				const prop = propertyKeyName(
					callee.property as AstNode,
					Boolean(callee.computed),
				);
				if (prop === "call" || prop === "apply") {
					const baseRead = resolveConnectionReadExpr(
						callee.object as AstNode,
						parents,
					);
					if (baseRead) {
						readInfo = baseRead;
						if (prop === "call") {
							if (args[0]?.type === "SpreadElement") {
								callDispatchAmbiguous = true;
							} else {
								effectiveCallArgs = args.slice(1);
							}
						} else {
							const applyArray = unwrapNoAwait(args[1]);
							if (
								args[0]?.type === "SpreadElement" ||
								args[1]?.type === "SpreadElement" ||
								applyArray?.type !== "ArrayExpression" ||
								((applyArray.elements as (AstNode | null)[]) ?? []).some(
									(el) => !el || el.type === "SpreadElement",
								)
							) {
								callDispatchAmbiguous = true;
							} else {
								effectiveCallArgs = (applyArray.elements as AstNode[]) ?? [];
							}
						}
					}
				} else if (prop === "read" && args.length === 3) {
					// Untyped receiver defense-in-depth: 3-arg .read(caller, dest, callback) accessing webhookKey or token with broker import.
					const runArg = unwrapNoAwait(args[2]);
					const { scopedHelpers: fallbackScope } = resolveLexicalScope(parents);
					const candidateFn = isFunctionLike(runArg)
						? runArg
						: runArg?.type === "Identifier" && typeof runArg.name === "string"
							? (fallbackScope.get(runArg.name)?.fn ?? null)
							: null;
					if (candidateFn && candidateFn.params.length >= 1) {
						let touchesBrokerCred = false;
						walk(candidateFn, (sub) => {
							if (
								sub.type === "Property" &&
								propertyKeyName(sub.key as AstNode, Boolean(sub.computed)) ===
									"webhookKey"
							) {
								touchesBrokerCred = true;
							} else if (
								sub.type === "MemberExpression" &&
								propertyKeyName(
									sub.property as AstNode,
									Boolean(sub.computed),
								) === "webhookKey"
							) {
								touchesBrokerCred = true;
							} else if (ctx.importsBrokerPackage) {
								if (
									sub.type === "Property" &&
									propertyKeyName(sub.key as AstNode, Boolean(sub.computed)) ===
										"token"
								) {
									touchesBrokerCred = true;
								} else if (
									sub.type === "MemberExpression" &&
									propertyKeyName(
										sub.property as AstNode,
										Boolean(sub.computed),
									) === "token"
								) {
									touchesBrokerCred = true;
								}
							}
							return undefined;
						});
						if (touchesBrokerCred) {
							readInfo = { boundArgs: [], hasSpread: false };
						}
					}
				}
			}

			if (!readInfo) return undefined;

			const sym = enclosingSymbol(parents);
			const callSlotsNeeded = Math.max(0, 3 - readInfo.boundArgs.length);
			const spreadShiftsCallback =
				callDispatchAmbiguous ||
				readInfo.hasSpread ||
				effectiveCallArgs
					.slice(0, callSlotsNeeded)
					.some((arg) => arg.type === "SpreadElement");

			const combinedArgs: BoundArg[] = [
				...readInfo.boundArgs,
				...effectiveCallArgs.map((arg) => ({ arg, parents })),
			];
			const callbackSlot = spreadShiftsCallback ? undefined : combinedArgs[2];
			const callbackParents = callbackSlot?.parents ?? parents;
			const { scopedHelpers, injectedParams, shadowedNames } =
				resolveLexicalScope(callbackParents);
			const runArg = unwrapNoAwait(callbackSlot?.arg);
			const resolvedEntry =
				runArg?.type === "Identifier" && typeof runArg.name === "string"
					? scopedHelpers.get(runArg.name)
					: undefined;
			const callbackFn = isFunctionLike(runArg)
				? runArg
				: (resolvedEntry?.fn ?? null);

			if (
				!callbackFn ||
				(runArg?.type === "Identifier" &&
					ctx.ambiguousHelpers.has(String(runArg.name)))
			) {
				// Fail closed on opaque/dynamic or shadowed callback passed to connection.read.
				addObservation(
					ctx.readSites,
					sym,
					"token",
					"unclassified.dynamic_callback",
				);
				addObservation(
					ctx.readSites,
					sym,
					"webhookKey",
					"unclassified.dynamic_callback",
				);
				return undefined;
			}

			// 0-parameter authority-gate callback (e.g. catalog.refresh, event:commit) unless `arguments` is referenced.
			let usesArguments = false;
			if (callbackFn.params.length === 0) {
				walk(callbackFn.body, (sub) => {
					if (sub.type === "Identifier" && sub.name === "arguments") {
						usesArguments = true;
						return false;
					}
					return undefined;
				});
				if (!usesArguments) return undefined;
			}

			const cbHelpers = resolvedEntry
				? resolvedEntry.enclosingHelpers
				: scopedHelpers;
			const cbInjected = resolvedEntry
				? resolvedEntry.enclosingParams
				: injectedParams;
			const cbOpaque = resolvedEntry
				? resolvedEntry.opaqueBindings
				: shadowedNames;

			const result = analyzeCallbackTaint(
				ctx,
				callbackFn,
				new Map([[0, makeTaint(["token", "webhookKey"], true)]]),
				cbHelpers,
				cbInjected,
				sym,
				cache,
				new Set<string>(),
				cbOpaque,
			);

			for (const [kind, destSet] of result.destinations) {
				for (const dest of destSet) {
					addObservation(ctx.readSites, sym, kind, dest);
				}
			}
			return undefined;
		});

		// Pass 4: defense-in-depth scan for any unclaimed webhookKey property access or destructuring outside tracked broker sites.
		walk(ctx.program, (node, parents) => {
			// Skip type-only positions (interfaces, type aliases, TSPropertySignature).
			if (
				node.type === "TSPropertySignature" ||
				node.type === "TSTypeLiteral" ||
				node.type === "TSInterfaceDeclaration" ||
				node.type === "TSTypeAliasDeclaration"
			) {
				return false;
			}
			if (ctx.claimedWebhookNodes.has(node)) return undefined;

			let isUnclaimedWebhookRead = false;
			if (node.type === "MemberExpression") {
				const prop = propertyKeyName(
					node.property as AstNode,
					Boolean(node.computed),
				);
				if (prop === "webhookKey") isUnclaimedWebhookRead = true;
			} else if (
				node.type === "Property" &&
				parents.length > 0 &&
				parents[parents.length - 1].type === "ObjectPattern"
			) {
				const key = propertyKeyName(
					node.key as AstNode,
					Boolean(node.computed),
				);
				if (key === "webhookKey") isUnclaimedWebhookRead = true;
			}

			if (isUnclaimedWebhookRead) {
				const sym = enclosingSymbol(parents);
				const dest: DestinationClass =
					ctx.relPath === BROKER_RESPONSE_FILTER_FILE &&
					sym === "extractSecrets"
						? "memory.redaction_check"
						: "unclassified.exit";
				addObservation(ctx.readSites, sym, "webhookKey", dest);
			}
			return undefined;
		});
	}

	const observed: ObservedAccess[] = [];
	for (const [key, destSet] of ctx.readSites) {
		const [symbol, credential] = key.split("\0") as [string, CredentialKind];
		observed.push({
			file: ctx.relPath,
			symbol,
			credential,
			destinationClasses: [...destSet].sort(),
		});
	}
	return observed.sort(compareObserved);
}

function compareObserved(a: ObservedAccess, b: ObservedAccess): number {
	return (
		a.file.localeCompare(b.file) ||
		a.symbol.localeCompare(b.symbol) ||
		a.credential.localeCompare(b.credential)
	);
}

function parseJsonStrict(text: string, sourceName: string): unknown {
	// Reject duplicate JSON object keys using a lightweight token scan + JSON.parse.
	let duplicateKeyError: string | null;
	try {
		duplicateKeyError = findDuplicateJsonKey(text);
	} catch {
		throw new Error(`${sourceName}: invalid JSON`);
	}
	if (duplicateKeyError) {
		throw new Error(`${sourceName}: ${duplicateKeyError}`);
	}
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`${sourceName}: invalid JSON`);
	}
}

function findDuplicateJsonKey(text: string): string | null {
	let i = 0;
	const n = text.length;
	const skipWs = () => {
		while (i < n && /\s/.test(text[i])) i++;
	};
	const parseString = (): string | null => {
		if (text[i] !== '"') return null;
		const start = i++;
		while (i < n) {
			if (text[i] === BACKSLASH) {
				i += 2;
				continue;
			}
			if (text[i] === '"') {
				i++;
				return JSON.parse(text.slice(start, i)) as string;
			}
			i++;
		}
		return null;
	};
	const parseValue = (): string | null => {
		skipWs();
		if (i >= n) return null;
		const ch = text[i];
		if (ch === "{") {
			i++;
			const seen = new Set<string>();
			skipWs();
			if (text[i] === "}") {
				i++;
				return null;
			}
			while (i < n) {
				skipWs();
				const key = parseString();
				if (key === null) return null;
				if (seen.has(key)) return `duplicate JSON key "${key}"`;
				seen.add(key);
				skipWs();
				if (text[i] !== ":") return null;
				i++;
				const err = parseValue();
				if (err) return err;
				skipWs();
				if (text[i] === ",") {
					i++;
					continue;
				}
				if (text[i] === "}") {
					i++;
					return null;
				}
				return null;
			}
			return null;
		}
		if (ch === "[") {
			i++;
			skipWs();
			if (text[i] === "]") {
				i++;
				return null;
			}
			while (i < n) {
				const err = parseValue();
				if (err) return err;
				skipWs();
				if (text[i] === ",") {
					i++;
					continue;
				}
				if (text[i] === "]") {
					i++;
					return null;
				}
				return null;
			}
			return null;
		}
		if (ch === '"') {
			parseString();
			return null;
		}
		while (i < n && !/[\s,\]}]/.test(text[i])) i++;
		return null;
	};
	return parseValue();
}

export function validateCredentialExitsManifest(
	raw: unknown,
	sourceName = DEFAULT_MANIFEST_PATH,
): CredentialExitsManifest {
	if (!isObject(raw)) {
		throw new Error(`${sourceName}: manifest root must be a JSON object.`);
	}
	if (raw.schemaVersion !== SCHEMA_VERSION) {
		throw new Error(
			`${sourceName}: unsupported schemaVersion ${String(raw.schemaVersion)}; expected ${SCHEMA_VERSION}.`,
		);
	}
	if (
		!Array.isArray(raw.requirements) ||
		raw.requirements.length === 0 ||
		!raw.requirements.every(
			(item) => typeof item === "string" && /^PA-\d{2}$/.test(item),
		)
	) {
		throw new Error(
			`${sourceName}: requirements must be a nonempty list of PA-NN identifiers.`,
		);
	}
	if (
		!isObject(raw.scope) ||
		!Array.isArray(raw.scope.include) ||
		raw.scope.include.length === 0 ||
		!raw.scope.include.every(
			(p) => typeof p === "string" && p.trim().length > 0,
		) ||
		!Array.isArray(raw.scope.exclude) ||
		!raw.scope.exclude.every(
			(p) => typeof p === "string" && p.trim().length > 0,
		)
	) {
		throw new Error(
			`${sourceName}: scope must declare nonempty include and string exclude globs.`,
		);
	}
	if (!isObject(raw.destinationClasses)) {
		throw new Error(`${sourceName}: destinationClasses must be an object.`);
	}
	for (const [key, desc] of Object.entries(raw.destinationClasses)) {
		if (!ALLOWED_SET.has(key)) {
			throw new Error(
				`${sourceName}: unknown destinationClasses key "${key}".`,
			);
		}
		if (typeof desc !== "string" || !desc.trim()) {
			throw new Error(
				`${sourceName}: destinationClasses["${key}"] must be a nonempty description.`,
			);
		}
	}
	if (!Array.isArray(raw.entries)) {
		throw new Error(`${sourceName}: entries must be an array.`);
	}

	const seen = new Set<string>();
	const entries: ManifestEntry[] = [];
	for (let idx = 0; idx < raw.entries.length; idx++) {
		const item = raw.entries[idx];
		if (!isObject(item)) {
			throw new Error(`${sourceName}: entries[${idx}] must be an object.`);
		}
		const {
			file,
			symbol,
			credential,
			destinationClasses,
			justification,
			owner,
		} = item;
		if (
			typeof file !== "string" ||
			!file.trim() ||
			file.startsWith("/") ||
			file.includes(BACKSLASH) ||
			file.split("/").includes("..")
		) {
			throw new Error(
				`${sourceName}: entries[${idx}].file must be a clean repo-relative POSIX path.`,
			);
		}
		if (typeof symbol !== "string" || !symbol.trim()) {
			throw new Error(
				`${sourceName}: entries[${idx}].symbol must be a nonempty string.`,
			);
		}
		if (credential !== "token" && credential !== "webhookKey") {
			throw new Error(
				`${sourceName}: entries[${idx}].credential must be "token" or "webhookKey".`,
			);
		}
		if (
			!Array.isArray(destinationClasses) ||
			destinationClasses.length === 0 ||
			!destinationClasses.every(
				(d): d is AllowedDestinationClass =>
					typeof d === "string" &&
					ALLOWED_SET.has(d) &&
					Object.hasOwn(raw.destinationClasses as Record<string, unknown>, d),
			)
		) {
			throw new Error(
				`${sourceName}: entries[${idx}].destinationClasses must be a nonempty list of declared allowed destination classes.`,
			);
		}
		const sorted = [...new Set(destinationClasses)].sort();
		if (
			sorted.length !== destinationClasses.length ||
			sorted.some((d, i) => d !== destinationClasses[i])
		) {
			throw new Error(
				`${sourceName}: entries[${idx}].destinationClasses must be unique and sorted lexicographically.`,
			);
		}
		if (typeof justification !== "string" || !justification.trim()) {
			throw new Error(
				`${sourceName}: entries[${idx}].justification must be a nonempty string.`,
			);
		}
		if (
			typeof owner !== "string" ||
			!owner.trim() ||
			owner.startsWith("/") ||
			owner.includes(BACKSLASH)
		) {
			throw new Error(
				`${sourceName}: entries[${idx}].owner must be a nonempty workspace owner string.`,
			);
		}
		const entryKey = `${file}\0${symbol}\0${credential}`;
		if (seen.has(entryKey)) {
			throw new Error(
				`${sourceName}: duplicate manifest entry for ${file}#${symbol} (${credential}).`,
			);
		}
		seen.add(entryKey);
		entries.push({
			file,
			symbol,
			credential,
			destinationClasses: sorted,
			justification,
			owner,
		});
	}

	if (
		!isObject(raw.reviewedSources) ||
		Object.entries(raw.reviewedSources).some(
			([path, hash]) =>
				!/^(apps|packages|integrations|evals|scripts)\/[a-zA-Z0-9_./@()[\]-]+$/.test(
					path,
				) ||
				path.split("/").includes("..") ||
				typeof hash !== "string" ||
				!/^(?:sha256:)?[a-f0-9]{64}$/.test(hash),
		)
	)
		throw new Error("Expected reviewed source digests.");
	return {
		schemaVersion: SCHEMA_VERSION,
		reviewedSources: raw.reviewedSources as Record<string, string>,
		requirements: raw.requirements as string[],
		scope: {
			include: raw.scope.include as string[],
			exclude: raw.scope.exclude as string[],
		},
		destinationClasses: raw.destinationClasses as Record<
			AllowedDestinationClass,
			string
		>,
		entries,
	};
}

export function loadCredentialExitsManifest(
	manifestPath: string,
): CredentialExitsManifest {
	const rawText = readFileSync(manifestPath, "utf8");
	const parsed = parseJsonStrict(rawText, manifestPath);
	return validateCredentialExitsManifest(parsed, manifestPath);
}

function isExcludedPath(relPath: string, excludeGlobs: Bun.Glob[]): boolean {
	const normalized = normalizePosix(relPath);
	if (
		normalized.startsWith("node_modules/") ||
		normalized.includes("/node_modules/") ||
		normalized.startsWith(".turbo/") ||
		normalized.includes("/.turbo/")
	) {
		return true;
	}
	const base = posix.basename(normalized);
	for (const glob of excludeGlobs) {
		if (glob.match(normalized) || glob.match(base)) return true;
	}
	return false;
}

export function discoverSourceFiles(
	root: string,
	manifest: CredentialExitsManifest,
): string[] {
	// The inventory cannot narrow its own coverage or redirect the scan.
	if (
		manifest.scope.include.length !== 1 ||
		manifest.scope.include[0] !==
			"{apps,packages,integrations,scripts,evals}/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}" ||
		JSON.stringify(manifest.scope.exclude) !==
			JSON.stringify(["*.test.*", "**/test/**"])
	) {
		throw new Error("Restore the version 1 credential scan scope.");
	}
	const excludeGlobs = manifest.scope.exclude.map((p) => new Bun.Glob(p));
	const files = new Set<string>();
	for (const pattern of manifest.scope.include) {
		const glob = new Bun.Glob(pattern);
		for (const found of glob.scanSync({ cwd: root })) {
			const rel = normalizePosix(found);
			if (!isExcludedPath(rel, excludeGlobs)) files.add(rel);
		}
	}
	return [...files].sort();
}

export function scanCredentialAccessInSource(
	relPath: string,
	source: string,
	root = resolve(import.meta.dir, ".."),
): { observed: ObservedAccess[]; parseError?: string } {
	const cache = new Map<string, FileContext>();
	const { context, parseError } = parseFileContext(
		root,
		relPath,
		source,
		cache,
	);
	if (parseError || !context) {
		return {
			observed: [],
			parseError: parseError ?? "Unable to parse source.",
		};
	}
	return { observed: analyzeFile(context, cache) };
}

export function checkCredentialExits(options?: {
	root?: string;
	manifestPath?: string;
	manifest?: CredentialExitsManifest;
}): CredentialExitsReport {
	const root = resolve(options?.root ?? resolve(import.meta.dir, ".."));
	const manifestPath = resolve(
		root,
		options?.manifestPath ?? DEFAULT_MANIFEST_PATH,
	);
	const manifest =
		options?.manifest ?? loadCredentialExitsManifest(manifestPath);

	const files = discoverSourceFiles(root, manifest);
	const cache = new Map<string, FileContext>();
	const observed: ObservedAccess[] = [];
	const violations: CredentialExitViolation[] = [];

	for (const relPath of files) {
		const absPath = resolve(root, relPath);
		const source = readFileSync(absPath, "utf8");
		const { context, parseError } = parseFileContext(
			root,
			relPath,
			source,
			cache,
		);
		if (parseError || !context) {
			violations.push({
				kind: "parse_error",
				file: relPath,
				message: `${relPath}: failed to parse source.`,
				repair: `Fix syntax errors in ${relPath} so credential exits can be statically verified.`,
			});
			continue;
		}
		for (const entry of analyzeFile(context, cache)) {
			observed.push(entry);
		}
	}

	observed.sort(compareObserved);

	const expectedMap = new Map<string, ManifestEntry>();
	for (const entry of manifest.entries) {
		expectedMap.set(
			`${entry.file}\0${entry.symbol}\0${entry.credential}`,
			entry,
		);
	}

	const observedMap = new Map<string, ObservedAccess>();
	for (const access of observed) {
		const key = `${access.file}\0${access.symbol}\0${access.credential}`;
		const existing = observedMap.get(key);
		if (existing) {
			existing.destinationClasses = [
				...new Set([
					...existing.destinationClasses,
					...access.destinationClasses,
				]),
			].sort();
		} else {
			observedMap.set(key, {
				...access,
				destinationClasses: [...access.destinationClasses],
			});
		}
	}

	for (const [key, access] of observedMap) {
		const declared = expectedMap.get(key);
		if (!declared) {
			violations.push({
				kind: "undeclared_access",
				file: access.file,
				symbol: access.symbol,
				credential: access.credential,
				observed: access.destinationClasses,
				message: `${access.file}#${access.symbol}: undeclared broker ${access.credential} access with destination classes [${access.destinationClasses.join(", ")}].`,
				repair: `Route ${access.credential} through an approved broker adapter path or review and declare (${access.file}, ${access.symbol}, ${access.credential}) in ${normalizePosix(relative(root, manifestPath))}.`,
			});
			continue;
		}
		const sameLength =
			declared.destinationClasses.length === access.destinationClasses.length;
		const exactMatch =
			sameLength &&
			declared.destinationClasses.every(
				(dest, index) => dest === access.destinationClasses[index],
			);
		if (!exactMatch) {
			violations.push({
				kind: "changed_exit",
				file: access.file,
				symbol: access.symbol,
				credential: access.credential,
				expected: declared.destinationClasses,
				observed: access.destinationClasses,
				message: `${access.file}#${access.symbol} (${access.credential}): exit destination classes changed; expected [${declared.destinationClasses.join(", ")}] but observed [${access.destinationClasses.join(", ")}].`,
				repair: `Remove the unintended ${access.credential} exit in ${access.file}#${access.symbol} or review and update its destinationClasses in ${normalizePosix(relative(root, manifestPath))}.`,
			});
		}
	}

	for (const [key, declared] of expectedMap) {
		if (!observedMap.has(key)) {
			violations.push({
				kind: "orphan_entry",
				file: declared.file,
				symbol: declared.symbol,
				credential: declared.credential,
				expected: declared.destinationClasses,
				message: `${declared.file}#${declared.symbol} (${declared.credential}): orphaned manifest entry; no matching broker credential access was observed in source.`,
				repair: `Remove stale entry (${declared.file}, ${declared.symbol}, ${declared.credential}) from ${normalizePosix(relative(root, manifestPath))} or restore the moved symbol name.`,
			});
		}
	}

	// Classification explains known uses, but cannot prove arbitrary JavaScript
	// safe. Pin the reviewed source independently of inferred destination classes.
	const required = new Set(manifest.entries.map((entry) => entry.file));
	for (const ctx of cache.values()) {
		if (ctx.readSites.size) {
			for (const name of ctx.ambiguousHelpers) {
				const imported = ctx.relativeImports.get(name);
				if (imported) required.add(imported.targetFile);
			}
		}
		if (
			ctx.importsBrokerModule ||
			ctx.credentialHelper ||
			ctx.connectIds.size ||
			ctx.brokerNamespaces.size ||
			ctx.responseFilterIds.size ||
			ctx.connectionTypeNames.size > 1 ||
			ctx.credentialsTypeNames.size > 1
		)
			required.add(ctx.relPath);
		if (ctx.responseFilterIds.size) {
			required.add(BROKER_RESPONSE_FILTER_FILE);
			required.add(BROKER_INDEX_FILE);
		}
	}
	for (const file of new Set([
		...required,
		...Object.keys(manifest.reviewedSources),
	])) {
		const ctx = cache.get(file);
		const expectedDigest = manifest.reviewedSources[file]?.replace(
			/^sha256:/,
			"",
		);
		if (
			required.has(file) &&
			ctx &&
			Bun.SHA256.hash(ctx.source, "hex") === expectedDigest
		)
			continue;
		// Unparseable files already have an authoritative parse_error diagnosis;
		// never misdiagnose them as stale or changed review digests.
		if (
			!ctx &&
			violations.some((v) => v.file === file && v.kind === "parse_error")
		)
			continue;
		const missingOnDisk = !ctx && !existsSync(resolve(root, file));
		const outsideOrExcluded = !ctx && !missingOnDisk;
		// Missing files without a review digest already have an orphan diagnosis.
		if (
			missingOnDisk &&
			!manifest.reviewedSources[file] &&
			violations.some((v) => v.file === file)
		)
			continue;
		violations.push({
			kind: "changed_exit",
			file,
			message: `${
				missingOnDisk
					? !required.has(file)
						? "Stale review digest for missing source"
						: "Missing reviewed source"
					: outsideOrExcluded
						? "Manifest entry or review digest points to a file outside or excluded from scan scope"
						: !required.has(file)
							? "Stale review digest"
							: !manifest.reviewedSources[file]
								? "Missing review digest"
								: "Reviewed source changed"
			} in ${file}.`,
			repair: outsideOrExcluded
				? "Move the file inside manifest scope.include or remove the out-of-scope entry and review digest from the manifest."
				: "Inspect the complete source and its declared exits, then record its reviewed SHA-256 or remove a stale digest.",
		});
	}
	violations.sort(
		(a, b) =>
			a.file.localeCompare(b.file) ||
			(a.symbol ?? "").localeCompare(b.symbol ?? "") ||
			(a.credential ?? "").localeCompare(b.credential ?? "") ||
			a.kind.localeCompare(b.kind),
	);

	return {
		ok: violations.length === 0,
		root,
		manifestPath,
		filesScanned: files.length,
		observed: [...observedMap.values()].sort(compareObserved),
		violations,
	};
}

export function formatCredentialExitsReport(
	report: CredentialExitsReport,
): string {
	if (report.ok) {
		return `credential-exits: ok (${report.observed.length} declared accesses verified across ${report.filesScanned} source files).`;
	}
	const lines = [
		`credential-exits: failed with ${report.violations.length} violation(s) across ${report.filesScanned} source files:`,
	];
	for (const v of report.violations) {
		lines.push(`- [${v.kind}] ${v.message}`);
		lines.push(`  repair: ${v.repair}`);
	}
	return lines.join(NEWLINE);
}

/**
 * Programmatic integration entrypoint for tests/architecture.test.ts.
 * Throws an actionable Error if any broker token or webhookKey exit violates
 * the versioned manifest.
 */
export function assertCredentialExits(options?: {
	root?: string;
	manifestPath?: string;
	manifest?: CredentialExitsManifest;
}): CredentialExitsReport {
	const report = checkCredentialExits(options);
	if (!report.ok) {
		throw new Error(formatCredentialExitsReport(report));
	}
	return report;
}

/**
 * CLI integration entrypoint for scripts/governance.sh and .control/rules.yaml.
 * Exit codes: 0 = pass, 1 = policy violation, 2 = invalid CLI usage or manifest schema error.
 */
export function runCredentialExitsCli(argv: string[]): {
	exitCode: number;
	stdout: string;
	stderr: string;
} {
	let root: string | undefined;
	let manifestPath: string | undefined;
	let json = false;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--json") {
			json = true;
		} else if (arg === "--root") {
			const next = argv[++i];
			if (!next) {
				return {
					exitCode: 2,
					stdout: "",
					stderr: `Usage error: --root requires a directory path.${NEWLINE}`,
				};
			}
			root = next;
		} else if (arg === "--manifest") {
			const next = argv[++i];
			if (!next) {
				return {
					exitCode: 2,
					stdout: "",
					stderr: `Usage error: --manifest requires a file path.${NEWLINE}`,
				};
			}
			manifestPath = next;
		} else {
			return {
				exitCode: 2,
				stdout: "",
				stderr: `Usage error: unknown argument "${arg}". Expected [--root <dir>] [--manifest <file>] [--json].${NEWLINE}`,
			};
		}
	}

	try {
		const report = checkCredentialExits({ root, manifestPath });
		const output = json
			? `${JSON.stringify(report, null, 2)}${NEWLINE}`
			: `${formatCredentialExitsReport(report)}${NEWLINE}`;
		return report.ok
			? { exitCode: 0, stdout: output, stderr: "" }
			: { exitCode: 1, stdout: "", stderr: output };
	} catch {
		const message =
			"Check the manifest schema, scan scope and readable source paths.";
		return {
			exitCode: 2,
			stdout: "",
			stderr: `credential-exits: error: ${message}${NEWLINE}`,
		};
	}
}

if (import.meta.main) {
	const result = runCredentialExitsCli(process.argv.slice(2));
	if (result.stdout) process.stdout.write(result.stdout);
	if (result.stderr) process.stderr.write(result.stderr);
	process.exit(result.exitCode);
}
