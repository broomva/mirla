import { constants as bufferConstants } from "node:buffer";
import { createHash, timingSafeEqual } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
	type FileHandle,
	lstat,
	mkdir,
	open,
	readdir,
	unlink,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

export const DEFAULT_MIN_SECRET_BYTES = 8;
export const ABSOLUTE_MIN_SECRET_BYTES = 6;
export const DEFAULT_MAX_HEADER_COUNT = 256;
export const DEFAULT_MAX_HEADER_BYTES = 64 * 1024;
export const DEFAULT_MAX_WIRE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_DECODED_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_DECOMPRESSION_RATIO = 50;
export const DEFAULT_DECOMPRESSION_RATIO_GRACE_BYTES = 4096;
export const DEFAULT_MAX_ENCODING_CHAIN_LENGTH = 4;
export const DEFAULT_STAGING_FILE_PREFIX = "mirla-response-stage-";

const ZLIB_CHUNK_BYTES = 16 * 1024;
const MAX_ZLIB_OUTPUT_LENGTH = Math.min(
	4_294_934_528,
	bufferConstants.MAX_LENGTH,
);
const WIPE_CHUNK_BYTES = 64 * 1024;
const SAFE_PREFIX_PATTERN = /^[A-Za-z0-9._-]+$/;
const STAGING_SUFFIX = ".stage";

const TEXT_ENCODER = new TextEncoder();

export type SupportedEncoding = "identity" | "gzip" | "deflate" | "br";

export type WithholdReason =
	| "secret_echo"
	| "unsupported_encoding"
	| "decode_error"
	| "size_limit_exceeded"
	| "decompression_bomb"
	| "aborted"
	| "incomplete_inspection"
	| "recheck_denied"
	| "recheck_error"
	| "integrity_mismatch"
	| "staging_error"
	| "receipt_error"
	| "invalid_policy";

export type MatchRepresentation =
	"literal" | "case_folded" | "url_encoded" | "base64" | "base64url" | "hex";

export type MatchLocation = "header_name" | "header_value" | "body";

export type DegenerateSecretPolicy = "ignore" | "fail_closed";

export interface CredentialMaterial {
	readonly token?: string;
	readonly webhookKey?: Uint8Array | string;
	readonly extraSecrets?: ReadonlyArray<string | Uint8Array>;
}

export interface ReleaseScope {
	readonly personId: string;
	readonly workspaceId: string;
	readonly sourceId: string;
	readonly executionId: string;
	readonly grantRevision: string;
	readonly operationId?: string;
	readonly destination?: string;
	readonly agentId?: string;
	readonly agentRevision?: string;
}

export interface ProviderEffectMeta {
	readonly operationId?: string;
	readonly providerOutcome?: string;
	readonly externalReceiptId?: string | null;
	readonly actualCost?: number | null;
}

export interface ResponseLimits {
	readonly maxHeaderCount?: number;
	readonly maxHeaderBytes?: number;
	readonly maxWireBytes?: number;
	readonly maxDecodedBytes?: number;
	readonly maxDecompressionRatio?: number;
	readonly decompressionRatioGraceBytes?: number;
	readonly maxEncodingChainLength?: number;
}

export type StagingConfig =
	| { readonly mode: "memory" }
	| {
			readonly mode: "file";
			readonly directory: string;
			readonly filePrefix?: string;
	  };

export type ResponseHeadersInput =
	| Headers
	| ReadonlyArray<readonly [string, string]>
	| Readonly<Record<string, string | readonly string[] | undefined>>;

export type ResponseBodyInput =
	| ReadableStream<Uint8Array>
	| AsyncIterable<Uint8Array>
	| Uint8Array
	| ArrayBuffer
	| null
	| undefined;

export interface StagedResponseInput {
	readonly headers: ResponseHeadersInput;
	readonly body: ResponseBodyInput;
	readonly providerEffect?: ProviderEffectMeta;
}

export interface CleanInspectionSummary {
	readonly headerCount: number;
	readonly headerBytes: number;
	readonly wireBytes: number;
	readonly decodedBytes: number;
	readonly encodings: readonly SupportedEncoding[];
	readonly stagingMode: "memory" | "file";
	readonly headersSha256: string;
	readonly bodySha256: string;
	readonly secretCount: number;
	readonly completed: true;
}

export interface WithheldInspectionSummary {
	readonly headerCount: number;
	readonly headerBytes: number;
	readonly wireBytes: number;
	readonly decodedBytes: number;
	readonly encodings: readonly SupportedEncoding[];
	readonly stagingMode: "memory" | "file";
	readonly secretCount: number;
	readonly completed: boolean;
}

export interface ReleaseRecheckContext {
	readonly scope: Readonly<ReleaseScope>;
	readonly inspection: Readonly<CleanInspectionSummary>;
	readonly signal: AbortSignal;
}

export type ReleaseRecheckDecision =
	| boolean
	| {
			readonly allowed: boolean;
	  };

export type ReleaseRecheck = (
	context: ReleaseRecheckContext,
) => ReleaseRecheckDecision | Promise<ReleaseRecheckDecision>;

export interface ReleaseReceipt {
	readonly receiptId: string;
	readonly recordedAt: number;
	readonly status: "released" | "response_withheld";
	readonly reason: WithholdReason | null;
	readonly effectIndependent: true;
	readonly retryAuthorized: false;
	readonly scope: Readonly<ReleaseScope>;
	readonly stagingMode: "memory" | "file";
	readonly headerCount: number;
	readonly wireBytes: number;
	readonly decodedBytes: number;
	readonly matchLocation?: MatchLocation;
	readonly matchRepresentation?: MatchRepresentation;
	readonly providerEffect?: Readonly<ProviderEffectMeta>;
}

export interface ResponseReleased {
	readonly status: "released";
	/**
	 * Normalized response headers matching the released plaintext `body`.
	 * When compressed wire bytes (`gzip`, `deflate`, `br`) were decoded to
	 * plaintext, `content-encoding` and stale `content-length` headers are
	 * stripped; original wire headers remain available in `wireHeaders`.
	 */
	readonly headers: ReadonlyArray<readonly [string, string]>;
	readonly wireHeaders: ReadonlyArray<readonly [string, string]>;
	readonly body: Uint8Array;
	readonly inspection: Readonly<CleanInspectionSummary>;
	readonly providerEffect?: Readonly<ProviderEffectMeta>;
	readonly receipt: Readonly<ReleaseReceipt>;
}

export interface ResponseWithheld {
	readonly status: "response_withheld";
	readonly reason: WithholdReason;
	readonly effectIndependent: true;
	readonly retryAuthorized: false;
	readonly matchLocation?: MatchLocation;
	readonly matchRepresentation?: MatchRepresentation;
	readonly inspection: Readonly<WithheldInspectionSummary>;
	readonly providerEffect?: Readonly<ProviderEffectMeta>;
	readonly receipt: Readonly<ReleaseReceipt>;
}

export type ResponseFilterResult = ResponseReleased | ResponseWithheld;

/**
 * Typed error raised by trusted adapters when a staged provider response is
 * withheld before release. Carries only sanitized metadata and receipts —
 * never raw body bytes, headers, or credential fragments — and explicitly
 * marks the provider effect and billing as independent without authorizing
 * automatic resubmission.
 */
export class ResponseWithheldError extends Error {
	readonly status = "response_withheld" as const;
	readonly reason: WithholdReason;
	readonly effectIndependent = true as const;
	readonly retryAuthorized = false as const;
	readonly withheld: Readonly<ResponseWithheld>;

	constructor(withheld: Readonly<ResponseWithheld>) {
		super(`Response withheld (${withheld.reason})`);
		this.name = "ResponseWithheldError";
		this.reason = withheld.reason;
		this.withheld = withheld;
	}
}

export interface ResponseFilterOptions {
	readonly scope: ReleaseScope;
	readonly credentials: CredentialMaterial | readonly CredentialMaterial[];
	readonly priorCredentials?: readonly CredentialMaterial[];
	readonly recheckRelease: ReleaseRecheck;
	readonly signal?: AbortSignal;
	readonly limits?: ResponseLimits;
	readonly staging?: StagingConfig;
	readonly minSecretBytes?: number;
	readonly degenerateSecretPolicy?: DegenerateSecretPolicy;
	readonly recordReceipt?: (
		receipt: Readonly<ReleaseReceipt>,
	) => void | Promise<void>;
	readonly now?: () => number;
}

export interface ReopenStagingResult {
	readonly cleanedCount: number;
	readonly failedCount: number;
	readonly clean: boolean;
}

export interface ResponseFilter {
	inspect(
		input: StagedResponseInput,
		overrides?: { readonly signal?: AbortSignal },
	): Promise<ResponseFilterResult>;
	dispose(): void;
}

interface NormalizedLimits {
	readonly maxHeaderCount: number;
	readonly maxHeaderBytes: number;
	readonly maxWireBytes: number;
	readonly maxDecodedBytes: number;
	readonly maxDecompressionRatio: number;
	readonly decompressionRatioGraceBytes: number;
	readonly maxEncodingChainLength: number;
}

interface NormalizedStaging {
	readonly mode: "memory" | "file";
	readonly directory?: string;
	readonly filePrefix: string;
}

interface PatternMeta {
	readonly representation: MatchRepresentation;
	readonly priority: number;
}

interface AutomatonNode {
	readonly next: Map<number, number>;
	fail: number;
	match: PatternMeta | null;
}

const REPRESENTATION_PRIORITY: Record<MatchRepresentation, number> = {
	literal: 6,
	base64: 5,
	base64url: 4,
	case_folded: 3,
	url_encoded: 2,
	hex: 1,
};

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isPositiveSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function foldAsciiByte(byte: number): number {
	return byte >= 0x41 && byte <= 0x5a ? byte + 32 : byte;
}

function foldAsciiBytes(bytes: Uint8Array): Uint8Array {
	const out = new Uint8Array(bytes.byteLength);
	for (let i = 0; i < bytes.byteLength; i++) {
		out[i] = foldAsciiByte(bytes[i]);
	}
	return out;
}

function hexNibble(byte: number): number {
	if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
	if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
	if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
	return -1;
}

function isAllZeroBytes(bytes: Uint8Array): boolean {
	for (let i = 0; i < bytes.byteLength; i++) {
		if (bytes[i] !== 0) return false;
	}
	return true;
}

function isRfc3986Unreserved(byte: number): boolean {
	return (
		(byte >= 0x41 && byte <= 0x5a) ||
		(byte >= 0x61 && byte <= 0x7a) ||
		(byte >= 0x30 && byte <= 0x39) ||
		byte === 0x2d ||
		byte === 0x2e ||
		byte === 0x5f ||
		byte === 0x7e
	);
}

function isJsUriComponentUnreserved(byte: number): boolean {
	return (
		isRfc3986Unreserved(byte) ||
		byte === 0x21 ||
		byte === 0x27 ||
		byte === 0x28 ||
		byte === 0x29 ||
		byte === 0x2a
	);
}

function byteToLowerHex(byte: number): string {
	return byte.toString(16).padStart(2, "0");
}

function encodePercentBytes(
	bytes: Uint8Array,
	mode: "rfc3986" | "js" | "form_rfc3986" | "form_js" | "all",
): string {
	let out = "";
	for (let i = 0; i < bytes.byteLength; i++) {
		const b = bytes[i];
		if (mode === "all") {
			out += `%${byteToLowerHex(b)}`;
			continue;
		}
		if ((mode === "form_rfc3986" || mode === "form_js") && b === 0x20) {
			out += "+";
			continue;
		}
		const keep =
			mode === "js" || mode === "form_js"
				? isJsUriComponentUnreserved(b)
				: isRfc3986Unreserved(b);
		if (keep) {
			out += String.fromCharCode(foldAsciiByte(b));
		} else {
			out += `%${byteToLowerHex(b)}`;
		}
	}
	return out;
}

function doubleEncodeLowerPercent(encoded: string): string {
	let out = "";
	for (let i = 0; i < encoded.length; i++) {
		const ch = encoded[i];
		if (ch === "%") out += "%25";
		else if (ch === "+") out += "%2b";
		else out += ch;
	}
	return out;
}

function bytesToLowerHex(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.byteLength; i++) {
		out += byteToLowerHex(bytes[i]);
	}
	return out;
}

/**
 * Generates deterministic Base64 and Base64URL needles for all three possible
 * 3-byte group alignment offsets (0, 1, 2). Boundary characters that depend on
 * unknown prefix or suffix bytes are trimmed strictly by bit boundaries:
 * - offset 0: skip 0 leading chars
 * - offset 1: skip 2 leading chars (bits 0..11 depend on the 1 prefix byte)
 * - offset 2: skip 3 leading chars (bits 0..17 depend on the 2 prefix bytes)
 * - end index: floor((8 * (offset + L)) / 6), excluding any partial trailing
 *   6-bit group or '=' padding.
 */
function generateAlignedBase64Needles(secret: Uint8Array): {
	readonly base64: string[];
	readonly base64url: string[];
} {
	const base64: string[] = [];
	const base64url: string[] = [];
	const len = secret.byteLength;
	for (const offset of [0, 1, 2] as const) {
		const padded = new Uint8Array(offset + len);
		padded.set(secret, offset);
		const encoded = Buffer.from(padded).toString("base64");
		padded.fill(0);
		const start = offset === 0 ? 0 : offset === 1 ? 2 : 3;
		const end = Math.floor((8 * (offset + len)) / 6);
		if (end <= start) continue;
		const slice = encoded.slice(start, end);
		base64.push(slice);
		const urlSlice = slice.replaceAll("+", "-").replaceAll("/", "_");
		if (urlSlice !== slice) {
			base64url.push(urlSlice);
		}
	}
	return { base64, base64url };
}

class ByteAutomaton {
	private nodes: AutomatonNode[] = [{ next: new Map(), fail: 0, match: null }];
	private built = false;

	addPattern(bytes: Uint8Array, representation: MatchRepresentation): void {
		if (bytes.byteLength === 0) return;
		this.built = false;
		let state = 0;
		for (let i = 0; i < bytes.byteLength; i++) {
			const byte = bytes[i];
			let nextState = this.nodes[state].next.get(byte);
			if (nextState === undefined) {
				nextState = this.nodes.length;
				this.nodes.push({ next: new Map(), fail: 0, match: null });
				this.nodes[state].next.set(byte, nextState);
			}
			state = nextState;
		}
		const incoming: PatternMeta = {
			representation,
			priority: REPRESENTATION_PRIORITY[representation],
		};
		const existing = this.nodes[state].match;
		if (!existing || incoming.priority > existing.priority) {
			this.nodes[state].match = incoming;
		}
	}

	build(): void {
		if (this.built) return;
		const queue: number[] = [];
		for (const child of this.nodes[0].next.values()) {
			this.nodes[child].fail = 0;
			queue.push(child);
		}
		let head = 0;
		while (head < queue.length) {
			const current = queue[head++];
			const currentNode = this.nodes[current];
			for (const [byte, nextState] of currentNode.next.entries()) {
				let fallback = currentNode.fail;
				while (fallback !== 0 && !this.nodes[fallback].next.has(byte)) {
					fallback = this.nodes[fallback].fail;
				}
				const failTarget = this.nodes[fallback].next.get(byte) ?? 0;
				const nextNode = this.nodes[nextState];
				nextNode.fail = failTarget;
				const failMatch = this.nodes[failTarget].match;
				if (
					failMatch &&
					(!nextNode.match || failMatch.priority > nextNode.match.priority)
				) {
					nextNode.match = failMatch;
				}
				queue.push(nextState);
			}
		}
		this.built = true;
	}

	step(state: number, byte: number): number {
		let s = state;
		while (s !== 0 && !this.nodes[s].next.has(byte)) {
			s = this.nodes[s].fail;
		}
		return this.nodes[s].next.get(byte) ?? 0;
	}

	matchAt(state: number): MatchRepresentation | null {
		return this.nodes[state]?.match?.representation ?? null;
	}

	dispose(): void {
		for (const node of this.nodes) {
			node.next.clear();
			node.match = null;
			node.fail = 0;
		}
		this.nodes = [{ next: new Map(), fail: 0, match: null }];
		this.built = true;
	}
}

class StreamingPercentDecoder {
	private pending: 0 | 1 | 2 = 0;
	private h1Byte = 0;
	private h1Val = 0;

	constructor(private readonly plusAsSpace: boolean) {}

	reset(): void {
		this.pending = 0;
		this.h1Byte = 0;
		this.h1Val = 0;
	}

	feedByte(byte: number, emit: (decoded: number) => boolean): boolean {
		const current = byte;
		for (;;) {
			if (this.pending === 0) {
				if (current === 0x25) {
					this.pending = 1;
					return false;
				}
				if (this.plusAsSpace && current === 0x2b) {
					return emit(0x20);
				}
				return emit(current);
			}
			if (this.pending === 1) {
				const nibble = hexNibble(current);
				if (nibble >= 0) {
					this.h1Byte = current;
					this.h1Val = nibble;
					this.pending = 2;
					return false;
				}
				this.pending = 0;
				if (emit(0x25)) return true;
				continue;
			}
			const nibble = hexNibble(current);
			if (nibble >= 0) {
				const decoded = (this.h1Val << 4) | nibble;
				this.pending = 0;
				return emit(decoded);
			}
			const savedH1 = this.h1Byte;
			this.pending = 0;
			if (emit(0x25)) return true;
			if (emit(savedH1)) return true;
		}
	}

	flush(emit: (decoded: number) => boolean): boolean {
		if (this.pending === 1) {
			this.pending = 0;
			return emit(0x25);
		}
		if (this.pending === 2) {
			const savedH1 = this.h1Byte;
			this.pending = 0;
			if (emit(0x25)) return true;
			return emit(savedH1);
		}
		return false;
	}
}

interface ExtractedSecret {
	readonly bytes: Uint8Array;
	readonly isBinaryKey: boolean;
	readonly unicodeLowerBytes?: Uint8Array;
}

class CompiledMatcher {
	private readonly raw = new ByteAutomaton();
	private readonly folded = new ByteAutomaton();
	private unicodeFolded: ByteAutomaton | null = null;
	readonly secretCount: number;
	private disposed = false;

	constructor(secrets: ReadonlyArray<ExtractedSecret>) {
		this.secretCount = secrets.length;
		const seenFolded = new Set<string>();

		for (const { bytes, isBinaryKey, unicodeLowerBytes } of secrets) {
			this.raw.addPattern(bytes, "literal");
			this.folded.addPattern(foldAsciiBytes(bytes), "case_folded");

			if (unicodeLowerBytes && unicodeLowerBytes.byteLength > 0) {
				if (!this.unicodeFolded) {
					this.unicodeFolded = new ByteAutomaton();
				}
				this.unicodeFolded.addPattern(unicodeLowerBytes, "case_folded");
			}

			const { base64, base64url } = generateAlignedBase64Needles(bytes);
			for (const b64 of base64) {
				const b64Bytes = TEXT_ENCODER.encode(b64);
				this.raw.addPattern(b64Bytes, "base64");
				const lowerB64 = b64.toLowerCase();
				if (!seenFolded.has(`b64:${lowerB64}`)) {
					seenFolded.add(`b64:${lowerB64}`);
					this.folded.addPattern(TEXT_ENCODER.encode(lowerB64), "base64");
				}
			}
			for (const b64u of base64url) {
				const b64uBytes = TEXT_ENCODER.encode(b64u);
				this.raw.addPattern(b64uBytes, "base64url");
				const lowerB64u = b64u.toLowerCase();
				if (!seenFolded.has(`b64u:${lowerB64u}`)) {
					seenFolded.add(`b64u:${lowerB64u}`);
					this.folded.addPattern(TEXT_ENCODER.encode(lowerB64u), "base64url");
				}
			}

			const urlForms = new Set<string>([
				encodePercentBytes(bytes, "rfc3986"),
				encodePercentBytes(bytes, "js"),
				encodePercentBytes(bytes, "form_rfc3986"),
				encodePercentBytes(bytes, "form_js"),
				encodePercentBytes(bytes, "all"),
			]);
			const doubleForms: string[] = [];
			for (const form of urlForms) {
				if (form.includes("%") || form.includes("+")) {
					doubleForms.push(doubleEncodeLowerPercent(form));
				}
			}
			for (const form of doubleForms) urlForms.add(form);

			for (const form of urlForms) {
				if (!seenFolded.has(`url:${form}`)) {
					seenFolded.add(`url:${form}`);
					this.folded.addPattern(TEXT_ENCODER.encode(form), "url_encoded");
				}
			}

			if (isBinaryKey) {
				const hex = bytesToLowerHex(bytes);
				if (!seenFolded.has(`hex:${hex}`)) {
					seenFolded.add(`hex:${hex}`);
					this.folded.addPattern(TEXT_ENCODER.encode(hex), "hex");
				}
			}
		}

		this.raw.build();
		this.folded.build();
		this.unicodeFolded?.build();
	}

	createStreamScanner(): StreamScanner {
		if (this.disposed) {
			throw new Error("Matcher disposed");
		}
		return new StreamScanner(this.raw, this.folded, this.unicodeFolded);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.raw.dispose();
		this.folded.dispose();
		this.unicodeFolded?.dispose();
		this.unicodeFolded = null;
	}
}

class StreamScanner {
	private rawState = 0;
	private foldedState = 0;
	private unicodeRawState = 0;
	private pct1RawState = 0;
	private pct1FoldedState = 0;
	private pct1UnicodeState = 0;
	private pct2RawState = 0;
	private pct2FoldedState = 0;
	private pct2UnicodeState = 0;
	private form1RawState = 0;
	private form1FoldedState = 0;
	private form1UnicodeState = 0;
	private form2RawState = 0;
	private form2FoldedState = 0;
	private form2UnicodeState = 0;

	private readonly pct1 = new StreamingPercentDecoder(false);
	private readonly pct2 = new StreamingPercentDecoder(false);
	private readonly form1 = new StreamingPercentDecoder(true);
	private readonly form2 = new StreamingPercentDecoder(true);

	private utf8Raw: TextDecoder | null = null;
	private utf8Pct1: TextDecoder | null = null;
	private utf8Pct2: TextDecoder | null = null;
	private utf8Form1: TextDecoder | null = null;
	private utf8Form2: TextDecoder | null = null;

	constructor(
		private readonly raw: ByteAutomaton,
		private readonly folded: ByteAutomaton,
		private readonly unicodeFolded: ByteAutomaton | null,
	) {
		this.initUnicodeDecoders();
	}

	private initUnicodeDecoders(): void {
		if (!this.unicodeFolded) return;
		this.utf8Raw = new TextDecoder("utf-8", { fatal: false });
		this.utf8Pct1 = new TextDecoder("utf-8", { fatal: false });
		this.utf8Pct2 = new TextDecoder("utf-8", { fatal: false });
		this.utf8Form1 = new TextDecoder("utf-8", { fatal: false });
		this.utf8Form2 = new TextDecoder("utf-8", { fatal: false });
	}

	private stepUnicode(
		decoder: TextDecoder | null,
		stateKey:
			| "unicodeRawState"
			| "pct1UnicodeState"
			| "pct2UnicodeState"
			| "form1UnicodeState"
			| "form2UnicodeState",
		bytes: Uint8Array | null,
		stream: boolean,
	): boolean {
		if (!this.unicodeFolded || !decoder) return false;
		const decoded =
			bytes !== null ? decoder.decode(bytes, { stream }) : decoder.decode();
		if (decoded.length === 0) return false;
		const lowerBytes = TEXT_ENCODER.encode(foldUnicodeText(decoded));
		let state = this[stateKey];
		for (let i = 0; i < lowerBytes.byteLength; i++) {
			state = this.unicodeFolded.step(state, lowerBytes[i]);
			if (this.unicodeFolded.matchAt(state)) {
				this[stateKey] = state;
				return true;
			}
		}
		this[stateKey] = state;
		return false;
	}

	reset(): void {
		this.rawState = 0;
		this.foldedState = 0;
		this.unicodeRawState = 0;
		this.pct1RawState = 0;
		this.pct1FoldedState = 0;
		this.pct1UnicodeState = 0;
		this.pct2RawState = 0;
		this.pct2FoldedState = 0;
		this.pct2UnicodeState = 0;
		this.form1RawState = 0;
		this.form1FoldedState = 0;
		this.form1UnicodeState = 0;
		this.form2RawState = 0;
		this.form2FoldedState = 0;
		this.form2UnicodeState = 0;
		this.pct1.reset();
		this.pct2.reset();
		this.form1.reset();
		this.form2.reset();
		this.initUnicodeDecoders();
	}

	feed(chunk: Uint8Array): MatchRepresentation | null {
		// Priority 1: exact raw matches (literal, base64, base64url).
		for (let i = 0; i < chunk.byteLength; i++) {
			this.rawState = this.raw.step(this.rawState, chunk[i]);
			const match = this.raw.matchAt(this.rawState);
			if (match) return match;
		}
		// Priority 2: ASCII case-folded & explicit URL-encoded / hex matches.
		for (let i = 0; i < chunk.byteLength; i++) {
			this.foldedState = this.folded.step(
				this.foldedState,
				foldAsciiByte(chunk[i]),
			);
			const match = this.folded.matchAt(this.foldedState);
			if (match) return match;
		}
		// Priority 2b: streaming UTF-8 Unicode case-folding for non-ASCII text secrets.
		if (this.stepUnicode(this.utf8Raw, "unicodeRawState", chunk, true)) {
			return "case_folded";
		}
		// Priority 3: streaming strict percent-decoded (single & double pass) for
		// partial, mixed-case, or binary percent-encoded echoes across chunks.
		const pct1Bytes = this.unicodeFolded ? ([] as number[]) : null;
		const pct2Bytes = this.unicodeFolded ? ([] as number[]) : null;
		for (let i = 0; i < chunk.byteLength; i++) {
			const hit = this.pct1.feedByte(chunk[i], (b1) => {
				if (pct1Bytes) pct1Bytes.push(b1);
				this.pct1RawState = this.raw.step(this.pct1RawState, b1);
				if (this.raw.matchAt(this.pct1RawState)) return true;
				this.pct1FoldedState = this.folded.step(
					this.pct1FoldedState,
					foldAsciiByte(b1),
				);
				if (this.folded.matchAt(this.pct1FoldedState)) return true;
				return this.pct2.feedByte(b1, (b2) => {
					if (pct2Bytes) pct2Bytes.push(b2);
					this.pct2RawState = this.raw.step(this.pct2RawState, b2);
					if (this.raw.matchAt(this.pct2RawState)) return true;
					this.pct2FoldedState = this.folded.step(
						this.pct2FoldedState,
						foldAsciiByte(b2),
					);
					return this.folded.matchAt(this.pct2FoldedState) !== null;
				});
			});
			if (hit) return "url_encoded";
		}
		if (
			pct1Bytes &&
			pct1Bytes.length > 0 &&
			this.stepUnicode(
				this.utf8Pct1,
				"pct1UnicodeState",
				new Uint8Array(pct1Bytes),
				true,
			)
		) {
			return "url_encoded";
		}
		if (
			pct2Bytes &&
			pct2Bytes.length > 0 &&
			this.stepUnicode(
				this.utf8Pct2,
				"pct2UnicodeState",
				new Uint8Array(pct2Bytes),
				true,
			)
		) {
			return "url_encoded";
		}
		// Priority 4: streaming form-urlencoded ('+' -> space, '%XX' -> byte).
		const form1Bytes = this.unicodeFolded ? ([] as number[]) : null;
		const form2Bytes = this.unicodeFolded ? ([] as number[]) : null;
		for (let i = 0; i < chunk.byteLength; i++) {
			const hit = this.form1.feedByte(chunk[i], (b1) => {
				if (form1Bytes) form1Bytes.push(b1);
				this.form1RawState = this.raw.step(this.form1RawState, b1);
				if (this.raw.matchAt(this.form1RawState)) return true;
				this.form1FoldedState = this.folded.step(
					this.form1FoldedState,
					foldAsciiByte(b1),
				);
				if (this.folded.matchAt(this.form1FoldedState)) return true;
				return this.form2.feedByte(b1, (b2) => {
					if (form2Bytes) form2Bytes.push(b2);
					this.form2RawState = this.raw.step(this.form2RawState, b2);
					if (this.raw.matchAt(this.form2RawState)) return true;
					this.form2FoldedState = this.folded.step(
						this.form2FoldedState,
						foldAsciiByte(b2),
					);
					return this.folded.matchAt(this.form2FoldedState) !== null;
				});
			});
			if (hit) return "url_encoded";
		}
		if (
			form1Bytes &&
			form1Bytes.length > 0 &&
			this.stepUnicode(
				this.utf8Form1,
				"form1UnicodeState",
				new Uint8Array(form1Bytes),
				true,
			)
		) {
			return "url_encoded";
		}
		if (
			form2Bytes &&
			form2Bytes.length > 0 &&
			this.stepUnicode(
				this.utf8Form2,
				"form2UnicodeState",
				new Uint8Array(form2Bytes),
				true,
			)
		) {
			return "url_encoded";
		}
		return null;
	}

	flush(): MatchRepresentation | null {
		if (this.stepUnicode(this.utf8Raw, "unicodeRawState", null, false)) {
			return "case_folded";
		}

		const pct1Bytes = this.unicodeFolded ? ([] as number[]) : null;
		const pct2Bytes = this.unicodeFolded ? ([] as number[]) : null;
		const hitPct1 = this.pct1.flush((b1) => {
			if (pct1Bytes) pct1Bytes.push(b1);
			this.pct1RawState = this.raw.step(this.pct1RawState, b1);
			if (this.raw.matchAt(this.pct1RawState)) return true;
			this.pct1FoldedState = this.folded.step(
				this.pct1FoldedState,
				foldAsciiByte(b1),
			);
			if (this.folded.matchAt(this.pct1FoldedState)) return true;
			return this.pct2.feedByte(b1, (b2) => {
				if (pct2Bytes) pct2Bytes.push(b2);
				this.pct2RawState = this.raw.step(this.pct2RawState, b2);
				if (this.raw.matchAt(this.pct2RawState)) return true;
				this.pct2FoldedState = this.folded.step(
					this.pct2FoldedState,
					foldAsciiByte(b2),
				);
				return this.folded.matchAt(this.pct2FoldedState) !== null;
			});
		});
		if (hitPct1) return "url_encoded";

		const hitPct2 = this.pct2.flush((b2) => {
			if (pct2Bytes) pct2Bytes.push(b2);
			this.pct2RawState = this.raw.step(this.pct2RawState, b2);
			if (this.raw.matchAt(this.pct2RawState)) return true;
			this.pct2FoldedState = this.folded.step(
				this.pct2FoldedState,
				foldAsciiByte(b2),
			);
			return this.folded.matchAt(this.pct2FoldedState) !== null;
		});
		if (hitPct2) return "url_encoded";

		if (
			pct1Bytes &&
			pct1Bytes.length > 0 &&
			this.stepUnicode(
				this.utf8Pct1,
				"pct1UnicodeState",
				new Uint8Array(pct1Bytes),
				true,
			)
		) {
			return "url_encoded";
		}
		if (this.stepUnicode(this.utf8Pct1, "pct1UnicodeState", null, false)) {
			return "url_encoded";
		}
		if (
			pct2Bytes &&
			pct2Bytes.length > 0 &&
			this.stepUnicode(
				this.utf8Pct2,
				"pct2UnicodeState",
				new Uint8Array(pct2Bytes),
				true,
			)
		) {
			return "url_encoded";
		}
		if (this.stepUnicode(this.utf8Pct2, "pct2UnicodeState", null, false)) {
			return "url_encoded";
		}

		const form1Bytes = this.unicodeFolded ? ([] as number[]) : null;
		const form2Bytes = this.unicodeFolded ? ([] as number[]) : null;
		const hitForm1 = this.form1.flush((b1) => {
			if (form1Bytes) form1Bytes.push(b1);
			this.form1RawState = this.raw.step(this.form1RawState, b1);
			if (this.raw.matchAt(this.form1RawState)) return true;
			this.form1FoldedState = this.folded.step(
				this.form1FoldedState,
				foldAsciiByte(b1),
			);
			if (this.folded.matchAt(this.form1FoldedState)) return true;
			return this.form2.feedByte(b1, (b2) => {
				if (form2Bytes) form2Bytes.push(b2);
				this.form2RawState = this.raw.step(this.form2RawState, b2);
				if (this.raw.matchAt(this.form2RawState)) return true;
				this.form2FoldedState = this.folded.step(
					this.form2FoldedState,
					foldAsciiByte(b2),
				);
				return this.folded.matchAt(this.form2FoldedState) !== null;
			});
		});
		if (hitForm1) return "url_encoded";

		const hitForm2 = this.form2.flush((b2) => {
			if (form2Bytes) form2Bytes.push(b2);
			this.form2RawState = this.raw.step(this.form2RawState, b2);
			if (this.raw.matchAt(this.form2RawState)) return true;
			this.form2FoldedState = this.folded.step(
				this.form2FoldedState,
				foldAsciiByte(b2),
			);
			return this.folded.matchAt(this.form2FoldedState) !== null;
		});
		if (hitForm2) return "url_encoded";

		if (
			form1Bytes &&
			form1Bytes.length > 0 &&
			this.stepUnicode(
				this.utf8Form1,
				"form1UnicodeState",
				new Uint8Array(form1Bytes),
				true,
			)
		) {
			return "url_encoded";
		}
		if (this.stepUnicode(this.utf8Form1, "form1UnicodeState", null, false)) {
			return "url_encoded";
		}
		if (
			form2Bytes &&
			form2Bytes.length > 0 &&
			this.stepUnicode(
				this.utf8Form2,
				"form2UnicodeState",
				new Uint8Array(form2Bytes),
				true,
			)
		) {
			return "url_encoded";
		}
		if (this.stepUnicode(this.utf8Form2, "form2UnicodeState", null, false)) {
			return "url_encoded";
		}

		return null;
	}
}

interface PrivateStaging {
	append(chunk: Uint8Array): Promise<void>;
	finalizeAndVerify(
		expectedSha256Hex: string,
		expectedBytes: number,
	): Promise<Uint8Array | null>;
	discard(): Promise<void>;
}

function constantTimeHexDigestEqual(
	computed: Buffer,
	expectedHex: string,
): boolean {
	const expected = Buffer.from(expectedHex, "hex");
	return (
		computed.byteLength === expected.byteLength &&
		timingSafeEqual(computed, expected)
	);
}

class MemoryPrivateStaging implements PrivateStaging {
	private chunks: Uint8Array[] = [];
	private totalBytes = 0;

	async append(chunk: Uint8Array): Promise<void> {
		if (chunk.byteLength === 0) return;
		const copy = new Uint8Array(chunk.byteLength);
		copy.set(chunk);
		this.chunks.push(copy);
		this.totalBytes += copy.byteLength;
	}

	async finalizeAndVerify(
		expectedSha256Hex: string,
		expectedBytes: number,
	): Promise<Uint8Array | null> {
		if (this.totalBytes !== expectedBytes) {
			await this.discard();
			return null;
		}
		const out = new Uint8Array(expectedBytes);
		let offset = 0;
		for (const chunk of this.chunks) {
			out.set(chunk, offset);
			offset += chunk.byteLength;
			chunk.fill(0);
		}
		this.chunks = [];
		this.totalBytes = 0;
		const digest = createHash("sha256").update(out).digest();
		if (!constantTimeHexDigestEqual(digest, expectedSha256Hex)) {
			out.fill(0);
			return null;
		}
		return out;
	}

	async discard(): Promise<void> {
		for (const chunk of this.chunks) {
			chunk.fill(0);
		}
		this.chunks = [];
		this.totalBytes = 0;
	}
}

async function wipeAndCloseHandle(
	handle: FileHandle,
	bytesToWipe: number,
): Promise<void> {
	try {
		if (bytesToWipe > 0) {
			const zeros = new Uint8Array(Math.min(WIPE_CHUNK_BYTES, bytesToWipe));
			let pos = 0;
			while (pos < bytesToWipe) {
				const len = Math.min(zeros.byteLength, bytesToWipe - pos);
				const written = await handle.write(zeros, 0, len, pos);
				if (written.bytesWritten <= 0) break;
				pos += written.bytesWritten;
			}
		}
		await handle.truncate(0);
	} finally {
		await handle.close().catch(() => {});
	}
}

async function ensurePrivateStagingDirectory(directory: string): Promise<void> {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const dirFlags =
		fsConstants.O_RDONLY |
		(fsConstants.O_DIRECTORY ?? 0) |
		(fsConstants.O_NOFOLLOW ?? 0);
	const dirHandle = await open(directory, dirFlags);
	try {
		let info = await dirHandle.stat();
		if (!info.isDirectory()) {
			throw new Error("Invalid staging directory");
		}
		if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
			throw new Error("Untrusted staging directory owner");
		}
		if ((info.mode & 0o077) !== 0) {
			await dirHandle.chmod(0o700);
			info = await dirHandle.stat();
			if ((info.mode & 0o077) !== 0) {
				throw new Error("Insecure staging directory permissions");
			}
		}
	} finally {
		await dirHandle.close().catch(() => {});
	}
}

class FilePrivateStaging implements PrivateStaging {
	private handle: FileHandle | null = null;
	private filePath: string | null = null;
	private writtenBytes = 0;
	private cleaned = false;

	private constructor() {}

	static async open(
		directory: string,
		filePrefix: string,
	): Promise<FilePrivateStaging> {
		await ensurePrivateStagingDirectory(directory);
		const staging = new FilePrivateStaging();
		const fileName = `${filePrefix}${crypto.randomUUID()}${STAGING_SUFFIX}`;
		const filePath = join(directory, fileName);
		const flags =
			fsConstants.O_CREAT |
			fsConstants.O_EXCL |
			fsConstants.O_RDWR |
			(fsConstants.O_NOFOLLOW ?? 0);
		staging.handle = await open(filePath, flags, 0o600);
		staging.filePath = filePath;
		try {
			const fileInfo = await staging.handle.stat();
			if (
				!fileInfo.isFile() ||
				(fileInfo.mode & 0o077) !== 0 ||
				(typeof process.getuid === "function" &&
					fileInfo.uid !== process.getuid())
			) {
				throw new Error("Insecure staging file");
			}
		} catch (err) {
			await staging.discard();
			throw err;
		}
		return staging;
	}

	async append(chunk: Uint8Array): Promise<void> {
		if (!this.handle || this.cleaned) {
			throw new Error("Staging closed");
		}
		if (chunk.byteLength === 0) return;
		let offset = 0;
		while (offset < chunk.byteLength) {
			const res = await this.handle.write(
				chunk,
				offset,
				chunk.byteLength - offset,
				this.writtenBytes,
			);
			if (res.bytesWritten <= 0) {
				throw new Error("Short staging write");
			}
			offset += res.bytesWritten;
			this.writtenBytes += res.bytesWritten;
		}
	}

	async finalizeAndVerify(
		expectedSha256Hex: string,
		expectedBytes: number,
	): Promise<Uint8Array | null> {
		const handle = this.handle;
		if (!handle || this.cleaned) {
			await this.discard();
			return null;
		}
		try {
			const info = await handle.stat();
			if (!info.isFile() || info.size !== expectedBytes) {
				await this.discard();
				return null;
			}
			const out = new Uint8Array(expectedBytes);
			let offset = 0;
			while (offset < expectedBytes) {
				const res = await handle.read(
					out,
					offset,
					expectedBytes - offset,
					offset,
				);
				if (res.bytesRead <= 0) {
					out.fill(0);
					await this.discard();
					return null;
				}
				offset += res.bytesRead;
			}
			const digest = createHash("sha256").update(out).digest();
			await this.discard();
			if (!constantTimeHexDigestEqual(digest, expectedSha256Hex)) {
				out.fill(0);
				return null;
			}
			return out;
		} catch {
			await this.discard();
			return null;
		}
	}

	async discard(): Promise<void> {
		if (this.cleaned) return;
		this.cleaned = true;
		const handle = this.handle;
		const filePath = this.filePath;
		const bytesToWipe = this.writtenBytes;
		this.handle = null;
		this.filePath = null;
		this.writtenBytes = 0;
		if (handle) {
			let wipeSize = bytesToWipe;
			try {
				const info = await handle.stat();
				if (info.size > wipeSize) wipeSize = info.size;
			} catch {
				// Best effort stat; proceed with tracked byte count.
			}
			await wipeAndCloseHandle(handle, wipeSize).catch(() => {});
		}
		if (filePath) {
			await unlink(filePath).catch(() => {});
		}
	}
}

/**
 * Overwrites and removes any orphaned private staging files left behind after
 * a crash or restart. Refuses to follow symlinks and returns only counts.
 */
export async function reopenStagingDirectory(
	directory: string,
	options?: { readonly filePrefix?: string },
): Promise<ReopenStagingResult> {
	const filePrefix = options?.filePrefix ?? DEFAULT_STAGING_FILE_PREFIX;
	if (
		!isNonEmptyString(directory) ||
		!isAbsolute(directory) ||
		!SAFE_PREFIX_PATTERN.test(filePrefix)
	) {
		return Object.freeze({ cleanedCount: 0, failedCount: 1, clean: false });
	}
	try {
		await ensurePrivateStagingDirectory(directory);
	} catch {
		return Object.freeze({ cleanedCount: 0, failedCount: 1, clean: false });
	}

	let entries: string[];
	try {
		entries = await readdir(directory);
	} catch {
		return Object.freeze({ cleanedCount: 0, failedCount: 1, clean: false });
	}

	let cleanedCount = 0;
	let failedCount = 0;
	for (const entry of entries) {
		if (!entry.startsWith(filePrefix) || !entry.endsWith(STAGING_SUFFIX)) {
			continue;
		}
		const fullPath = join(directory, entry);
		try {
			const entryInfo = await lstat(fullPath);
			if (entryInfo.isSymbolicLink()) {
				await unlink(fullPath);
				cleanedCount += 1;
				continue;
			}
			if (!entryInfo.isFile()) {
				failedCount += 1;
				continue;
			}
			const flags = fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW ?? 0);
			const handle = await open(fullPath, flags);
			let fdInfo: Awaited<ReturnType<FileHandle["stat"]>>;
			try {
				fdInfo = await handle.stat();
			} catch (err) {
				await handle.close().catch(() => {});
				throw err;
			}
			if (!fdInfo.isFile()) {
				await handle.close().catch(() => {});
				failedCount += 1;
				continue;
			}
			await wipeAndCloseHandle(handle, fdInfo.size);
			await unlink(fullPath);
			cleanedCount += 1;
		} catch {
			failedCount += 1;
		}
	}

	return Object.freeze({
		cleanedCount,
		failedCount,
		clean: failedCount === 0,
	});
}

function validateScope(scope: unknown): ReleaseScope | null {
	if (!scope || typeof scope !== "object") return null;
	const s = scope as Partial<ReleaseScope>;
	if (
		!isNonEmptyString(s.personId) ||
		!isNonEmptyString(s.workspaceId) ||
		!isNonEmptyString(s.sourceId) ||
		!isNonEmptyString(s.executionId) ||
		!isNonEmptyString(s.grantRevision)
	) {
		return null;
	}
	if (s.operationId !== undefined && !isNonEmptyString(s.operationId)) {
		return null;
	}
	if (s.destination !== undefined && !isNonEmptyString(s.destination)) {
		return null;
	}
	if (s.agentId !== undefined && !isNonEmptyString(s.agentId)) {
		return null;
	}
	if (s.agentRevision !== undefined && !isNonEmptyString(s.agentRevision)) {
		return null;
	}
	const normalized: ReleaseScope = {
		personId: s.personId,
		workspaceId: s.workspaceId,
		sourceId: s.sourceId,
		executionId: s.executionId,
		grantRevision: s.grantRevision,
		...(s.operationId !== undefined ? { operationId: s.operationId } : {}),
		...(s.destination !== undefined ? { destination: s.destination } : {}),
		...(s.agentId !== undefined ? { agentId: s.agentId } : {}),
		...(s.agentRevision !== undefined
			? { agentRevision: s.agentRevision }
			: {}),
	};
	return Object.freeze(normalized);
}

function sanitizeProviderEffect(
	meta: ProviderEffectMeta | undefined,
): Readonly<ProviderEffectMeta> | undefined {
	if (!meta || typeof meta !== "object") return undefined;
	const out: {
		operationId?: string;
		providerOutcome?: string;
		externalReceiptId?: string | null;
		actualCost?: number | null;
	} = {};
	if (typeof meta.operationId === "string" && meta.operationId.trim()) {
		out.operationId = meta.operationId;
	}
	if (typeof meta.providerOutcome === "string" && meta.providerOutcome.trim()) {
		out.providerOutcome = meta.providerOutcome;
	}
	if (meta.externalReceiptId === null) {
		out.externalReceiptId = null;
	} else if (
		typeof meta.externalReceiptId === "string" &&
		meta.externalReceiptId.trim()
	) {
		out.externalReceiptId = meta.externalReceiptId;
	}
	if (meta.actualCost === null) {
		out.actualCost = null;
	} else if (
		typeof meta.actualCost === "number" &&
		Number.isFinite(meta.actualCost)
	) {
		out.actualCost = meta.actualCost;
	}
	return Object.keys(out).length > 0 ? Object.freeze(out) : undefined;
}

function normalizeLimits(limits?: ResponseLimits): NormalizedLimits | null {
	const maxHeaderCount = limits?.maxHeaderCount ?? DEFAULT_MAX_HEADER_COUNT;
	const maxHeaderBytes = limits?.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
	const maxWireBytes = limits?.maxWireBytes ?? DEFAULT_MAX_WIRE_BYTES;
	const maxDecodedBytes = limits?.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES;
	const maxDecompressionRatio =
		limits?.maxDecompressionRatio ?? DEFAULT_MAX_DECOMPRESSION_RATIO;
	const decompressionRatioGraceBytes =
		limits?.decompressionRatioGraceBytes ??
		DEFAULT_DECOMPRESSION_RATIO_GRACE_BYTES;
	const maxEncodingChainLength =
		limits?.maxEncodingChainLength ?? DEFAULT_MAX_ENCODING_CHAIN_LENGTH;

	if (
		!isPositiveSafeInt(maxHeaderCount) ||
		!isPositiveSafeInt(maxHeaderBytes) ||
		!isPositiveSafeInt(maxWireBytes) ||
		!isPositiveSafeInt(maxDecodedBytes) ||
		typeof maxDecompressionRatio !== "number" ||
		!Number.isFinite(maxDecompressionRatio) ||
		maxDecompressionRatio < 1 ||
		!isNonNegativeSafeInt(decompressionRatioGraceBytes) ||
		!isPositiveSafeInt(maxEncodingChainLength)
	) {
		return null;
	}
	return Object.freeze({
		maxHeaderCount,
		maxHeaderBytes,
		maxWireBytes,
		maxDecodedBytes,
		maxDecompressionRatio,
		decompressionRatioGraceBytes,
		maxEncodingChainLength,
	});
}

function normalizeStaging(staging?: StagingConfig): NormalizedStaging | null {
	if (!staging || staging.mode === "memory") {
		return Object.freeze({
			mode: "memory" as const,
			filePrefix: DEFAULT_STAGING_FILE_PREFIX,
		});
	}
	if (staging.mode !== "file") return null;
	const filePrefix = staging.filePrefix ?? DEFAULT_STAGING_FILE_PREFIX;
	if (
		!isNonEmptyString(staging.directory) ||
		!isAbsolute(staging.directory) ||
		!SAFE_PREFIX_PATTERN.test(filePrefix)
	) {
		return null;
	}
	return Object.freeze({
		mode: "file" as const,
		directory: staging.directory,
		filePrefix,
	});
}

function foldUnicodeText(text: string): string {
	// Context-free case folding: collapse final Greek sigma (U+03C2) to medial
	// sigma (U+03C3) so matches are invariant to surrounding characters and
	// streaming chunk boundaries.
	return text.toLowerCase().replaceAll("\u03c2", "\u03c3");
}

function extractSecrets(
	credentials: CredentialMaterial | readonly CredentialMaterial[],
	priorCredentials: readonly CredentialMaterial[] | undefined,
	minSecretBytes: number,
	degeneratePolicy: DegenerateSecretPolicy,
):
	| {
			readonly ok: true;
			readonly secrets: ReadonlyArray<ExtractedSecret>;
	  }
	| { readonly ok: false } {
	if (
		!isPositiveSafeInt(minSecretBytes) ||
		minSecretBytes < ABSOLUTE_MIN_SECRET_BYTES
	) {
		return { ok: false };
	}
	if (degeneratePolicy !== "ignore" && degeneratePolicy !== "fail_closed") {
		return { ok: false };
	}

	const sets: CredentialMaterial[] = [];
	if (Array.isArray(credentials)) {
		sets.push(...credentials);
	} else if (credentials && typeof credentials === "object") {
		sets.push(credentials as CredentialMaterial);
	} else {
		return { ok: false };
	}
	if (priorCredentials !== undefined) {
		if (!Array.isArray(priorCredentials)) return { ok: false };
		sets.push(...priorCredentials);
	}

	const valid: ExtractedSecret[] = [];
	const clearValid = () => {
		for (const entry of valid) {
			entry.bytes.fill(0);
			entry.unicodeLowerBytes?.fill(0);
		}
	};

	function acceptCandidate(raw: unknown, isBinaryKey: boolean): boolean {
		let copy: Uint8Array;
		let unicodeLowerBytes: Uint8Array | undefined;
		if (typeof raw === "string") {
			copy = TEXT_ENCODER.encode(raw);
			if (copy.some((b) => b >= 0x80)) {
				unicodeLowerBytes = TEXT_ENCODER.encode(foldUnicodeText(raw));
			}
		} else if (raw instanceof Uint8Array) {
			// Take a private copy to isolate from SharedArrayBuffer or caller mutation.
			copy = new Uint8Array(raw.byteLength);
			copy.set(raw);
		} else {
			return false;
		}
		if (copy.byteLength < minSecretBytes || isAllZeroBytes(copy)) {
			copy.fill(0);
			unicodeLowerBytes?.fill(0);
			return degeneratePolicy === "ignore";
		}
		valid.push(
			unicodeLowerBytes
				? { bytes: copy, isBinaryKey, unicodeLowerBytes }
				: { bytes: copy, isBinaryKey },
		);
		return true;
	}

	for (const set of sets) {
		if (!set || typeof set !== "object") {
			clearValid();
			return { ok: false };
		}
		if (set.token !== undefined) {
			if (!acceptCandidate(set.token, false)) {
				clearValid();
				return { ok: false };
			}
		}
		if (set.webhookKey !== undefined) {
			const isBin = set.webhookKey instanceof Uint8Array;
			if (!acceptCandidate(set.webhookKey, isBin)) {
				clearValid();
				return { ok: false };
			}
		}
		if (set.extraSecrets !== undefined) {
			if (!Array.isArray(set.extraSecrets)) {
				clearValid();
				return { ok: false };
			}
			for (const extra of set.extraSecrets) {
				if (!acceptCandidate(extra, extra instanceof Uint8Array)) {
					clearValid();
					return { ok: false };
				}
			}
		}
	}

	// Never allow an empty canary set to pass inspection unchecked.
	if (valid.length === 0) {
		return { ok: false };
	}

	return { ok: true, secrets: valid };
}

function normalizeHeaders(
	input: ResponseHeadersInput,
	limits: NormalizedLimits,
):
	| {
			readonly ok: true;
			readonly headers: ReadonlyArray<readonly [string, string]>;
			readonly headerCount: number;
			readonly headerBytes: number;
			readonly headersSha256: string;
	  }
	| {
			readonly ok: false;
			readonly reason: "size_limit_exceeded" | "incomplete_inspection";
			readonly headerCount: number;
			readonly headerBytes: number;
	  } {
	const rawPairs: Array<[string, string]> = [];
	try {
		if (input instanceof Headers) {
			const setCookies =
				typeof input.getSetCookie === "function" ? input.getSetCookie() : [];
			let sawSetCookie = false;
			for (const [name, value] of input.entries()) {
				if (name.toLowerCase() === "set-cookie" && setCookies.length > 0) {
					if (!sawSetCookie) {
						sawSetCookie = true;
						for (const cookie of setCookies) {
							rawPairs.push(["set-cookie", cookie]);
						}
					}
					continue;
				}
				rawPairs.push([name, value]);
			}
		} else if (Array.isArray(input)) {
			for (const entry of input) {
				if (
					!Array.isArray(entry) ||
					entry.length !== 2 ||
					typeof entry[0] !== "string" ||
					typeof entry[1] !== "string"
				) {
					return {
						ok: false,
						reason: "incomplete_inspection",
						headerCount: rawPairs.length,
						headerBytes: 0,
					};
				}
				rawPairs.push([entry[0], entry[1]]);
			}
		} else if (input && typeof input === "object") {
			for (const [name, value] of Object.entries(input)) {
				if (value === undefined) continue;
				if (typeof value === "string") {
					rawPairs.push([name, value]);
				} else if (Array.isArray(value)) {
					for (const item of value) {
						if (typeof item !== "string") {
							return {
								ok: false,
								reason: "incomplete_inspection",
								headerCount: rawPairs.length,
								headerBytes: 0,
							};
						}
						rawPairs.push([name, item]);
					}
				} else {
					return {
						ok: false,
						reason: "incomplete_inspection",
						headerCount: rawPairs.length,
						headerBytes: 0,
					};
				}
			}
		} else {
			return {
				ok: false,
				reason: "incomplete_inspection",
				headerCount: 0,
				headerBytes: 0,
			};
		}
	} catch {
		return {
			ok: false,
			reason: "incomplete_inspection",
			headerCount: 0,
			headerBytes: 0,
		};
	}

	let headerBytes = 0;
	let headerCount = 0;
	const frozen: Array<readonly [string, string]> = [];
	const hash = createHash("sha256");

	for (const [name, value] of rawPairs) {
		headerCount += 1;
		if (headerCount > limits.maxHeaderCount) {
			return {
				ok: false,
				reason: "size_limit_exceeded",
				headerCount,
				headerBytes,
			};
		}
		const nameBytes = TEXT_ENCODER.encode(name);
		const valueBytes = TEXT_ENCODER.encode(value);
		headerBytes += nameBytes.byteLength + valueBytes.byteLength;
		if (headerBytes > limits.maxHeaderBytes) {
			return {
				ok: false,
				reason: "size_limit_exceeded",
				headerCount,
				headerBytes,
			};
		}
		hash.update(`${nameBytes.byteLength}:`);
		hash.update(nameBytes);
		hash.update(`:${valueBytes.byteLength}:`);
		hash.update(valueBytes);
		hash.update(String.fromCharCode(10));
		frozen.push(Object.freeze([name, value] as const));
	}

	return {
		ok: true,
		headers: Object.freeze(frozen),
		headerCount,
		headerBytes,
		headersSha256: hash.digest("hex"),
	};
}

function scanHeaders(
	headers: ReadonlyArray<readonly [string, string]>,
	matcher: CompiledMatcher,
):
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly matchLocation: MatchLocation;
			readonly matchRepresentation: MatchRepresentation;
	  } {
	const scanner = matcher.createStreamScanner();
	const groupedValues = new Map<string, string[]>();

	for (const [name, value] of headers) {
		scanner.reset();
		const nameMatch =
			scanner.feed(TEXT_ENCODER.encode(name)) ?? scanner.flush();
		if (nameMatch) {
			return {
				ok: false,
				matchLocation: "header_name",
				matchRepresentation: nameMatch,
			};
		}

		scanner.reset();
		const valueMatch =
			scanner.feed(TEXT_ENCODER.encode(value)) ?? scanner.flush();
		if (valueMatch) {
			return {
				ok: false,
				matchLocation: "header_value",
				matchRepresentation: valueMatch,
			};
		}

		const lowerName = name.toLowerCase();
		const list = groupedValues.get(lowerName);
		if (list) list.push(value);
		else groupedValues.set(lowerName, [value]);
	}

	// Scan RFC 9110 folded multi-value headers to catch secrets split across
	// repeated header lines of the same name.
	for (const values of groupedValues.values()) {
		if (values.length < 2) continue;
		scanner.reset();
		const joinedMatch =
			scanner.feed(TEXT_ENCODER.encode(values.join(", "))) ?? scanner.flush();
		if (joinedMatch) {
			return {
				ok: false,
				matchLocation: "header_value",
				matchRepresentation: joinedMatch,
			};
		}
	}

	return { ok: true };
}

function parseContentEncodings(
	headers: ReadonlyArray<readonly [string, string]>,
	maxEncodingChainLength: number,
):
	| {
			readonly ok: true;
			readonly encodings: readonly SupportedEncoding[];
			readonly decodeOrder: readonly Exclude<SupportedEncoding, "identity">[];
	  }
	| { readonly ok: false } {
	const encodings: SupportedEncoding[] = [];
	for (const [name, value] of headers) {
		if (name.toLowerCase() !== "content-encoding") continue;
		if (value.trim().length === 0) return { ok: false };
		const parts = value.split(",");
		for (const part of parts) {
			const token = part.trim().toLowerCase();
			if (
				token !== "identity" &&
				token !== "gzip" &&
				token !== "deflate" &&
				token !== "br"
			) {
				return { ok: false };
			}
			encodings.push(token);
			if (encodings.length > maxEncodingChainLength) {
				return { ok: false };
			}
		}
	}

	const decodeOrder: Exclude<SupportedEncoding, "identity">[] = [];
	for (let i = encodings.length - 1; i >= 0; i--) {
		const enc = encodings[i];
		if (enc !== "identity") {
			decodeOrder.push(enc);
		}
	}

	return {
		ok: true,
		encodings: Object.freeze(encodings),
		decodeOrder: Object.freeze(decodeOrder),
	};
}

interface BodyChunkReader {
	next(): Promise<
		| { readonly done: true }
		| { readonly done: false; readonly chunk: Uint8Array }
	>;
	cancel(): Promise<void>;
}

type OpenBodyReaderResult =
	| { readonly ok: true; readonly reader: BodyChunkReader }
	| {
			readonly ok: false;
			readonly reason: "size_limit_exceeded";
			readonly wireBytes: number;
	  }
	| { readonly ok: false; readonly reason: "incomplete_inspection" };

function openBodyReader(
	body: ResponseBodyInput,
	maxWireBytes: number,
): OpenBodyReaderResult {
	try {
		if (body === null || body === undefined) {
			return {
				ok: true,
				reader: {
					async next() {
						return { done: true };
					},
					async cancel() {},
				},
			};
		}
		if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
			const byteLength = body.byteLength;
			if (byteLength > maxWireBytes) {
				return {
					ok: false,
					reason: "size_limit_exceeded",
					wireBytes: byteLength,
				};
			}
			let consumed = false;
			const view = body instanceof Uint8Array ? body : new Uint8Array(body);
			const copy = new Uint8Array(byteLength);
			copy.set(view);
			return {
				ok: true,
				reader: {
					async next() {
						if (consumed || copy.byteLength === 0) {
							consumed = true;
							return { done: true };
						}
						consumed = true;
						return { done: false, chunk: copy };
					},
					async cancel() {
						copy.fill(0);
					},
				},
			};
		}
		if (body instanceof ReadableStream) {
			const reader = body.getReader();
			let closed = false;
			return {
				ok: true,
				reader: {
					async next() {
						const res = await reader.read();
						if (res.done) {
							closed = true;
							reader.releaseLock();
							return { done: true };
						}
						if (!(res.value instanceof Uint8Array)) {
							throw new Error("Invalid stream chunk");
						}
						return { done: false, chunk: res.value };
					},
					async cancel() {
						if (closed) return;
						closed = true;
						try {
							await reader.cancel();
						} catch {
							// Ignore cancellation errors during fail-closed cleanup.
						} finally {
							try {
								reader.releaseLock();
							} catch {
								// Lock already released.
							}
						}
					},
				},
			};
		}
		if (
			typeof body === "object" &&
			Symbol.asyncIterator in body &&
			typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] ===
				"function"
		) {
			const iterator = (body as AsyncIterable<Uint8Array>)[
				Symbol.asyncIterator
			]();
			let closed = false;
			return {
				ok: true,
				reader: {
					async next() {
						const res = await iterator.next();
						if (res.done) {
							closed = true;
							return { done: true };
						}
						if (!(res.value instanceof Uint8Array)) {
							throw new Error("Invalid async iterable chunk");
						}
						return { done: false, chunk: res.value };
					},
					async cancel() {
						if (closed) return;
						closed = true;
						try {
							await iterator.return?.();
						} catch {
							// Ignore iterator return errors during fail-closed cleanup.
						}
					},
				},
			};
		}
		return { ok: false, reason: "incomplete_inspection" };
	} catch {
		return { ok: false, reason: "incomplete_inspection" };
	}
}

function createDecompressor(
	encoding: Exclude<SupportedEncoding, "identity">,
	maxDecodedBytes: number,
): Transform {
	const hardCap = Math.min(
		MAX_ZLIB_OUTPUT_LENGTH,
		Math.min(maxDecodedBytes, MAX_ZLIB_OUTPUT_LENGTH - ZLIB_CHUNK_BYTES * 2) +
			ZLIB_CHUNK_BYTES * 2,
	);
	if (encoding === "gzip") {
		return createGunzip({
			chunkSize: ZLIB_CHUNK_BYTES,
			maxOutputLength: hardCap,
		});
	}
	if (encoding === "deflate") {
		return createInflate({
			chunkSize: ZLIB_CHUNK_BYTES,
			maxOutputLength: hardCap,
		});
	}
	return createBrotliDecompress({
		chunkSize: ZLIB_CHUNK_BYTES,
		maxOutputLength: hardCap,
	});
}

function ratioExceeded(
	decodedBytes: number,
	wireBytes: number,
	limits: NormalizedLimits,
): boolean {
	const threshold = Math.max(
		limits.decompressionRatioGraceBytes,
		wireBytes * limits.maxDecompressionRatio,
	);
	return decodedBytes > threshold;
}

interface BodyInspectionFailure {
	readonly ok: false;
	readonly reason: WithholdReason;
	readonly matchLocation?: MatchLocation;
	readonly matchRepresentation?: MatchRepresentation;
	readonly wireBytes: number;
	readonly decodedBytes: number;
}

interface BodyInspectionSuccess {
	readonly ok: true;
	readonly wireBytes: number;
	readonly decodedBytes: number;
	readonly bodySha256: string;
}

type BodyInspectionOutcome = BodyInspectionSuccess | BodyInspectionFailure;

async function readNextWithAbort(
	reader: BodyChunkReader,
	signal: AbortSignal,
): Promise<
	| { readonly aborted: true }
	| { readonly aborted: false; readonly done: true }
	| {
			readonly aborted: false;
			readonly done: false;
			readonly chunk: Uint8Array;
	  }
> {
	if (signal.aborted) {
		await reader.cancel();
		return { aborted: true };
	}
	let onAbort: (() => void) | undefined;
	const abortPromise = new Promise<{ readonly aborted: true }>((resolve) => {
		onAbort = () => {
			void reader.cancel();
			resolve({ aborted: true });
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		const nextPromise = reader
			.next()
			.then((res) =>
				res.done
					? ({ aborted: false, done: true } as const)
					: ({ aborted: false, done: false, chunk: res.chunk } as const),
			);
		// Prevent unhandled rejection if abort wins before reader.next() rejects.
		nextPromise.catch(() => {});
		return await Promise.race([nextPromise, abortPromise]);
	} finally {
		if (onAbort) {
			signal.removeEventListener("abort", onAbort);
		}
	}
}

async function inspectAndStageBody(
	reader: BodyChunkReader,
	decodeOrder: readonly Exclude<SupportedEncoding, "identity">[],
	matcher: CompiledMatcher,
	staging: PrivateStaging,
	limits: NormalizedLimits,
	signal: AbortSignal,
): Promise<BodyInspectionOutcome> {
	let scanner: StreamScanner;
	try {
		scanner = matcher.createStreamScanner();
	} catch {
		return {
			ok: false,
			reason: signal.aborted ? "aborted" : "incomplete_inspection",
			wireBytes: 0,
			decodedBytes: 0,
		};
	}
	const bodyHash = createHash("sha256");
	let wireBytes = 0;
	let decodedBytes = 0;

	if (decodeOrder.length === 0) {
		try {
			for (;;) {
				const next = await readNextWithAbort(reader, signal);
				if (next.aborted || signal.aborted) {
					return {
						ok: false,
						reason: "aborted",
						wireBytes,
						decodedBytes,
					};
				}
				if (next.done) break;
				const { chunk } = next;
				wireBytes += chunk.byteLength;
				decodedBytes += chunk.byteLength;
				if (
					wireBytes > limits.maxWireBytes ||
					decodedBytes > limits.maxDecodedBytes
				) {
					return {
						ok: false,
						reason: "size_limit_exceeded",
						wireBytes,
						decodedBytes,
					};
				}
				if (signal.aborted) {
					return {
						ok: false,
						reason: "aborted",
						wireBytes,
						decodedBytes,
					};
				}
				const match = scanner.feed(chunk);
				if (match) {
					return {
						ok: false,
						reason: "secret_echo",
						matchLocation: "body",
						matchRepresentation: match,
						wireBytes,
						decodedBytes,
					};
				}
				bodyHash.update(chunk);
				try {
					await staging.append(chunk);
				} catch {
					return {
						ok: false,
						reason: "staging_error",
						wireBytes,
						decodedBytes,
					};
				}
			}
			if (signal.aborted) {
				return { ok: false, reason: "aborted", wireBytes, decodedBytes };
			}
			const flushMatch = scanner.flush();
			if (flushMatch) {
				return {
					ok: false,
					reason: "secret_echo",
					matchLocation: "body",
					matchRepresentation: flushMatch,
					wireBytes,
					decodedBytes,
				};
			}
			return {
				ok: true,
				wireBytes,
				decodedBytes,
				bodySha256: bodyHash.digest("hex"),
			};
		} catch {
			return {
				ok: false,
				reason: signal.aborted ? "aborted" : "incomplete_inspection",
				wireBytes,
				decodedBytes,
			};
		}
	}

	// Compressed or chained-encoding streaming pipeline with per-stage bounds.
	const stages = decodeOrder.map((enc) =>
		createDecompressor(enc, limits.maxDecodedBytes),
	);
	const stageTotals = new Array<number>(stages.length).fill(0);
	const pipelineAbort = new AbortController();
	const pipelineSignal = AbortSignal.any([signal, pipelineAbort.signal]);

	let failure: {
		readonly reason: WithholdReason;
		readonly matchLocation?: MatchLocation;
		readonly matchRepresentation?: MatchRepresentation;
	} | null = null;

	const wakeWaiters: Array<() => void> = [];
	function notifyWaiters(): void {
		while (wakeWaiters.length > 0) {
			const wake = wakeWaiters.pop();
			wake?.();
		}
	}

	function fail(
		reason: WithholdReason,
		matchLocation?: MatchLocation,
		matchRepresentation?: MatchRepresentation,
	): void {
		if (failure) return;
		failure = {
			reason,
			...(matchLocation ? { matchLocation } : {}),
			...(matchRepresentation ? { matchRepresentation } : {}),
		};
		if (!pipelineAbort.signal.aborted) {
			pipelineAbort.abort();
		}
		for (const stage of stages) {
			try {
				stage.destroy();
			} catch {
				// Best-effort destruction.
			}
		}
		notifyWaiters();
	}

	const onAbort = () => fail("aborted");
	if (signal.aborted) {
		fail("aborted");
	} else {
		signal.addEventListener("abort", onAbort, { once: true });
	}

	function classifyZlibError(err: unknown): WithholdReason {
		if (signal.aborted) return "aborted";
		const code =
			err && typeof err === "object" && "code" in err
				? String((err as { code?: unknown }).code)
				: "";
		if (code === "ERR_BUFFER_TOO_LARGE") {
			if (
				ratioExceeded(limits.maxDecodedBytes + 1, wireBytes, limits) &&
				wireBytes * limits.maxDecompressionRatio <= limits.maxDecodedBytes
			) {
				return "decompression_bomb";
			}
			return "size_limit_exceeded";
		}
		return "decode_error";
	}

	// Wire intermediate stages manually so every stage enforces ratio & byte limits.
	for (let i = 0; i < stages.length; i++) {
		const stage = stages[i];
		const stageIndex = i;
		stage.on("error", (err: unknown) => {
			fail(classifyZlibError(err));
		});
		if (i < stages.length - 1) {
			const nextStage = stages[i + 1];
			stage.on("data", (rawChunk: Buffer | Uint8Array) => {
				if (failure) return;
				const chunk =
					rawChunk instanceof Uint8Array ? rawChunk : new Uint8Array(rawChunk);
				stageTotals[stageIndex] += chunk.byteLength;
				if (ratioExceeded(stageTotals[stageIndex], wireBytes, limits)) {
					fail("decompression_bomb");
					return;
				}
				if (stageTotals[stageIndex] > limits.maxDecodedBytes) {
					fail("size_limit_exceeded");
					return;
				}
				if (!nextStage.write(chunk)) {
					stage.pause();
					nextStage.once("drain", () => {
						if (!failure) stage.resume();
					});
				}
			});
			stage.on("end", () => {
				if (failure) return;
				if (stageTotals[stageIndex] === 0) {
					fail("decode_error");
					return;
				}
				nextStage.end();
			});
		}
	}

	// Consume the final stage with ordered async staging + backpressure.
	const finalStage = stages[stages.length - 1];
	let writeChain: Promise<void> = Promise.resolve();
	const finalDone = new Promise<void>((resolve) => {
		finalStage.on("data", (rawChunk: Buffer | Uint8Array) => {
			if (failure) return;
			const chunk =
				rawChunk instanceof Uint8Array ? rawChunk : new Uint8Array(rawChunk);
			stageTotals[stages.length - 1] += chunk.byteLength;
			decodedBytes = stageTotals[stages.length - 1];
			if (ratioExceeded(decodedBytes, wireBytes, limits)) {
				fail("decompression_bomb");
				return;
			}
			if (decodedBytes > limits.maxDecodedBytes) {
				fail("size_limit_exceeded");
				return;
			}
			const match = scanner.feed(chunk);
			if (match) {
				fail("secret_echo", "body", match);
				return;
			}
			bodyHash.update(chunk);
			const copy = new Uint8Array(chunk.byteLength);
			copy.set(chunk);
			finalStage.pause();
			writeChain = writeChain
				.then(async () => {
					try {
						if (failure) return;
						await staging.append(copy);
					} catch {
						fail("staging_error");
					} finally {
						copy.fill(0);
					}
				})
				.finally(() => {
					if (!failure) finalStage.resume();
				});
		});
		finalStage.on("end", () => {
			writeChain.finally(resolve);
		});
		finalStage.on("close", () => {
			writeChain.finally(resolve);
		});
		finalStage.on("error", () => {
			writeChain.finally(resolve);
		});
	});

	async function writeToFirstStage(chunk: Uint8Array): Promise<void> {
		if (failure) return;
		const ok = stages[0].write(chunk);
		if (ok || failure) return;
		await new Promise<void>((resolve) => {
			const done = () => {
				stages[0].off("drain", done);
				stages[0].off("close", done);
				stages[0].off("error", done);
				resolve();
			};
			stages[0].once("drain", done);
			stages[0].once("close", done);
			stages[0].once("error", done);
			wakeWaiters.push(done);
		});
	}

	try {
		for (;;) {
			if (failure) break;
			if (signal.aborted) {
				fail("aborted");
				break;
			}
			let next: Awaited<ReturnType<typeof readNextWithAbort>>;
			try {
				next = await readNextWithAbort(reader, pipelineSignal);
			} catch {
				if (!failure) {
					fail(signal.aborted ? "aborted" : "incomplete_inspection");
				}
				break;
			}
			if (failure) break;
			if (next.aborted || signal.aborted) {
				fail("aborted");
				break;
			}
			if (next.done) break;
			wireBytes += next.chunk.byteLength;
			if (wireBytes > limits.maxWireBytes) {
				fail("size_limit_exceeded");
				break;
			}
			await writeToFirstStage(next.chunk);
		}

		if (!failure) {
			if (wireBytes === 0) {
				// An empty byte stream is never a valid gzip, deflate, or brotli payload.
				fail("decode_error");
			} else {
				stages[0].end();
			}
		}

		await finalDone;
	} finally {
		signal.removeEventListener("abort", onAbort);
		for (const stage of stages) {
			try {
				stage.destroy();
			} catch {
				// Ignore cleanup errors.
			}
		}
	}

	const recordedFailure = failure as {
		readonly reason: WithholdReason;
		readonly matchLocation?: MatchLocation;
		readonly matchRepresentation?: MatchRepresentation;
	} | null;

	if (recordedFailure) {
		return {
			ok: false,
			reason: recordedFailure.reason,
			...(recordedFailure.matchLocation
				? { matchLocation: recordedFailure.matchLocation }
				: {}),
			...(recordedFailure.matchRepresentation
				? { matchRepresentation: recordedFailure.matchRepresentation }
				: {}),
			wireBytes,
			decodedBytes,
		};
	}

	if (signal.aborted) {
		return { ok: false, reason: "aborted", wireBytes, decodedBytes };
	}

	const flushMatch = scanner.flush();
	if (flushMatch) {
		return {
			ok: false,
			reason: "secret_echo",
			matchLocation: "body",
			matchRepresentation: flushMatch,
			wireBytes,
			decodedBytes,
		};
	}

	return {
		ok: true,
		wireBytes,
		decodedBytes,
		bodySha256: bodyHash.digest("hex"),
	};
}

function buildFallbackScope(scope: unknown): Readonly<ReleaseScope> {
	const s =
		scope && typeof scope === "object" ? (scope as Partial<ReleaseScope>) : {};
	return Object.freeze({
		personId: isNonEmptyString(s.personId) ? s.personId : "invalid",
		workspaceId: isNonEmptyString(s.workspaceId) ? s.workspaceId : "invalid",
		sourceId: isNonEmptyString(s.sourceId) ? s.sourceId : "invalid",
		executionId: isNonEmptyString(s.executionId) ? s.executionId : "invalid",
		grantRevision: isNonEmptyString(s.grantRevision)
			? s.grantRevision
			: "invalid",
	});
}

function isRecheckAllowed(decision: unknown): boolean {
	if (decision === true) return true;
	if (
		decision &&
		typeof decision === "object" &&
		(decision as { allowed?: unknown }).allowed === true
	) {
		return true;
	}
	return false;
}

/**
 * Creates a reusable, fail-closed staged response filter bound to one scope
 * and credential set (including optional prior-revision credentials during
 * rotation). Call `dispose()` when the grant ends to clear internal matcher
 * state and abort in-flight inspections.
 */
export function createResponseFilter(
	options: ResponseFilterOptions,
): ResponseFilter {
	const now = typeof options?.now === "function" ? options.now : Date.now;
	const lifecycle = new AbortController();
	const validatedScope = validateScope(options?.scope);
	const normalizedLimits = normalizeLimits(options?.limits);
	const normalizedStaging = normalizeStaging(options?.staging);
	const minSecretBytes = options?.minSecretBytes ?? DEFAULT_MIN_SECRET_BYTES;
	const degeneratePolicy = options?.degenerateSecretPolicy ?? "ignore";
	const hasValidRecheck = typeof options?.recheckRelease === "function";

	let optionsSignal: AbortSignal | undefined;
	let hasValidOptionsSignal = true;
	try {
		const rawSignal = options?.signal;
		if (rawSignal !== undefined) {
			if (rawSignal instanceof AbortSignal) {
				optionsSignal = rawSignal;
			} else {
				hasValidOptionsSignal = false;
			}
		}
	} catch {
		hasValidOptionsSignal = false;
	}

	const extracted =
		validatedScope &&
		normalizedLimits &&
		normalizedStaging &&
		hasValidRecheck &&
		hasValidOptionsSignal
			? extractSecrets(
					options.credentials,
					options.priorCredentials,
					minSecretBytes,
					degeneratePolicy,
				)
			: ({ ok: false } as const);

	const policyValid = Boolean(
		validatedScope &&
			normalizedLimits &&
			normalizedStaging &&
			hasValidRecheck &&
			hasValidOptionsSignal &&
			extracted.ok,
	);
	let matcher: CompiledMatcher | null = null;
	if (extracted.ok) {
		matcher = new CompiledMatcher(extracted.secrets);
		for (const entry of extracted.secrets) {
			entry.bytes.fill(0);
			entry.unicodeLowerBytes?.fill(0);
		}
	}

	let inFlightCount = 0;
	let disposed = false;

	function finalizeDisposeIfIdle(): void {
		if (disposed && inFlightCount === 0 && matcher) {
			matcher.dispose();
			matcher = null;
		}
	}

	const receiptScope = validatedScope ?? buildFallbackScope(options?.scope);
	const stagingMode: "memory" | "file" = normalizedStaging?.mode ?? "memory";

	async function makeWithheld(params: {
		readonly reason: WithholdReason;
		readonly headerCount: number;
		readonly headerBytes: number;
		readonly wireBytes: number;
		readonly decodedBytes: number;
		readonly encodings: readonly SupportedEncoding[];
		readonly completed: boolean;
		readonly secretCount: number;
		readonly matchLocation?: MatchLocation;
		readonly matchRepresentation?: MatchRepresentation;
		readonly providerEffect?: Readonly<ProviderEffectMeta>;
		readonly skipReceiptCallback?: boolean;
	}): Promise<ResponseWithheld> {
		const receipt: ReleaseReceipt = Object.freeze({
			receiptId: crypto.randomUUID(),
			recordedAt: now(),
			status: "response_withheld",
			reason: params.reason,
			effectIndependent: true,
			retryAuthorized: false,
			scope: receiptScope,
			stagingMode,
			headerCount: params.headerCount,
			wireBytes: params.wireBytes,
			decodedBytes: params.decodedBytes,
			...(params.matchLocation ? { matchLocation: params.matchLocation } : {}),
			...(params.matchRepresentation
				? { matchRepresentation: params.matchRepresentation }
				: {}),
			...(params.providerEffect
				? { providerEffect: params.providerEffect }
				: {}),
		});
		if (
			!params.skipReceiptCallback &&
			typeof options?.recordReceipt === "function"
		) {
			try {
				await options.recordReceipt(receipt);
			} catch {
				// Never leak errors or bytes when recording a withheld receipt.
			}
		}
		return Object.freeze({
			status: "response_withheld" as const,
			reason: params.reason,
			effectIndependent: true as const,
			retryAuthorized: false as const,
			...(params.matchLocation ? { matchLocation: params.matchLocation } : {}),
			...(params.matchRepresentation
				? { matchRepresentation: params.matchRepresentation }
				: {}),
			inspection: Object.freeze({
				headerCount: params.headerCount,
				headerBytes: params.headerBytes,
				wireBytes: params.wireBytes,
				decodedBytes: params.decodedBytes,
				encodings: Object.freeze([...params.encodings]),
				stagingMode,
				secretCount: params.secretCount,
				completed: params.completed,
			}),
			...(params.providerEffect
				? { providerEffect: params.providerEffect }
				: {}),
			receipt,
		});
	}

	async function inspect(
		input: StagedResponseInput,
		overrides?: { readonly signal?: AbortSignal },
	): Promise<ResponseFilterResult> {
		const activeMatcher = matcher;
		const activeSecretCount = activeMatcher?.secretCount ?? 0;

		let providerEffect: Readonly<ProviderEffectMeta> | undefined;
		try {
			providerEffect = sanitizeProviderEffect(input?.providerEffect);
		} catch {
			providerEffect = undefined;
		}

		let reader: BodyChunkReader | null = null;
		let rawBody: ResponseBodyInput = null;
		let bodyGetterFailed = false;
		try {
			rawBody = input?.body;
		} catch {
			bodyGetterFailed = true;
		}
		inFlightCount += 1;

		try {
			let combinedSignal: AbortSignal;
			try {
				const signals: AbortSignal[] = [lifecycle.signal];
				if (optionsSignal) signals.push(optionsSignal);
				const overrideSignal = overrides?.signal;
				if (overrideSignal !== undefined) {
					if (!(overrideSignal instanceof AbortSignal)) {
						return await makeWithheld({
							reason: "invalid_policy",
							headerCount: 0,
							headerBytes: 0,
							wireBytes: 0,
							decodedBytes: 0,
							encodings: [],
							completed: false,
							secretCount: activeSecretCount,
							providerEffect,
						});
					}
					signals.push(overrideSignal);
				}
				combinedSignal =
					signals.length === 1 ? signals[0] : AbortSignal.any(signals);
			} catch {
				return await makeWithheld({
					reason: "invalid_policy",
					headerCount: 0,
					headerBytes: 0,
					wireBytes: 0,
					decodedBytes: 0,
					encodings: [],
					completed: false,
					secretCount: activeSecretCount,
					providerEffect,
				});
			}

			if (
				!policyValid ||
				!validatedScope ||
				!normalizedLimits ||
				!normalizedStaging
			) {
				return await makeWithheld({
					reason: "invalid_policy",
					headerCount: 0,
					headerBytes: 0,
					wireBytes: 0,
					decodedBytes: 0,
					encodings: [],
					completed: false,
					secretCount: activeSecretCount,
					providerEffect,
				});
			}

			if (disposed || combinedSignal.aborted || !activeMatcher) {
				return await makeWithheld({
					reason: "aborted",
					headerCount: 0,
					headerBytes: 0,
					wireBytes: 0,
					decodedBytes: 0,
					encodings: [],
					completed: false,
					secretCount: activeSecretCount,
					providerEffect,
				});
			}

			let rawHeaders: ResponseHeadersInput;
			try {
				if (bodyGetterFailed) {
					throw new Error("Body getter failed");
				}
				rawHeaders = input.headers;
			} catch {
				return await makeWithheld({
					reason: "incomplete_inspection",
					headerCount: 0,
					headerBytes: 0,
					wireBytes: 0,
					decodedBytes: 0,
					encodings: [],
					completed: false,
					secretCount: activeSecretCount,
					providerEffect,
				});
			}

			const headerResult = normalizeHeaders(rawHeaders, normalizedLimits);
			if (!headerResult.ok) {
				return await makeWithheld({
					reason: headerResult.reason,
					headerCount: headerResult.headerCount,
					headerBytes: headerResult.headerBytes,
					wireBytes: 0,
					decodedBytes: 0,
					encodings: [],
					completed: false,
					secretCount: activeSecretCount,
					providerEffect,
				});
			}

			// Scan all headers before inspecting Content-Encoding so secrets echoed
			// inside Content-Encoding are classified as secret_echo and never echoed.
			const headerScan = scanHeaders(headerResult.headers, activeMatcher);
			if (!headerScan.ok) {
				return await makeWithheld({
					reason: "secret_echo",
					headerCount: headerResult.headerCount,
					headerBytes: headerResult.headerBytes,
					wireBytes: 0,
					decodedBytes: 0,
					encodings: [],
					completed: false,
					secretCount: activeSecretCount,
					matchLocation: headerScan.matchLocation,
					matchRepresentation: headerScan.matchRepresentation,
					providerEffect,
				});
			}

			const encodingResult = parseContentEncodings(
				headerResult.headers,
				normalizedLimits.maxEncodingChainLength,
			);
			if (!encodingResult.ok) {
				return await makeWithheld({
					reason: "unsupported_encoding",
					headerCount: headerResult.headerCount,
					headerBytes: headerResult.headerBytes,
					wireBytes: 0,
					decodedBytes: 0,
					encodings: [],
					completed: false,
					secretCount: activeSecretCount,
					providerEffect,
				});
			}

			const opened = openBodyReader(rawBody, normalizedLimits.maxWireBytes);
			if (!opened.ok) {
				return await makeWithheld({
					reason: opened.reason,
					headerCount: headerResult.headerCount,
					headerBytes: headerResult.headerBytes,
					wireBytes:
						opened.reason === "size_limit_exceeded" ? opened.wireBytes : 0,
					decodedBytes: 0,
					encodings: encodingResult.encodings,
					completed: false,
					secretCount: activeSecretCount,
					providerEffect,
				});
			}
			reader = opened.reader;

			let staging: PrivateStaging;
			try {
				staging =
					normalizedStaging.mode === "file" && normalizedStaging.directory
						? await FilePrivateStaging.open(
								normalizedStaging.directory,
								normalizedStaging.filePrefix,
							)
						: new MemoryPrivateStaging();
			} catch {
				return await makeWithheld({
					reason: "staging_error",
					headerCount: headerResult.headerCount,
					headerBytes: headerResult.headerBytes,
					wireBytes: 0,
					decodedBytes: 0,
					encodings: encodingResult.encodings,
					completed: false,
					secretCount: activeSecretCount,
					providerEffect,
				});
			}

			try {
				if (disposed || combinedSignal.aborted) {
					await staging.discard();
					return await makeWithheld({
						reason: "aborted",
						headerCount: headerResult.headerCount,
						headerBytes: headerResult.headerBytes,
						wireBytes: 0,
						decodedBytes: 0,
						encodings: encodingResult.encodings,
						completed: false,
						secretCount: activeSecretCount,
						providerEffect,
					});
				}

				const bodyOutcome = await inspectAndStageBody(
					reader,
					encodingResult.decodeOrder,
					activeMatcher,
					staging,
					normalizedLimits,
					combinedSignal,
				);
				if (!bodyOutcome.ok) {
					await staging.discard();
					return await makeWithheld({
						reason: bodyOutcome.reason,
						headerCount: headerResult.headerCount,
						headerBytes: headerResult.headerBytes,
						wireBytes: bodyOutcome.wireBytes,
						decodedBytes: bodyOutcome.decodedBytes,
						encodings: encodingResult.encodings,
						completed: false,
						secretCount: activeSecretCount,
						matchLocation: bodyOutcome.matchLocation,
						matchRepresentation: bodyOutcome.matchRepresentation,
						providerEffect,
					});
				}

				if (disposed || combinedSignal.aborted) {
					await staging.discard();
					return await makeWithheld({
						reason: "aborted",
						headerCount: headerResult.headerCount,
						headerBytes: headerResult.headerBytes,
						wireBytes: bodyOutcome.wireBytes,
						decodedBytes: bodyOutcome.decodedBytes,
						encodings: encodingResult.encodings,
						completed: true,
						secretCount: activeSecretCount,
						providerEffect,
					});
				}

				const cleanInspection: CleanInspectionSummary = Object.freeze({
					headerCount: headerResult.headerCount,
					headerBytes: headerResult.headerBytes,
					wireBytes: bodyOutcome.wireBytes,
					decodedBytes: bodyOutcome.decodedBytes,
					encodings: encodingResult.encodings,
					stagingMode: normalizedStaging.mode,
					headersSha256: headerResult.headersSha256,
					bodySha256: bodyOutcome.bodySha256,
					secretCount: activeSecretCount,
					completed: true as const,
				});

				let recheckAllowed = false;
				let recheckErrored = false;
				try {
					const decision = await options.recheckRelease({
						scope: validatedScope,
						inspection: cleanInspection,
						signal: combinedSignal,
					});
					recheckAllowed = isRecheckAllowed(decision);
				} catch {
					recheckErrored = true;
				}

				if (disposed || combinedSignal.aborted) {
					await staging.discard();
					return await makeWithheld({
						reason: "aborted",
						headerCount: headerResult.headerCount,
						headerBytes: headerResult.headerBytes,
						wireBytes: bodyOutcome.wireBytes,
						decodedBytes: bodyOutcome.decodedBytes,
						encodings: encodingResult.encodings,
						completed: true,
						secretCount: activeSecretCount,
						providerEffect,
					});
				}

				if (recheckErrored || !recheckAllowed) {
					await staging.discard();
					return await makeWithheld({
						reason: recheckErrored ? "recheck_error" : "recheck_denied",
						headerCount: headerResult.headerCount,
						headerBytes: headerResult.headerBytes,
						wireBytes: bodyOutcome.wireBytes,
						decodedBytes: bodyOutcome.decodedBytes,
						encodings: encodingResult.encodings,
						completed: true,
						secretCount: activeSecretCount,
						providerEffect,
					});
				}

				// Re-verify integrity of the staged bytes before releasing and wipe/unlink
				// any private staging file prior to returning bytes to the caller.
				const verifiedBody = await staging.finalizeAndVerify(
					bodyOutcome.bodySha256,
					bodyOutcome.decodedBytes,
				);
				if (!verifiedBody) {
					return await makeWithheld({
						reason: "integrity_mismatch",
						headerCount: headerResult.headerCount,
						headerBytes: headerResult.headerBytes,
						wireBytes: bodyOutcome.wireBytes,
						decodedBytes: bodyOutcome.decodedBytes,
						encodings: encodingResult.encodings,
						completed: true,
						secretCount: activeSecretCount,
						providerEffect,
					});
				}

				if (disposed || combinedSignal.aborted) {
					verifiedBody.fill(0);
					return await makeWithheld({
						reason: "aborted",
						headerCount: headerResult.headerCount,
						headerBytes: headerResult.headerBytes,
						wireBytes: bodyOutcome.wireBytes,
						decodedBytes: bodyOutcome.decodedBytes,
						encodings: encodingResult.encodings,
						completed: true,
						secretCount: activeSecretCount,
						providerEffect,
					});
				}

				const releaseReceipt: ReleaseReceipt = Object.freeze({
					receiptId: crypto.randomUUID(),
					recordedAt: now(),
					status: "released",
					reason: null,
					effectIndependent: true,
					retryAuthorized: false,
					scope: validatedScope,
					stagingMode: normalizedStaging.mode,
					headerCount: headerResult.headerCount,
					wireBytes: bodyOutcome.wireBytes,
					decodedBytes: bodyOutcome.decodedBytes,
					...(providerEffect ? { providerEffect } : {}),
				});

				if (typeof options.recordReceipt === "function") {
					try {
						await options.recordReceipt(releaseReceipt);
					} catch {
						verifiedBody.fill(0);
						return await makeWithheld({
							reason: "receipt_error",
							headerCount: headerResult.headerCount,
							headerBytes: headerResult.headerBytes,
							wireBytes: bodyOutcome.wireBytes,
							decodedBytes: bodyOutcome.decodedBytes,
							encodings: encodingResult.encodings,
							completed: true,
							secretCount: activeSecretCount,
							providerEffect,
							skipReceiptCallback: true,
						});
					}
					if (disposed || combinedSignal.aborted) {
						verifiedBody.fill(0);
						return await makeWithheld({
							reason: "aborted",
							headerCount: headerResult.headerCount,
							headerBytes: headerResult.headerBytes,
							wireBytes: bodyOutcome.wireBytes,
							decodedBytes: bodyOutcome.decodedBytes,
							encodings: encodingResult.encodings,
							completed: true,
							secretCount: activeSecretCount,
							providerEffect,
						});
					}
				}

				const releasedHeaders =
					encodingResult.decodeOrder.length > 0
						? Object.freeze(
								headerResult.headers.filter(([name]) => {
									const lower = name.toLowerCase();
									return (
										lower !== "content-encoding" && lower !== "content-length"
									);
								}),
							)
						: headerResult.headers;

				return Object.freeze({
					status: "released" as const,
					headers: releasedHeaders,
					wireHeaders: headerResult.headers,
					body: verifiedBody,
					inspection: cleanInspection,
					...(providerEffect ? { providerEffect } : {}),
					receipt: releaseReceipt,
				});
			} finally {
				await staging.discard();
			}
		} finally {
			if (reader) {
				await reader.cancel();
			} else if (rawBody instanceof ReadableStream && !rawBody.locked) {
				await rawBody.cancel().catch(() => {});
			}
			inFlightCount -= 1;
			finalizeDisposeIfIdle();
		}
	}

	function dispose(): void {
		disposed = true;
		if (!lifecycle.signal.aborted) {
			lifecycle.abort();
		}
		finalizeDisposeIfIdle();
	}

	return { inspect, dispose };
}

/**
 * One-shot helper that compiles the response filter, stages and inspects the
 * response completely before release, and disposes internal matcher state.
 */
export async function inspectStagedResponse(
	input: StagedResponseInput,
	options: ResponseFilterOptions,
): Promise<ResponseFilterResult> {
	const filter = createResponseFilter(options);
	try {
		return await filter.inspect(input);
	} finally {
		filter.dispose();
	}
}
