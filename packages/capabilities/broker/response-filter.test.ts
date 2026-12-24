import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import {
	ABSOLUTE_MIN_SECRET_BYTES,
	createResponseFilter,
	DEFAULT_MIN_SECRET_BYTES,
	DEFAULT_STAGING_FILE_PREFIX,
	inspectStagedResponse,
	type MatchRepresentation,
	type ProviderEffectMeta,
	type ReleaseReceipt,
	type ReleaseScope,
	type ResponseFilterResult,
	ResponseWithheldError,
	reopenStagingDirectory,
	type WithholdReason,
} from "./response-filter";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			await rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	}
});

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "mirla-response-filter-test-"));
	tempDirs.push(dir);
	return dir;
}

function makeScope(overrides: Partial<ReleaseScope> = {}): ReleaseScope {
	return {
		personId: "person-synthetic-1",
		workspaceId: "workspace-synthetic-1",
		sourceId: "source-archive-1",
		executionId: "exec-synthetic-1",
		grantRevision: "grant-rev-3",
		operationId: "op-synthetic-1",
		destination: "https://archive.example.test/v1/items",
		agentId: "agent-primary",
		agentRevision: "agent-rev-2",
		...overrides,
	};
}

/**
 * Constructs synthetic runtime canaries without embedding high-entropy static
 * literals in source control.
 */
function makeSyntheticCanaries(seed = 1) {
	const token = `DemoToken/Path+Val=Row ${seed}9`;
	const rotatedToken = `PriorToken/Alt+Key=Rev ${seed}8`;
	// Deterministic binary key spanning 0x00..0xff, including non-UTF8 bytes.
	const webhookKey = new Uint8Array(32);
	const priorWebhookKey = new Uint8Array(32);
	for (let i = 0; i < 32; i++) {
		webhookKey[i] = (i * 19 + seed * 7 + 13) & 0xff;
		priorWebhookKey[i] = (i * 23 + seed * 11 + 5) & 0xff;
	}
	// Guarantee edge bytes (0x00, 0x20, 0x2f, 0xff) are present in webhookKey.
	webhookKey[0] = 0x00;
	webhookKey[1] = 0x2f;
	webhookKey[2] = 0x41;
	webhookKey[3] = 0x20;
	webhookKey[4] = 0xff;
	return { token, rotatedToken, webhookKey, priorWebhookKey };
}

function chunkStream(
	data: Uint8Array,
	chunkSize: number,
): ReadableStream<Uint8Array> {
	let offset = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (offset >= data.byteLength) {
				controller.close();
				return;
			}
			const end = Math.min(offset + chunkSize, data.byteLength);
			controller.enqueue(data.subarray(offset, end));
			offset = end;
		},
	});
}

async function* splitAtIndex(
	data: Uint8Array,
	splitIndex: number,
): AsyncGenerator<Uint8Array> {
	if (splitIndex > 0) yield data.subarray(0, splitIndex);
	if (splitIndex < data.byteLength) yield data.subarray(splitIndex);
}

function percentEncodeBytes(
	bytes: Uint8Array,
	mode: "rfc3986-upper" | "rfc3986-lower" | "all-upper" | "form-lower",
): string {
	let out = "";
	for (let i = 0; i < bytes.byteLength; i++) {
		const b = bytes[i];
		const hex = b.toString(16).padStart(2, "0");
		if (mode === "all-upper") {
			out += `%${hex.toUpperCase()}`;
			continue;
		}
		if (mode === "form-lower" && b === 0x20) {
			out += "+";
			continue;
		}
		const unreserved =
			(b >= 0x41 && b <= 0x5a) ||
			(b >= 0x61 && b <= 0x7a) ||
			(b >= 0x30 && b <= 0x39) ||
			b === 0x2d ||
			b === 0x2e ||
			b === 0x5f ||
			b === 0x7e;
		if (unreserved) {
			out += String.fromCharCode(b);
		} else {
			out += mode === "rfc3986-upper" ? `%${hex.toUpperCase()}` : `%${hex}`;
		}
	}
	return out;
}

function assertWithheldAndSanitized(
	result: ResponseFilterResult,
	expectedReason: WithholdReason,
	forbiddenSnippets: readonly string[],
) {
	expect(result.status).toBe("response_withheld");
	if (result.status !== "response_withheld") {
		throw new Error(`Expected response_withheld, got ${result.status}`);
	}
	expect(result.reason).toBe(expectedReason);
	expect(result.effectIndependent).toBe(true);
	expect(result.retryAuthorized).toBe(false);
	expect(result.receipt.status).toBe("response_withheld");
	expect(result.receipt.reason).toBe(expectedReason);
	expect(result.receipt.effectIndependent).toBe(true);
	expect(result.receipt.retryAuthorized).toBe(false);
	expect("body" in result).toBe(false);
	expect("headers" in result).toBe(false);
	expect("bodySha256" in result.inspection).toBe(false);
	expect("headersSha256" in result.inspection).toBe(false);

	const serialized = JSON.stringify(result);
	const serializedLower = serialized.toLowerCase();
	for (const snippet of forbiddenSnippets) {
		if (snippet.length > 0) {
			expect(serialized).not.toContain(snippet);
			expect(serializedLower).not.toContain(snippet.toLowerCase());
		}
	}
	return result;
}

describe("response-filter: benign release & staging modes", () => {
	test("releases benign payload cleanly in memory mode with verified digests and receipt", async () => {
		const { token, webhookKey } = makeSyntheticCanaries(1);
		const receipts: ReleaseReceipt[] = [];
		const payloadText = JSON.stringify({
			items: [{ id: "row-1", title: "Quarterly summary" }],
		});
		const payloadBytes = ENCODER.encode(payloadText);
		const expectedBodySha = createHash("sha256")
			.update(payloadBytes)
			.digest("hex");

		let recheckCalled = 0;
		const result = await inspectStagedResponse(
			{
				headers: [
					["content-type", "application/json"],
					["x-request-id", "req-clean-1"],
				],
				body: chunkStream(payloadBytes, 7),
			},
			{
				scope: makeScope(),
				credentials: { token, webhookKey },
				recheckRelease: async ({ scope, inspection }) => {
					recheckCalled += 1;
					expect(scope.grantRevision).toBe("grant-rev-3");
					expect(inspection.completed).toBe(true);
					expect(inspection.decodedBytes).toBe(payloadBytes.byteLength);
					expect(inspection.bodySha256).toBe(expectedBodySha);
					return { allowed: true };
				},
				recordReceipt: (receipt) => {
					receipts.push(receipt);
				},
				now: () => 1_770_000_000_000,
			},
		);

		expect(recheckCalled).toBe(1);
		expect(result.status).toBe("released");
		if (result.status !== "released") throw new Error("Expected released");
		expect(DECODER.decode(result.body)).toBe(payloadText);
		expect(result.headers).toEqual([
			["content-type", "application/json"],
			["x-request-id", "req-clean-1"],
		]);
		expect(result.inspection.bodySha256).toBe(expectedBodySha);
		expect(result.inspection.wireBytes).toBe(payloadBytes.byteLength);
		expect(result.inspection.decodedBytes).toBe(payloadBytes.byteLength);
		expect(result.inspection.stagingMode).toBe("memory");
		expect(result.inspection.secretCount).toBe(2);
		expect(receipts).toHaveLength(1);
		expect(receipts[0].status).toBe("released");
		expect(receipts[0].recordedAt).toBe(1_770_000_000_000);
	});

	test("handles Headers object, Record headers, multi-value headers, and empty body", async () => {
		const { token } = makeSyntheticCanaries(2);
		const headers = new Headers();
		headers.append("set-cookie", "session=benign-a; Path=/");
		headers.append("set-cookie", "pref=compact; Path=/");
		headers.set("x-trace", "trace-clean");

		const res1 = await inspectStagedResponse(
			{ headers, body: null },
			{
				scope: makeScope(),
				credentials: { token },
				recheckRelease: () => true,
			},
		);
		expect(res1.status).toBe("released");
		if (res1.status !== "released") throw new Error("Expected released");
		expect(res1.body.byteLength).toBe(0);
		expect(res1.headers.filter(([k]) => k === "set-cookie")).toHaveLength(2);

		const res2 = await inspectStagedResponse(
			{
				headers: {
					"x-multi": ["alpha", "beta"],
					"x-single": "gamma",
					"x-undef": undefined,
				},
				body: ENCODER.encode("clean-record-body"),
			},
			{
				scope: makeScope(),
				credentials: { token },
				recheckRelease: () => true,
			},
		);
		expect(res2.status).toBe("released");
		if (res2.status !== "released") throw new Error("Expected released");
		expect(DECODER.decode(res2.body)).toBe("clean-record-body");
		expect(res2.headers).toHaveLength(3);
	});
});

describe("response-filter: multi-representation secret echo detection", () => {
	test("detects literal, case-folded, URL-encoded (upper/lower/form/double/partial) in body and headers", async () => {
		const { token, webhookKey } = makeSyntheticCanaries(3);
		const tokenBytes = ENCODER.encode(token);

		const urlUpper = encodeURIComponent(token);
		const urlLower = urlUpper.toLowerCase();
		const urlForm = percentEncodeBytes(tokenBytes, "form-lower");
		const urlDouble = encodeURIComponent(urlUpper);
		const urlPartial = token.replace("/", "%2F");
		const webhookUrlStrict = percentEncodeBytes(webhookKey, "rfc3986-upper");
		const webhookUrlAll = percentEncodeBytes(webhookKey, "all-upper");
		const webhookHex = Buffer.from(webhookKey).toString("hex").toUpperCase();

		const bodyCases: Array<{
			readonly label: string;
			readonly body: Uint8Array;
			readonly expectedRep: MatchRepresentation;
		}> = [
			{
				label: "literal token",
				body: ENCODER.encode(`{"echo":"${token}"}`),
				expectedRep: "literal",
			},
			{
				label: "case-folded lowercase token",
				body: ENCODER.encode(`{"echo":"${token.toLowerCase()}"}`),
				expectedRep: "case_folded",
			},
			{
				label: "case-folded uppercase token",
				body: ENCODER.encode(`{"echo":"${token.toUpperCase()}"}`),
				expectedRep: "case_folded",
			},
			{
				label: "literal binary webhookKey",
				body: Buffer.concat([
					ENCODER.encode("prefix:"),
					webhookKey,
					ENCODER.encode(":suffix"),
				]),
				expectedRep: "literal",
			},
			{
				label: "encodeURIComponent uppercase hex",
				body: ENCODER.encode(`redirect=https://x.test/?t=${urlUpper}&ok=1`),
				expectedRep: "url_encoded",
			},
			{
				label: "encodeURIComponent lowercase hex",
				body: ENCODER.encode(`redirect=https://x.test/?t=${urlLower}&ok=1`),
				expectedRep: "url_encoded",
			},
			{
				label: "form-urlencoded (+ for space)",
				body: ENCODER.encode(`q=${urlForm}&n=2`),
				expectedRep: "url_encoded",
			},
			{
				label: "double URL-encoded",
				body: ENCODER.encode(`next=${urlDouble}`),
				expectedRep: "url_encoded",
			},
			{
				label: "partial URL-encoded",
				body: ENCODER.encode(`debug=${urlPartial}`),
				expectedRep: "url_encoded",
			},
			{
				label: "binary webhookKey strict percent-encoded",
				body: ENCODER.encode(`sig=${webhookUrlStrict}`),
				expectedRep: "url_encoded",
			},
			{
				label: "binary webhookKey full percent-encoded",
				body: ENCODER.encode(`sig=${webhookUrlAll}`),
				expectedRep: "url_encoded",
			},
			{
				label: "binary webhookKey hex",
				body: ENCODER.encode(`digest=${webhookHex}`),
				expectedRep: "hex",
			},
		];

		for (const item of bodyCases) {
			let recheckRuns = 0;
			const result = await inspectStagedResponse(
				{
					headers: [["content-type", "text/plain"]],
					body: item.body,
				},
				{
					scope: makeScope(),
					credentials: { token, webhookKey },
					recheckRelease: () => {
						recheckRuns += 1;
						return true;
					},
				},
			);
			const withheld = assertWithheldAndSanitized(result, "secret_echo", [
				token,
				urlUpper,
				urlLower,
				urlForm,
				urlDouble,
				webhookUrlStrict,
				webhookHex,
			]);
			expect(withheld.matchLocation, item.label).toBe("body");
			expect(withheld.matchRepresentation, item.label).toBe(item.expectedRep);
			expect(recheckRuns, item.label).toBe(0);
		}

		// Header name, header value, multi-value header, and Content-Encoding echo.
		const headerCases: Array<{
			readonly label: string;
			readonly headers: Array<[string, string]>;
			readonly expectedLoc: "header_name" | "header_value";
		}> = [
			{
				label: "literal token in header value",
				headers: [["x-debug-echo", `bearer ${token}`]],
				expectedLoc: "header_value",
			},
			{
				label: "case-folded token in header name",
				headers: [[`x-leak-${token.toLowerCase()}`, "1"]],
				expectedLoc: "header_name",
			},
			{
				label: "URL-encoded token in multi-value set-cookie",
				headers: [
					["set-cookie", "a=1"],
					["set-cookie", `leak=${urlLower}; HttpOnly`],
				],
				expectedLoc: "header_value",
			},
			{
				label: "secret split across folded multi-value headers",
				headers: [
					["x-split", "DemoToken/Path"],
					["x-split", "ignored"],
				],
				expectedLoc: "header_value",
			},
			{
				label: "secret echoed inside Content-Encoding header",
				headers: [["content-encoding", token]],
				expectedLoc: "header_value",
			},
		];

		// Test folded multi-value split specifically with a token containing ", ".
		const commaToken = "SplitHeader, SecretPart99";
		for (const item of headerCases) {
			if (item.label === "secret split across folded multi-value headers") {
				const splitRes = await inspectStagedResponse(
					{
						headers: [
							["x-split", "prefix SplitHeader"],
							["x-split", "SecretPart99 suffix"],
						],
						body: ENCODER.encode("benign"),
					},
					{
						scope: makeScope(),
						credentials: { token: commaToken },
						recheckRelease: () => true,
					},
				);
				const withheld = assertWithheldAndSanitized(splitRes, "secret_echo", [
					commaToken,
					"SplitHeader",
					"SecretPart99",
				]);
				expect(withheld.matchLocation).toBe("header_value");
				continue;
			}

			const res = await inspectStagedResponse(
				{
					headers: item.headers,
					body: ENCODER.encode("benign body"),
				},
				{
					scope: makeScope(),
					credentials: { token, webhookKey },
					recheckRelease: () => true,
				},
			);
			const withheld = assertWithheldAndSanitized(res, "secret_echo", [
				token,
				urlLower,
			]);
			expect(withheld.matchLocation, item.label).toBe(item.expectedLoc);
		}
	});

	test("detects Base64 and Base64URL across all three byte-alignment offsets (0, 1, 2) in body and headers", async () => {
		const { token, webhookKey } = makeSyntheticCanaries(4);
		const tokenBytes = ENCODER.encode(token);

		for (const [secretName, secretBytes] of [
			["token", tokenBytes],
			["webhookKey", webhookKey],
		] as const) {
			for (const offset of [0, 1, 2] as const) {
				const prefix = new Uint8Array(offset).fill(0x5a);
				for (const suffixLen of [0, 1, 2] as const) {
					const suffix = new Uint8Array(suffixLen).fill(0x33);
					const combined = Buffer.concat([prefix, secretBytes, suffix]);
					const b64Padded = combined.toString("base64");
					const b64Unpadded = b64Padded.replaceAll("=", "");
					const b64Url = b64Unpadded.replaceAll("+", "-").replaceAll("/", "_");

					for (const [variant, encoded] of [
						["base64-padded", b64Padded],
						["base64-unpadded", b64Unpadded],
						["base64url", b64Url],
					] as const) {
						const bodyRes = await inspectStagedResponse(
							{
								headers: [["content-type", "application/json"]],
								body: ENCODER.encode(`{"blob":"${encoded}"}`),
							},
							{
								scope: makeScope(),
								credentials: { token, webhookKey },
								recheckRelease: () => true,
							},
						);
						const withheldBody = assertWithheldAndSanitized(
							bodyRes,
							"secret_echo",
							[token, encoded],
						);
						expect(
							withheldBody.matchLocation,
							`${secretName} offset=${offset} suffix=${suffixLen} ${variant}`,
						).toBe("body");
						expect(
							withheldBody.matchRepresentation === "base64" ||
								withheldBody.matchRepresentation === "base64url",
						).toBe(true);

						// Also test inside a lowercased header name and URL-encoded header value.
						const hdrNameRes = await inspectStagedResponse(
							{
								headers: [[`x-b64-${encoded.toLowerCase()}`, "ok"]],
								body: ENCODER.encode("benign"),
							},
							{
								scope: makeScope(),
								credentials: { token, webhookKey },
								recheckRelease: () => true,
							},
						);
						const withheldHdr = assertWithheldAndSanitized(
							hdrNameRes,
							"secret_echo",
							[token, encoded],
						);
						expect(withheldHdr.matchLocation).toBe("header_name");

						const urlEncodedB64 = encodeURIComponent(encoded);
						const hdrValRes = await inspectStagedResponse(
							{
								headers: [["location", `https://x.test/?b=${urlEncodedB64}`]],
								body: ENCODER.encode("benign"),
							},
							{
								scope: makeScope(),
								credentials: { token, webhookKey },
								recheckRelease: () => true,
							},
						);
						const withheldVal = assertWithheldAndSanitized(
							hdrValRes,
							"secret_echo",
							[token, encoded, urlEncodedB64],
						);
						expect(withheldVal.matchLocation).toBe("header_value");
					}
				}
			}
		}
	});

	test("detects echoes split across 1-byte chunks and exact mid-canary boundaries with zero partial release", async () => {
		const { token, webhookKey } = makeSyntheticCanaries(5);
		const urlEncoded = encodeURIComponent(token);
		const shiftedB64 = Buffer.concat([
			ENCODER.encode("X"), // offset = 1
			ENCODER.encode(token),
			ENCODER.encode("Y"),
		]).toString("base64");

		const samples = [
			`benign-prefix-0000-${token}-benign-suffix`,
			`benign-prefix-1111-${token.toUpperCase()}-benign-suffix`,
			`benign-prefix-2222-${urlEncoded}-benign-suffix`,
			`benign-prefix-3333-${encodeURIComponent(urlEncoded)}-benign-suffix`,
			`benign-prefix-4444-${shiftedB64}-benign-suffix`,
		];

		for (const sample of samples) {
			const bytes = ENCODER.encode(sample);
			// 1-byte chunks across the entire payload.
			const oneByteRes = await inspectStagedResponse(
				{
					headers: [["content-type", "text/plain"]],
					body: chunkStream(bytes, 1),
				},
				{
					scope: makeScope(),
					credentials: { token, webhookKey },
					recheckRelease: () => true,
				},
			);
			assertWithheldAndSanitized(oneByteRes, "secret_echo", [
				token,
				urlEncoded,
				shiftedB64,
			]);

			// Exact split right inside the canary.
			const mid = Math.floor(bytes.byteLength / 2);
			const splitRes = await inspectStagedResponse(
				{
					headers: [["content-type", "text/plain"]],
					body: splitAtIndex(bytes, mid),
				},
				{
					scope: makeScope(),
					credentials: { token, webhookKey },
					recheckRelease: () => true,
				},
			);
			assertWithheldAndSanitized(splitRes, "secret_echo", [
				token,
				urlEncoded,
				shiftedB64,
			]);
		}

		// Canary in the very last chunk after 50 benign chunks: verify zero partial
		// release and no recheck invocation.
		let yieldedChunks = 0;
		let recheckRuns = 0;
		async function* lateCanaryStream() {
			for (let i = 0; i < 50; i++) {
				yieldedChunks += 1;
				yield ENCODER.encode(`benign-chunk-${i}${String.fromCharCode(10)}`);
			}
			yieldedChunks += 1;
			yield ENCODER.encode(`trailing-${token}`);
		}
		const lateRes = await inspectStagedResponse(
			{
				headers: [["content-type", "text/plain"]],
				body: lateCanaryStream(),
			},
			{
				scope: makeScope(),
				credentials: { token },
				recheckRelease: () => {
					recheckRuns += 1;
					return true;
				},
			},
		);
		assertWithheldAndSanitized(lateRes, "secret_echo", [token, "benign-chunk"]);
		expect(yieldedChunks).toBe(51);
		expect(recheckRuns).toBe(0);
	});
});

describe("response-filter: compression, chained encodings, corrupt streams, and bombs", () => {
	test("decodes benign gzip, deflate, br, and chained gzip+br responses and catches compressed echoes", async () => {
		const { token, webhookKey } = makeSyntheticCanaries(6);
		const cleanText = "clean-compressed-payload-".repeat(40);
		const dirtyText = `prefix-${"safe ".repeat(30)}${token}-suffix`;

		const cleanBytes = ENCODER.encode(cleanText);
		const dirtyBytes = ENCODER.encode(dirtyText);

		const encodings: Array<{
			readonly header: string;
			readonly encode: (buf: Uint8Array) => Buffer;
		}> = [
			{ header: "identity", encode: (b) => Buffer.from(b) },
			{ header: "gzip", encode: (b) => gzipSync(b) },
			{ header: "deflate", encode: (b) => deflateSync(b) },
			{ header: "br", encode: (b) => brotliCompressSync(b) },
			{
				header: "gzip, br",
				encode: (b) => brotliCompressSync(gzipSync(b)),
			},
			{
				header: "identity, deflate",
				encode: (b) => deflateSync(b),
			},
		];

		for (const enc of encodings) {
			// Clean release, fed in tiny 5-byte chunks.
			const cleanWire = new Uint8Array(enc.encode(cleanBytes));
			const cleanRes = await inspectStagedResponse(
				{
					headers: [["content-encoding", enc.header]],
					body: chunkStream(cleanWire, 5),
				},
				{
					scope: makeScope(),
					credentials: { token, webhookKey },
					recheckRelease: () => true,
				},
			);
			expect(cleanRes.status, `clean ${enc.header}`).toBe("released");
			if (cleanRes.status !== "released") throw new Error("Expected released");
			expect(DECODER.decode(cleanRes.body)).toBe(cleanText);
			expect(cleanRes.inspection.wireBytes).toBe(cleanWire.byteLength);
			expect(cleanRes.inspection.decodedBytes).toBe(cleanBytes.byteLength);

			// Echo withheld, fed in 1-byte wire chunks.
			const dirtyWire = new Uint8Array(enc.encode(dirtyBytes));
			const dirtyRes = await inspectStagedResponse(
				{
					headers: [["content-encoding", enc.header]],
					body: chunkStream(dirtyWire, 1),
				},
				{
					scope: makeScope(),
					credentials: { token, webhookKey },
					recheckRelease: () => true,
				},
			);
			const withheld = assertWithheldAndSanitized(dirtyRes, "secret_echo", [
				token,
			]);
			expect(withheld.matchLocation, `dirty ${enc.header}`).toBe("body");
		}
	});

	test("fails closed on unsupported, malformed, or overly chained Content-Encoding", async () => {
		const { token } = makeSyntheticCanaries(7);
		const invalidHeaders = [
			"zstd",
			"compress",
			"lz4",
			"x-custom-enc",
			"",
			"   ",
			"gzip, ",
			", br",
			"gzip, deflate, br, gzip, deflate",
		];

		for (const headerVal of invalidHeaders) {
			const res = await inspectStagedResponse(
				{
					headers: [["content-encoding", headerVal]],
					body: ENCODER.encode("opaque bytes"),
				},
				{
					scope: makeScope(),
					credentials: { token },
					recheckRelease: () => true,
				},
			);
			assertWithheldAndSanitized(res, "unsupported_encoding", [
				headerVal.trim(),
				"opaque bytes",
			]);
		}
	});

	test("fails closed on empty, corrupt, or truncated gzip, deflate, and br streams", async () => {
		const { token } = makeSyntheticCanaries(8);
		const sample = ENCODER.encode(
			"valid text to compress and truncate ".repeat(20),
		);

		const gzFull = new Uint8Array(gzipSync(sample));
		const deflateFull = new Uint8Array(deflateSync(sample));
		const brFull = new Uint8Array(brotliCompressSync(sample));

		const brokenPayloads: Array<{
			readonly label: string;
			readonly encoding: string;
			readonly wire: Uint8Array;
		}> = [
			{ label: "empty gzip", encoding: "gzip", wire: new Uint8Array(0) },
			{ label: "empty deflate", encoding: "deflate", wire: new Uint8Array(0) },
			{ label: "empty br", encoding: "br", wire: new Uint8Array(0) },
			{
				label: "corrupt gzip",
				encoding: "gzip",
				wire: ENCODER.encode("not-a-gzip-stream"),
			},
			{
				label: "corrupt deflate",
				encoding: "deflate",
				wire: ENCODER.encode("not-a-deflate-stream"),
			},
			{
				label: "corrupt br",
				encoding: "br",
				wire: new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x00]),
			},
			{
				label: "truncated gzip",
				encoding: "gzip",
				wire: gzFull.subarray(0, 18),
			},
			{
				label: "truncated gzip minus 1 byte",
				encoding: "gzip",
				wire: gzFull.subarray(0, gzFull.byteLength - 1),
			},
			{
				label: "truncated deflate",
				encoding: "deflate",
				wire: deflateFull.subarray(0, 12),
			},
			{
				label: "truncated deflate minus 1 byte",
				encoding: "deflate",
				wire: deflateFull.subarray(0, deflateFull.byteLength - 1),
			},
			{
				label: "truncated br",
				encoding: "br",
				wire: brFull.subarray(0, 10),
			},
			{
				label: "truncated br minus 1 byte",
				encoding: "br",
				wire: brFull.subarray(0, brFull.byteLength - 1),
			},
			{
				label: "gzip with trailing garbage",
				encoding: "gzip",
				wire: new Uint8Array(Buffer.concat([gzFull, ENCODER.encode("junk")])),
			},
		];

		for (const item of brokenPayloads) {
			const res = await inspectStagedResponse(
				{
					headers: [["content-encoding", item.encoding]],
					body: item.wire,
				},
				{
					scope: makeScope(),
					credentials: { token },
					recheckRelease: () => true,
				},
			);
			assertWithheldAndSanitized(res, "decode_error", [token, "valid text"]);
		}
	});

	test("enforces header limits, wire/decoded size caps, and decompression bomb ratios", async () => {
		const { token } = makeSyntheticCanaries(9);

		// Header count overflow.
		const hdrCountRes = await inspectStagedResponse(
			{
				headers: [
					["x-1", "a"],
					["x-2", "b"],
					["x-3", "c"],
				],
				body: ENCODER.encode("ok"),
			},
			{
				scope: makeScope(),
				credentials: { token },
				limits: { maxHeaderCount: 2 },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(hdrCountRes, "size_limit_exceeded", ["ok"]);

		// Header byte overflow.
		const hdrBytesRes = await inspectStagedResponse(
			{
				headers: [["x-large", "a".repeat(200)]],
				body: ENCODER.encode("ok"),
			},
			{
				scope: makeScope(),
				credentials: { token },
				limits: { maxHeaderBytes: 100 },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(hdrBytesRes, "size_limit_exceeded", ["aaaa"]);

		// Identity body size cap overflow.
		const bodyCapRes = await inspectStagedResponse(
			{
				headers: [["content-type", "text/plain"]],
				body: chunkStream(new Uint8Array(256).fill(0x61), 32),
			},
			{
				scope: makeScope(),
				credentials: { token },
				limits: { maxWireBytes: 256, maxDecodedBytes: 128 },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(bodyCapRes, "size_limit_exceeded", ["aaaa"]);

		// Compressed wire bytes cap overflow.
		const incompressible = new Uint8Array(512);
		for (let i = 0; i < incompressible.byteLength; i++) {
			incompressible[i] = (i * 97 + 31) & 0xff;
		}
		const gzWire = new Uint8Array(gzipSync(incompressible));
		const wireCapRes = await inspectStagedResponse(
			{
				headers: [["content-encoding", "gzip"]],
				body: gzWire,
			},
			{
				scope: makeScope(),
				credentials: { token },
				limits: { maxWireBytes: Math.max(10, gzWire.byteLength - 20) },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(wireCapRes, "size_limit_exceeded", []);

		// Decompression bombs across gzip, deflate, br, and nested gzip+gzip.
		const bombPlain = new Uint8Array(256 * 1024).fill(0x41);
		const bombCases = [
			{ encoding: "gzip", wire: new Uint8Array(gzipSync(bombPlain)) },
			{ encoding: "deflate", wire: new Uint8Array(deflateSync(bombPlain)) },
			{ encoding: "br", wire: new Uint8Array(brotliCompressSync(bombPlain)) },
			{
				encoding: "gzip, gzip",
				wire: new Uint8Array(gzipSync(gzipSync(bombPlain))),
			},
		];

		for (const bomb of bombCases) {
			const bombRes = await inspectStagedResponse(
				{
					headers: [["content-encoding", bomb.encoding]],
					body: bomb.wire,
				},
				{
					scope: makeScope(),
					credentials: { token },
					limits: {
						maxWireBytes: 1024 * 1024,
						maxDecodedBytes: 1024 * 1024,
						maxDecompressionRatio: 20,
						decompressionRatioGraceBytes: 1024,
					},
					recheckRelease: () => true,
				},
			);
			assertWithheldAndSanitized(bombRes, "decompression_bomb", ["AAAA"]);
		}
	});
});

describe("response-filter: abort, incomplete inspection, recheck, rotation, and policies", () => {
	test("cancels mid-stream on AbortSignal (including stalled stream) and fails closed on stream error", async () => {
		const { token } = makeSyntheticCanaries(10);

		// Pre-aborted signal.
		const preAbort = new AbortController();
		preAbort.abort();
		const preRes = await inspectStagedResponse(
			{ headers: [], body: ENCODER.encode("never-read") },
			{
				scope: makeScope(),
				credentials: { token },
				signal: preAbort.signal,
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(preRes, "aborted", ["never-read"]);

		// Mid-stream abort on a stalled ReadableStream that would otherwise hang.
		const midAbort = new AbortController();
		let streamCancelled = false;
		let pulls = 0;
		const stalledStream = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulls += 1;
				if (pulls === 1) {
					controller.enqueue(ENCODER.encode("first-chunk-ok"));
					setTimeout(() => midAbort.abort(), 15);
					return;
				}
				// Stall indefinitely until cancelled.
				return new Promise<void>(() => {});
			},
			cancel() {
				streamCancelled = true;
			},
		});
		const midRes = await inspectStagedResponse(
			{ headers: [["content-type", "text/plain"]], body: stalledStream },
			{
				scope: makeScope(),
				credentials: { token },
				signal: midAbort.signal,
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(midRes, "aborted", ["first-chunk-ok"]);
		expect(streamCancelled).toBe(true);

		// Stream error mid-read -> incomplete_inspection.
		async function* failingStream() {
			yield ENCODER.encode("partial-clean-data");
			throw new Error(`upstream socket drop containing ${token}`);
		}
		const errRes = await inspectStagedResponse(
			{ headers: [], body: failingStream() },
			{
				scope: makeScope(),
				credentials: { token },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(errRes, "incomplete_inspection", [
			token,
			"partial-clean-data",
			"upstream socket drop",
		]);

		// Disposed reusable filter fails closed with aborted.
		const filter = createResponseFilter({
			scope: makeScope(),
			credentials: { token },
			recheckRelease: () => true,
		});
		filter.dispose();
		const afterDispose = await filter.inspect({
			headers: [],
			body: ENCODER.encode("benign"),
		});
		assertWithheldAndSanitized(afterDispose, "aborted", ["benign"]);
	});

	test("withholds clean staged bytes when recheckRelease denies, throws, aborts, or receipt fails", async () => {
		const { token } = makeSyntheticCanaries(11);
		const benignBody = "sensitive-clean-business-report-body";

		// 1. recheckRelease returns false.
		const deniedFalse = await inspectStagedResponse(
			{ headers: [["x-ok", "1"]], body: ENCODER.encode(benignBody) },
			{
				scope: makeScope(),
				credentials: { token },
				recheckRelease: async () => false,
			},
		);
		const r1 = assertWithheldAndSanitized(deniedFalse, "recheck_denied", [
			benignBody,
			token,
		]);
		expect(r1.inspection.completed).toBe(true);

		// 2. recheckRelease returns { allowed: false }.
		const deniedObj = await inspectStagedResponse(
			{ headers: [["x-ok", "1"]], body: ENCODER.encode(benignBody) },
			{
				scope: makeScope(),
				credentials: { token },
				recheckRelease: async () => ({ allowed: false }),
			},
		);
		assertWithheldAndSanitized(deniedObj, "recheck_denied", [benignBody]);

		// 3. recheckRelease throws an error containing sensitive details.
		const errored = await inspectStagedResponse(
			{ headers: [["x-ok", "1"]], body: ENCODER.encode(benignBody) },
			{
				scope: makeScope(),
				credentials: { token },
				recheckRelease: async () => {
					throw new Error(`authority store failed for ${token}`);
				},
			},
		);
		assertWithheldAndSanitized(errored, "recheck_error", [
			benignBody,
			token,
			"authority store failed",
		]);

		// 4. Signal aborts while inside recheckRelease.
		const ac = new AbortController();
		const abortedInRecheck = await inspectStagedResponse(
			{ headers: [["x-ok", "1"]], body: ENCODER.encode(benignBody) },
			{
				scope: makeScope(),
				credentials: { token },
				signal: ac.signal,
				recheckRelease: async () => {
					ac.abort();
					return true;
				},
			},
		);
		assertWithheldAndSanitized(abortedInRecheck, "aborted", [benignBody]);

		// 5. Receipt sink failure prevents release (fail closed).
		const receiptErr = await inspectStagedResponse(
			{ headers: [["x-ok", "1"]], body: ENCODER.encode(benignBody) },
			{
				scope: makeScope(),
				credentials: { token },
				recheckRelease: () => true,
				recordReceipt: () => {
					throw new Error("receipt sink unavailable");
				},
			},
		);
		assertWithheldAndSanitized(receiptErr, "receipt_error", [
			benignBody,
			"receipt sink unavailable",
		]);
	});

	test("detects both current and prior rotated grant credentials and isolates caller buffer mutations", async () => {
		const { token, rotatedToken, webhookKey, priorWebhookKey } =
			makeSyntheticCanaries(12);

		// SharedArrayBuffer-backed webhookKey mutated by caller right after filter creation.
		const sharedKey = new Uint8Array(new SharedArrayBuffer(32));
		sharedKey.set(webhookKey);

		const filter = createResponseFilter({
			scope: makeScope({ grantRevision: "grant-rev-4" }),
			credentials: { token, webhookKey: sharedKey },
			priorCredentials: [{ token: rotatedToken, webhookKey: priorWebhookKey }],
			recheckRelease: () => true,
		});
		// Mutate caller's shared buffer immediately; filter must retain its private copy.
		sharedKey.fill(0x99);

		try {
			const curTokenRes = await filter.inspect({
				headers: [],
				body: ENCODER.encode(`current=${token}`),
			});
			assertWithheldAndSanitized(curTokenRes, "secret_echo", [token]);

			const priorTokenRes = await filter.inspect({
				headers: [],
				body: ENCODER.encode(`prior=${encodeURIComponent(rotatedToken)}`),
			});
			assertWithheldAndSanitized(priorTokenRes, "secret_echo", [rotatedToken]);

			const curKeyB64 = Buffer.concat([
				new Uint8Array([0x11, 0x22]),
				webhookKey,
			]).toString("base64");
			const curKeyRes = await filter.inspect({
				headers: [],
				body: ENCODER.encode(`k=${curKeyB64}`),
			});
			assertWithheldAndSanitized(curKeyRes, "secret_echo", [curKeyB64]);

			const priorKeyB64Url = Buffer.concat([
				new Uint8Array([0x11]),
				priorWebhookKey,
			])
				.toString("base64")
				.replaceAll("+", "-")
				.replaceAll("/", "_")
				.replaceAll("=", "");
			const priorKeyRes = await filter.inspect({
				headers: [["x-prior", priorKeyB64Url]],
				body: ENCODER.encode("benign"),
			});
			assertWithheldAndSanitized(priorKeyRes, "secret_echo", [priorKeyB64Url]);

			// Clean response still releases.
			const cleanRes = await filter.inspect({
				headers: [["x-ok", "yes"]],
				body: ENCODER.encode("all clear"),
			});
			expect(cleanRes.status).toBe("released");
		} finally {
			filter.dispose();
		}
	});

	test("handles degenerate canary policies cleanly and fails closed on empty or invalid policy", async () => {
		const { token } = makeSyntheticCanaries(13);
		expect(DEFAULT_MIN_SECRET_BYTES).toBe(8);
		expect(ABSOLUTE_MIN_SECRET_BYTES).toBe(6);

		// Empty credentials -> fail closed.
		const emptyRes = await inspectStagedResponse(
			{ headers: [], body: ENCODER.encode("benign") },
			{
				scope: makeScope(),
				credentials: {},
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(emptyRes, "invalid_policy", ["benign"]);

		// All-zero wiped webhookKey only -> fail closed.
		const zeroKeyRes = await inspectStagedResponse(
			{ headers: [], body: ENCODER.encode("benign") },
			{
				scope: makeScope(),
				credentials: { webhookKey: new Uint8Array(32) },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(zeroKeyRes, "invalid_policy", ["benign"]);

		// Overly-short minSecretBytes threshold -> fail closed.
		const lowMinRes = await inspectStagedResponse(
			{ headers: [], body: ENCODER.encode("benign") },
			{
				scope: makeScope(),
				credentials: { token },
				minSecretBytes: ABSOLUTE_MIN_SECRET_BYTES - 1,
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(lowMinRes, "invalid_policy", ["benign"]);

		// Default ignore policy ignores empty/short extra needles while enforcing valid token.
		const ignoredRes = await inspectStagedResponse(
			{ headers: [], body: ENCODER.encode("contains ab and ok") },
			{
				scope: makeScope(),
				credentials: { token, extraSecrets: ["", "ab", "12345"] },
				recheckRelease: () => true,
			},
		);
		expect(ignoredRes.status).toBe("released");

		// Strict fail_closed policy rejects any degenerate secret.
		const strictRes = await inspectStagedResponse(
			{ headers: [], body: ENCODER.encode("benign") },
			{
				scope: makeScope(),
				credentials: { token, extraSecrets: ["short"] },
				degenerateSecretPolicy: "fail_closed",
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(strictRes, "invalid_policy", ["benign"]);
	});
});

describe("response-filter: private file staging, crash reopen, and effect/billing independence", () => {
	test("stages to private 0o600 temp file, detects tamper as integrity_mismatch, and leaves zero files on disk", async () => {
		const { token } = makeSyntheticCanaries(14);
		const stagingDir = await makeTempDir();
		const bodyText = "staged-to-disk-clean-body-payload";

		// 1. Clean release: verify 0o600 temp file exists during recheck and is removed after.
		let sawPrivateFileMode = false;
		const released = await inspectStagedResponse(
			{
				headers: [["content-type", "text/plain"]],
				body: chunkStream(ENCODER.encode(bodyText), 6),
			},
			{
				scope: makeScope(),
				credentials: { token },
				staging: { mode: "file", directory: stagingDir },
				recheckRelease: async () => {
					const files = await readdir(stagingDir);
					expect(files).toHaveLength(1);
					const info = await stat(join(stagingDir, files[0]));
					expect(info.mode & 0o777).toBe(0o600);
					sawPrivateFileMode = true;
					return true;
				},
			},
		);
		expect(sawPrivateFileMode).toBe(true);
		expect(released.status).toBe("released");
		if (released.status !== "released") throw new Error("Expected released");
		expect(DECODER.decode(released.body)).toBe(bodyText);
		expect(await readdir(stagingDir)).toEqual([]);

		// 2. Withheld on secret echo: zero staging files left on disk.
		const withheldEcho = await inspectStagedResponse(
			{
				headers: [],
				body: chunkStream(ENCODER.encode(`prefix-${token}`), 4),
			},
			{
				scope: makeScope(),
				credentials: { token },
				staging: { mode: "file", directory: stagingDir },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(withheldEcho, "secret_echo", [token]);
		expect(await readdir(stagingDir)).toEqual([]);

		// 3. Tampered staging file detected via SHA-256 integrity check before release.
		const tampered = await inspectStagedResponse(
			{
				headers: [["content-type", "text/plain"]],
				body: ENCODER.encode(bodyText),
			},
			{
				scope: makeScope(),
				credentials: { token },
				staging: { mode: "file", directory: stagingDir },
				recheckRelease: async () => {
					const files = await readdir(stagingDir);
					expect(files).toHaveLength(1);
					const stagePath = join(stagingDir, files[0]);
					const original = await readFile(stagePath);
					original[0] = original[0] ^ 0xff;
					await writeFile(stagePath, original);
					return true;
				},
			},
		);
		assertWithheldAndSanitized(tampered, "integrity_mismatch", [bodyText]);
		expect(await readdir(stagingDir)).toEqual([]);

		// 4. Denied recheck wipes and removes staging file.
		const denied = await inspectStagedResponse(
			{
				headers: [],
				body: ENCODER.encode(bodyText),
			},
			{
				scope: makeScope(),
				credentials: { token },
				staging: { mode: "file", directory: stagingDir },
				recheckRelease: () => false,
			},
		);
		assertWithheldAndSanitized(denied, "recheck_denied", [bodyText]);
		expect(await readdir(stagingDir)).toEqual([]);
	});

	test("reopenStagingDirectory cleans orphaned crash files without following symlinks or touching unrelated files", async () => {
		const { token } = makeSyntheticCanaries(15);
		const stagingDir = await makeTempDir();
		const externalDir = await makeTempDir();

		const orphanA = join(
			stagingDir,
			`${DEFAULT_STAGING_FILE_PREFIX}crash-a.stage`,
		);
		const orphanB = join(
			stagingDir,
			`${DEFAULT_STAGING_FILE_PREFIX}crash-b.stage`,
		);
		const unrelated = join(stagingDir, "keep-me.txt");
		const outsideTarget = join(externalDir, "outside.txt");
		const symlinkStage = join(
			stagingDir,
			`${DEFAULT_STAGING_FILE_PREFIX}link.stage`,
		);

		await writeFile(orphanA, `orphaned-${token}`);
		await chmod(orphanA, 0o600);
		await writeFile(orphanB, `second-${token}`);
		await writeFile(unrelated, "keep-unrelated-content");
		await writeFile(outsideTarget, "outside-must-survive");
		await symlink(outsideTarget, symlinkStage);

		const reopened = await reopenStagingDirectory(stagingDir);
		expect(reopened).toEqual({
			cleanedCount: 3,
			failedCount: 0,
			clean: true,
		});
		expect(JSON.stringify(reopened)).not.toContain(token);
		expect(await readdir(stagingDir)).toEqual(["keep-me.txt"]);
		expect(await readFile(unrelated, "utf8")).toBe("keep-unrelated-content");
		// Symlink target outside staging directory must NOT have been wiped or deleted.
		expect(await readFile(outsideTarget, "utf8")).toBe("outside-must-survive");

		// Fresh inspection after restart reopen succeeds cleanly.
		const afterRestart = await inspectStagedResponse(
			{
				headers: [["x-after-restart", "1"]],
				body: ENCODER.encode("post-restart-clean"),
			},
			{
				scope: makeScope(),
				credentials: { token },
				staging: { mode: "file", directory: stagingDir },
				recheckRelease: () => true,
			},
		);
		expect(afterRestart.status).toBe("released");
		expect(await readdir(stagingDir)).toEqual(["keep-me.txt"]);
	});

	test("keeps provider effect outcome and billing charge independent and never authorizes resubmission", async () => {
		const { token } = makeSyntheticCanaries(16);
		let providerInvocations = 0;
		const billingLedger: Array<{
			readonly operationId: string;
			readonly charged: number;
			readonly providerOutcome: string;
		}> = [];
		const releaseReceipts: ReleaseReceipt[] = [];

		async function executeSingleProviderCall(): Promise<{
			readonly headers: Array<[string, string]>;
			readonly body: Uint8Array;
			readonly providerEffect: ProviderEffectMeta;
		}> {
			providerInvocations += 1;
			const providerEffect: ProviderEffectMeta = {
				operationId: "op-billed-77",
				providerOutcome: "committed",
				externalReceiptId: "ext-rcpt-77",
				actualCost: 125,
			};
			billingLedger.push({
				operationId: "op-billed-77",
				charged: 125,
				providerOutcome: "committed",
			});
			return {
				headers: [["content-type", "application/json"]],
				body: ENCODER.encode(`{"status":"committed","echo":"${token}"}`),
				providerEffect,
			};
		}

		const rawResponse = await executeSingleProviderCall();
		const filtered = await inspectStagedResponse(rawResponse, {
			scope: makeScope({ operationId: "op-billed-77" }),
			credentials: { token },
			recheckRelease: () => true,
			recordReceipt: (receipt) => {
				releaseReceipts.push(receipt);
			},
		});

		const withheld = assertWithheldAndSanitized(filtered, "secret_echo", [
			token,
		]);
		expect(withheld.effectIndependent).toBe(true);
		expect(withheld.retryAuthorized).toBe(false);
		expect(withheld.providerEffect).toEqual({
			operationId: "op-billed-77",
			providerOutcome: "committed",
			externalReceiptId: "ext-rcpt-77",
			actualCost: 125,
		});
		// Adapter must NOT retry or reverse billing when response is withheld.
		expect(providerInvocations).toBe(1);
		expect(billingLedger).toEqual([
			{
				operationId: "op-billed-77",
				charged: 125,
				providerOutcome: "committed",
			},
		]);
		expect(releaseReceipts).toHaveLength(1);
		expect(releaseReceipts[0].providerEffect).toEqual(withheld.providerEffect);
		expect(releaseReceipts[0].retryAuthorized).toBe(false);
		expect(releaseReceipts[0].effectIndependent).toBe(true);
	});

	test("handles multi-header Content-Encoding, compressed decoded cap, compressed file abort, array credentials, and multibyte UTF-8 secrets", async () => {
		const { token, rotatedToken } = makeSyntheticCanaries(17);
		const utf8Token = "Caf\u00e9/Secret+Key=77";

		// 1. Multi-header Content-Encoding (gzip then br applied in order).
		const cleanMsg = "multi-header-chained-encoding-ok";
		const multiWire = new Uint8Array(
			brotliCompressSync(gzipSync(ENCODER.encode(cleanMsg))),
		);
		const multiRes = await inspectStagedResponse(
			{
				headers: [
					["content-encoding", "gzip"],
					["content-encoding", "br"],
				],
				body: chunkStream(multiWire, 3),
			},
			{
				scope: makeScope(),
				credentials: [{ token }, { token: rotatedToken }],
				recheckRelease: () => true,
			},
		);
		expect(multiRes.status).toBe("released");
		if (multiRes.status !== "released") throw new Error("Expected released");
		expect(DECODER.decode(multiRes.body)).toBe(cleanMsg);
		expect(multiRes.inspection.encodings).toEqual(["gzip", "br"]);

		// 2. Compressed non-bomb decoded size cap overflow -> size_limit_exceeded.
		const mediumPlain = new Uint8Array(1024);
		for (let i = 0; i < mediumPlain.byteLength; i++) {
			mediumPlain[i] = (i * 53 + 17) & 0xff;
		}
		const mediumGz = new Uint8Array(gzipSync(mediumPlain));
		const decodedCapRes = await inspectStagedResponse(
			{
				headers: [["content-encoding", "gzip"]],
				body: mediumGz,
			},
			{
				scope: makeScope(),
				credentials: { token },
				limits: {
					maxWireBytes: 4096,
					maxDecodedBytes: 512,
					maxDecompressionRatio: 50,
					decompressionRatioGraceBytes: 4096,
				},
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(decodedCapRes, "size_limit_exceeded", []);

		// 3. Mid-stream abort during compressed file-staged read cleans up disk completely.
		const stagingDir = await makeTempDir();
		const gzAbort = new AbortController();
		const gzData = new Uint8Array(
			gzipSync(ENCODER.encode("chunk-one-clean-data-".repeat(100))),
		);
		let part = 0;
		const slowGzStream = new ReadableStream<Uint8Array>({
			pull(controller) {
				part += 1;
				if (part === 1) {
					controller.enqueue(gzData.subarray(0, 40));
					setTimeout(() => gzAbort.abort(), 15);
					return;
				}
				return new Promise<void>(() => {});
			},
		});
		const gzAbortRes = await inspectStagedResponse(
			{
				headers: [["content-encoding", "gzip"]],
				body: slowGzStream,
			},
			{
				scope: makeScope(),
				credentials: { token },
				signal: gzAbort.signal,
				staging: { mode: "file", directory: stagingDir },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(gzAbortRes, "aborted", ["chunk-one-clean"]);
		expect(await readdir(stagingDir)).toEqual([]);

		// 4. Multibyte UTF-8 secret detected in literal, percent-encoded, and shifted Base64 forms.
		const utf8Forms = [
			`raw=${utf8Token}`,
			`url=${encodeURIComponent(utf8Token)}`,
			`b64=${Buffer.concat([
				ENCODER.encode("PQ"),
				ENCODER.encode(utf8Token),
			]).toString("base64")}`,
		];
		for (const sample of utf8Forms) {
			const res = await inspectStagedResponse(
				{
					headers: [["content-type", "text/plain"]],
					body: chunkStream(ENCODER.encode(sample), 1),
				},
				{
					scope: makeScope(),
					credentials: [{ token: utf8Token }],
					recheckRelease: () => true,
				},
			);
			assertWithheldAndSanitized(res, "secret_echo", [
				utf8Token,
				encodeURIComponent(utf8Token),
			]);
		}
	});
});

describe("response-filter: lifecycle, reader error, pre-copy cap, permission, and UTF-8 regressions", () => {
	test("concurrent filter.dispose() during FilePrivateStaging.open() and body completion returns response_withheld('aborted') without throwing", async () => {
		const { token } = makeSyntheticCanaries(18);
		const stagingDir = await makeTempDir();

		// 1. Dispose synchronously while FilePrivateStaging.open() is awaiting disk I/O.
		const fileFilter = createResponseFilter({
			scope: makeScope(),
			credentials: { token },
			staging: { mode: "file", directory: stagingDir },
			recheckRelease: () => true,
		});
		const fileInspectPromise = fileFilter.inspect({
			headers: [["content-type", "text/plain"]],
			body: ENCODER.encode("file-staged-dispose-race"),
		});
		fileFilter.dispose();
		const fileRaceRes = await fileInspectPromise;
		assertWithheldAndSanitized(fileRaceRes, "aborted", [
			token,
			"file-staged-dispose-race",
		]);
		expect(await readdir(stagingDir)).toEqual([]);

		// 2. Dispose right as the final chunk yields and inspectAndStageBody() completes.
		const completionFilter = createResponseFilter({
			scope: makeScope(),
			credentials: { token },
			recheckRelease: () => true,
		});
		async function* disposeOnFinishStream() {
			yield ENCODER.encode("clean-before-dispose");
			queueMicrotask(() => completionFilter.dispose());
		}
		const completionRes = await completionFilter.inspect({
			headers: [["x-test", "1"]],
			body: disposeOnFinishStream(),
		});
		assertWithheldAndSanitized(completionRes, "aborted", [
			token,
			"clean-before-dispose",
		]);

		// 3. Multiple concurrent in-flight inspections resolve cleanly as aborted when disposed.
		const multiFilter = createResponseFilter({
			scope: makeScope(),
			credentials: { token },
			staging: { mode: "file", directory: stagingDir },
			recheckRelease: () => true,
		});
		const makeDelayedBody = (label: string) =>
			new ReadableStream<Uint8Array>({
				async pull(controller) {
					controller.enqueue(ENCODER.encode(`chunk-${label}`));
					await new Promise((resolve) => setTimeout(resolve, 25));
					controller.close();
				},
			});
		const p1 = multiFilter.inspect({
			headers: [],
			body: makeDelayedBody("a"),
		});
		const p2 = multiFilter.inspect({
			headers: [],
			body: makeDelayedBody("b"),
		});
		setTimeout(() => multiFilter.dispose(), 5);
		const [r1, r2] = await Promise.all([p1, p2]);
		assertWithheldAndSanitized(r1, "aborted", ["chunk-a", token]);
		assertWithheldAndSanitized(r2, "aborted", ["chunk-b", token]);
		expect(await readdir(stagingDir)).toEqual([]);

		// Subsequent call after all in-flight calls drained also fails closed cleanly.
		const postDrain = await multiFilter.inspect({
			headers: [],
			body: ENCODER.encode("after-drain"),
		});
		assertWithheldAndSanitized(postDrain, "aborted", ["after-drain", token]);
	});

	test("locked ReadableStream, throwing AsyncIterable, and throwing input getters return response_withheld('incomplete_inspection') without rejecting", async () => {
		const { token } = makeSyntheticCanaries(19);

		// 1. Pre-locked ReadableStream (getReader() throws TypeError).
		const lockedStream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(ENCODER.encode("locked-payload"));
				controller.close();
			},
		});
		const heldReader = lockedStream.getReader();
		try {
			const lockedRes = await inspectStagedResponse(
				{
					headers: [["content-type", "text/plain"]],
					body: lockedStream,
				},
				{
					scope: makeScope(),
					credentials: { token },
					recheckRelease: () => true,
				},
			);
			assertWithheldAndSanitized(lockedRes, "incomplete_inspection", [
				token,
				"locked-payload",
				"locked",
			]);
		} finally {
			await heldReader.cancel().catch(() => {});
			heldReader.releaseLock();
		}

		// 2. AsyncIterable whose [Symbol.asyncIterator]() throws synchronously.
		const throwingIterable: AsyncIterable<Uint8Array> = {
			[Symbol.asyncIterator]() {
				throw new Error(`iterator init failed for ${token}`);
			},
		};
		const iterRes = await inspectStagedResponse(
			{
				headers: [["content-type", "text/plain"]],
				body: throwingIterable,
			},
			{
				scope: makeScope(),
				credentials: { token },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(iterRes, "incomplete_inspection", [
			token,
			"iterator init failed",
		]);

		// 3. Hostile input with throwing body getter fails closed without uncaught throw.
		const hostileInput = {
			headers: [["content-type", "text/plain"]] as Array<[string, string]>,
			get body(): Uint8Array {
				throw new Error(`body getter blew up with ${token}`);
			},
		};
		const getterRes = await inspectStagedResponse(hostileInput, {
			scope: makeScope(),
			credentials: { token },
			recheckRelease: () => true,
		});
		assertWithheldAndSanitized(getterRes, "incomplete_inspection", [
			token,
			"body getter blew up",
		]);
	});

	test("rejects oversized Uint8Array and ArrayBuffer bodies before copying or creating staging files", async () => {
		const { token } = makeSyntheticCanaries(20);
		const stagingDir = await makeTempDir();

		const oversizedU8 = new Uint8Array(4096).fill(0x42);
		const u8Res = await inspectStagedResponse(
			{
				headers: [["content-type", "application/octet-stream"]],
				body: oversizedU8,
			},
			{
				scope: makeScope(),
				credentials: { token },
				limits: { maxWireBytes: 1024, maxDecodedBytes: 1024 },
				staging: { mode: "file", directory: stagingDir },
				recheckRelease: () => true,
			},
		);
		const withheldU8 = assertWithheldAndSanitized(
			u8Res,
			"size_limit_exceeded",
			["BBBB", token],
		);
		expect(withheldU8.inspection.wireBytes).toBe(4096);
		expect(withheldU8.inspection.decodedBytes).toBe(0);
		expect(await readdir(stagingDir)).toEqual([]);

		const oversizedAb = new ArrayBuffer(2048);
		new Uint8Array(oversizedAb).fill(0x43);
		const abRes = await inspectStagedResponse(
			{
				headers: [["content-type", "application/octet-stream"]],
				body: oversizedAb,
			},
			{
				scope: makeScope(),
				credentials: { token },
				limits: { maxWireBytes: 512, maxDecodedBytes: 512 },
				staging: { mode: "file", directory: stagingDir },
				recheckRelease: () => true,
			},
		);
		const withheldAb = assertWithheldAndSanitized(
			abRes,
			"size_limit_exceeded",
			["CCCC", token],
		);
		expect(withheldAb.inspection.wireBytes).toBe(2048);
		expect(withheldAb.inspection.decodedBytes).toBe(0);
		expect(await readdir(stagingDir)).toEqual([]);

		// In-bounds ArrayBuffer releases cleanly.
		const cleanAb = ENCODER.encode("arraybuffer-clean-ok").buffer.slice(0);
		const cleanRes = await inspectStagedResponse(
			{
				headers: [["content-type", "text/plain"]],
				body: cleanAb,
			},
			{
				scope: makeScope(),
				credentials: { token },
				recheckRelease: () => true,
			},
		);
		expect(cleanRes.status).toBe("released");
		if (cleanRes.status !== "released") throw new Error("Expected released");
		expect(DECODER.decode(cleanRes.body)).toBe("arraybuffer-clean-ok");
	});

	test("tightens pre-existing overly-permissive staging directories to 0o700 and refuses symlink staging directories", async () => {
		const { token } = makeSyntheticCanaries(21);
		const baseDir = await makeTempDir();
		const permissiveDir = join(baseDir, "loose-stage");
		const reopenLooseDir = join(baseDir, "reopen-loose");
		const realTargetDir = join(baseDir, "real-target");
		const symlinkDir = join(baseDir, "symlink-stage");

		await writeFile(join(baseDir, "marker.txt"), "ok");
		await mkdir(permissiveDir, { mode: 0o755 });
		await chmod(permissiveDir, 0o755);
		await mkdir(reopenLooseDir, { mode: 0o755 });
		await chmod(reopenLooseDir, 0o755);
		await mkdir(realTargetDir, { mode: 0o700 });
		await symlink(realTargetDir, symlinkDir);

		// 1. inspectStagedResponse tightens 0o755 staging directory to 0o700.
		const cleanRes = await inspectStagedResponse(
			{
				headers: [["content-type", "text/plain"]],
				body: ENCODER.encode("tightened-dir-ok"),
			},
			{
				scope: makeScope(),
				credentials: { token },
				staging: { mode: "file", directory: permissiveDir },
				recheckRelease: () => true,
			},
		);
		expect(cleanRes.status).toBe("released");
		const tightenedInfo = await stat(permissiveDir);
		expect(tightenedInfo.mode & 0o777).toBe(0o700);
		expect(await readdir(permissiveDir)).toEqual([]);

		// 2. reopenStagingDirectory tightens 0o755 directory to 0o700 and cleans orphans via fd stat.
		const orphanPath = join(
			reopenLooseDir,
			`${DEFAULT_STAGING_FILE_PREFIX}fd-stat.stage`,
		);
		await writeFile(orphanPath, `orphan-secret-${token}`);
		const reopenRes = await reopenStagingDirectory(reopenLooseDir);
		expect(reopenRes).toEqual({
			cleanedCount: 1,
			failedCount: 0,
			clean: true,
		});
		const reopenDirInfo = await stat(reopenLooseDir);
		expect(reopenDirInfo.mode & 0o777).toBe(0o700);
		expect(await readdir(reopenLooseDir)).toEqual([]);

		// 3. Symlink staging directory fails closed on both inspect and reopen.
		const symInspect = await inspectStagedResponse(
			{
				headers: [],
				body: ENCODER.encode("must-not-stage"),
			},
			{
				scope: makeScope(),
				credentials: { token },
				staging: { mode: "file", directory: symlinkDir },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(symInspect, "staging_error", ["must-not-stage"]);

		const symReopen = await reopenStagingDirectory(symlinkDir);
		expect(symReopen).toEqual({
			cleanedCount: 0,
			failedCount: 1,
			clean: false,
		});
	});

	test("compressed multi-chunk writeChain failure cleans up disk cleanly without leaking bytes", async () => {
		const { token } = makeSyntheticCanaries(22);
		const stagingDir = await makeTempDir();
		// Multi-chunk gzip payload (> 48 KiB decoded -> multiple 16 KiB zlib output chunks)
		// with secret echo in the second half so queued writeChain chunks see failure.
		const largeDirty = `${"safe-block-".repeat(2500)}${token}${"tail-block-".repeat(1500)}`;
		const gzWire = new Uint8Array(gzipSync(ENCODER.encode(largeDirty)));

		const res = await inspectStagedResponse(
			{
				headers: [["content-encoding", "gzip"]],
				body: chunkStream(gzWire, 64),
			},
			{
				scope: makeScope(),
				credentials: { token },
				limits: {
					maxWireBytes: 1024 * 1024,
					maxDecodedBytes: 1024 * 1024,
					maxDecompressionRatio: 200,
				},
				staging: { mode: "file", directory: stagingDir },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(res, "secret_echo", [token, "safe-block"]);
		expect(await readdir(stagingDir)).toEqual([]);
	});

	test("detects non-ASCII UTF-8 Unicode case-folded echoes (literal, mixed-case, header, and percent-encoded) across 1-byte chunks", async () => {
		const utf8Token = "Caf\u00e9/Secret+Key=77";
		const upperEcho = "CAF\u00c9/SECRET+KEY=77";
		const mixedEcho = "caf\u00c9/SeCrEt+kEy=77";
		const pctUpperEcho = encodeURIComponent(upperEcho);
		const pctDoubleUpperEcho = encodeURIComponent(pctUpperEcho);

		for (const [label, sample, expectedRep] of [
			["uppercase non-ASCII body", `echo=${upperEcho}`, "case_folded"],
			["mixed-case non-ASCII body", `echo=${mixedEcho}`, "case_folded"],
			[
				"percent-encoded uppercase non-ASCII",
				`q=${pctUpperEcho}`,
				"url_encoded",
			],
			[
				"double percent-encoded uppercase non-ASCII",
				`q=${pctDoubleUpperEcho}`,
				"url_encoded",
			],
		] as const) {
			const res = await inspectStagedResponse(
				{
					headers: [["content-type", "text/plain; charset=utf-8"]],
					body: chunkStream(ENCODER.encode(sample), 1),
				},
				{
					scope: makeScope(),
					credentials: { token: utf8Token },
					recheckRelease: () => true,
				},
			);
			const withheld = assertWithheldAndSanitized(res, "secret_echo", [
				utf8Token,
				upperEcho,
				mixedEcho,
				pctUpperEcho,
			]);
			expect(withheld.matchLocation, label).toBe("body");
			expect(withheld.matchRepresentation, label).toBe(expectedRep);
		}

		// Uppercase non-ASCII echoed in header value.
		const hdrRes = await inspectStagedResponse(
			{
				headers: [["x-utf8-echo", `val=${upperEcho}`]],
				body: ENCODER.encode("benign"),
			},
			{
				scope: makeScope(),
				credentials: { token: utf8Token },
				recheckRelease: () => true,
			},
		);
		const withheldHdr = assertWithheldAndSanitized(hdrRes, "secret_echo", [
			utf8Token,
			upperEcho,
		]);
		expect(withheldHdr.matchLocation).toBe("header_value");
		expect(withheldHdr.matchRepresentation).toBe("case_folded");
	});

	test("handles invalid/throwing AbortSignal inputs, large maxDecodedBytes clamping, decoded header stripping vs wireHeaders, Greek sigma case folding, and ResponseWithheldError", async () => {
		const { token } = makeSyntheticCanaries(23);

		// 1. Non-AbortSignal options.signal fails closed without throwing TypeError.
		const badOptSignal = await inspectStagedResponse(
			{ headers: [], body: ENCODER.encode("benign") },
			{
				scope: makeScope(),
				credentials: { token },
				signal: {} as unknown as AbortSignal,
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(badOptSignal, "invalid_policy", ["benign"]);

		// 2. Non-AbortSignal and throwing getter on overrides.signal fail closed without throwing.
		const reusable = createResponseFilter({
			scope: makeScope(),
			credentials: { token },
			recheckRelease: () => true,
		});
		try {
			const badOverride = await reusable.inspect(
				{ headers: [], body: ENCODER.encode("benign") },
				{ signal: "not-a-signal" as unknown as AbortSignal },
			);
			assertWithheldAndSanitized(badOverride, "invalid_policy", ["benign"]);

			const throwingOverride = await reusable.inspect(
				{ headers: [], body: ENCODER.encode("benign") },
				{
					get signal(): AbortSignal {
						throw new Error(`signal getter blew up for ${token}`);
					},
				},
			);
			assertWithheldAndSanitized(throwingOverride, "invalid_policy", [
				"benign",
				token,
				"signal getter blew up",
			]);
		} finally {
			reusable.dispose();
		}

		// 3. Very large maxDecodedBytes clamps safely for node:zlib and decodes cleanly,
		// stripping content-encoding and stale content-length from released headers while preserving wireHeaders.
		const plainText = JSON.stringify({ ok: true, msg: "clamped-zlib-clean" });
		const gzBytes = new Uint8Array(gzipSync(ENCODER.encode(plainText)));
		const clampedRes = await inspectStagedResponse(
			{
				headers: [
					["content-type", "application/json"],
					["content-encoding", "gzip"],
					["content-length", String(gzBytes.byteLength)],
					["x-keep", "yes"],
				],
				body: gzBytes,
			},
			{
				scope: makeScope(),
				credentials: { token },
				limits: { maxDecodedBytes: Number.MAX_SAFE_INTEGER },
				recheckRelease: () => true,
			},
		);
		expect(clampedRes.status).toBe("released");
		if (clampedRes.status !== "released") throw new Error("Expected released");
		expect(DECODER.decode(clampedRes.body)).toBe(plainText);
		expect(clampedRes.headers).toEqual([
			["content-type", "application/json"],
			["x-keep", "yes"],
		]);
		expect(clampedRes.wireHeaders).toEqual([
			["content-type", "application/json"],
			["content-encoding", "gzip"],
			["content-length", String(gzBytes.byteLength)],
			["x-keep", "yes"],
		]);

		// 4. Context-free Greek sigma case folding (Σ / σ / ς) across 1-byte chunks and surrounding text.
		const greekToken = "\u039f\u0394\u03a5\u03a3\u03a3\u0395\u03a5\u03a3-77"; // ΟΔΥΣΣΕΥΣ-77
		const greekFinalSigma =
			"\u03bf\u03b4\u03c5\u03c3\u03c3\u03b5\u03c5\u03c2-77"; // οδυσσευς-77
		const greekMedialSigma =
			"\u03bf\u03b4\u03c5\u03c3\u03c3\u03b5\u03c5\u03c3-77"; // οδυσσευσ-77
		for (const sample of [
			`pre${greekFinalSigma}post`,
			`pre${greekMedialSigma}post`,
			`pre${greekToken}post`,
		]) {
			const res = await inspectStagedResponse(
				{
					headers: [["content-type", "text/plain; charset=utf-8"]],
					body: chunkStream(ENCODER.encode(sample), 1),
				},
				{
					scope: makeScope(),
					credentials: { token: greekToken },
					recheckRelease: () => true,
				},
			);
			const withheld = assertWithheldAndSanitized(res, "secret_echo", [
				greekToken,
				greekFinalSigma,
				greekMedialSigma,
			]);
			expect(withheld.matchLocation).toBe("body");
		}
		// Reverse direction: token authored with final sigma (ς), echoed uppercase (Σ) inside a word.
		const reverseGreek = await inspectStagedResponse(
			{
				headers: [["content-type", "text/plain; charset=utf-8"]],
				body: chunkStream(ENCODER.encode(`wrap${greekToken}wrap`), 1),
			},
			{
				scope: makeScope(),
				credentials: { token: greekFinalSigma },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(reverseGreek, "secret_echo", [
			greekToken,
			greekFinalSigma,
		]);

		// 5. ResponseWithheldError preserves typed fields and never leaks secret bytes.
		const withheldSample = await inspectStagedResponse(
			{ headers: [], body: ENCODER.encode(`leak=${token}`) },
			{
				scope: makeScope(),
				credentials: { token },
				recheckRelease: () => true,
			},
		);
		if (withheldSample.status !== "response_withheld") {
			throw new Error("Expected response_withheld");
		}
		const err = new ResponseWithheldError(withheldSample);
		expect(err).toBeInstanceOf(Error);
		expect(err.name).toBe("ResponseWithheldError");
		expect(err.status).toBe("response_withheld");
		expect(err.reason).toBe("secret_echo");
		expect(err.effectIndependent).toBe(true);
		expect(err.retryAuthorized).toBe(false);
		expect(err.withheld).toBe(withheldSample);
		expect(err.message).not.toContain(token);
		expect(JSON.stringify(err)).not.toContain(token);
	});

	test("cancels unlocked input ReadableStream on early-return withholds and withholds if revoked during async recordReceipt", async () => {
		const { token } = makeSyntheticCanaries(24);

		function trackedStream() {
			let cancelled = false;
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.enqueue(ENCODER.encode("unconsumed-body"));
				},
				cancel() {
					cancelled = true;
				},
			});
			return { stream, wasCancelled: () => cancelled };
		}

		// 1. Early invalid_policy return cancels input ReadableStream.
		const s1 = trackedStream();
		const r1 = await inspectStagedResponse(
			{ headers: [], body: s1.stream },
			{
				scope: makeScope(),
				credentials: {},
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(r1, "invalid_policy", ["unconsumed-body"]);
		expect(s1.wasCancelled()).toBe(true);

		// 2. Early pre-aborted signal return cancels input ReadableStream.
		const s2 = trackedStream();
		const preAborted = new AbortController();
		preAborted.abort();
		const r2 = await inspectStagedResponse(
			{ headers: [], body: s2.stream },
			{
				scope: makeScope(),
				credentials: { token },
				signal: preAborted.signal,
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(r2, "aborted", ["unconsumed-body"]);
		expect(s2.wasCancelled()).toBe(true);

		// 3. Early disposed-filter and invalid override signal returns cancel input ReadableStream.
		const s3 = trackedStream();
		const reusable = createResponseFilter({
			scope: makeScope(),
			credentials: { token },
			recheckRelease: () => true,
		});
		const r3 = await reusable.inspect(
			{ headers: [], body: s3.stream },
			{ signal: {} as unknown as AbortSignal },
		);
		assertWithheldAndSanitized(r3, "invalid_policy", ["unconsumed-body"]);
		expect(s3.wasCancelled()).toBe(true);

		reusable.dispose();
		const s4 = trackedStream();
		const r4 = await reusable.inspect({ headers: [], body: s4.stream });
		assertWithheldAndSanitized(r4, "aborted", ["unconsumed-body"]);
		expect(s4.wasCancelled()).toBe(true);

		// 4. Revocation racing inside async recordReceipt prevents release and delivers superseding response_withheld receipt.
		const raceReceipts: ReleaseReceipt[] = [];
		const raceAbort = new AbortController();
		const raceRes = await inspectStagedResponse(
			{
				headers: [["content-type", "text/plain"]],
				body: ENCODER.encode("race-clean-body"),
			},
			{
				scope: makeScope(),
				credentials: { token },
				signal: raceAbort.signal,
				recheckRelease: () => true,
				recordReceipt: async (receipt) => {
					raceReceipts.push(receipt);
					if (receipt.status === "released") {
						raceAbort.abort();
					}
				},
			},
		);
		assertWithheldAndSanitized(raceRes, "aborted", ["race-clean-body"]);
		expect(raceReceipts).toHaveLength(2);
		expect(raceReceipts[0].status).toBe("released");
		expect(raceReceipts[1].status).toBe("response_withheld");
		expect(raceReceipts[1].reason).toBe("aborted");

		// 5. Stalled chunked compressed streams resolve promptly with root failure reason (secret_echo / decode_error) and cancel reader.
		const dirtyGz = new Uint8Array(
			gzipSync(ENCODER.encode(`first-chunk-${token}-${"pad".repeat(200)}`)),
		);
		let echoStreamCancelled = false;
		let echoPulls = 0;
		const stalledEchoGz = new ReadableStream<Uint8Array>({
			pull(controller) {
				echoPulls += 1;
				if (echoPulls === 1) {
					controller.enqueue(dirtyGz);
					return;
				}
				// Stall indefinitely if fail() does not abort readNextWithAbort.
				return new Promise<void>(() => {});
			},
			cancel() {
				echoStreamCancelled = true;
			},
		});
		const stalledEchoRes = await inspectStagedResponse(
			{
				headers: [["content-encoding", "gzip"]],
				body: stalledEchoGz,
			},
			{
				scope: makeScope(),
				credentials: { token },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(stalledEchoRes, "secret_echo", [token]);
		expect(echoStreamCancelled).toBe(true);

		let corruptStreamCancelled = false;
		let corruptPulls = 0;
		const stalledCorruptGz = new ReadableStream<Uint8Array>({
			pull(controller) {
				corruptPulls += 1;
				if (corruptPulls === 1) {
					controller.enqueue(ENCODER.encode("not-valid-gzip-header-bytes"));
					return;
				}
				return new Promise<void>(() => {});
			},
			cancel() {
				corruptStreamCancelled = true;
			},
		});
		const stalledCorruptRes = await inspectStagedResponse(
			{
				headers: [["content-encoding", "gzip"]],
				body: stalledCorruptGz,
			},
			{
				scope: makeScope(),
				credentials: { token },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(stalledCorruptRes, "decode_error", [token]);
		expect(corruptStreamCancelled).toBe(true);

		// 6. Chained Content-Encoding (gzip, br) whose outer br stage decompresses to 0 bytes fails closed with decode_error.
		const emptyInnerChained = new Uint8Array(
			brotliCompressSync(new Uint8Array(0)),
		);
		expect(emptyInnerChained.byteLength).toBeGreaterThan(0);
		const emptyInnerRes = await inspectStagedResponse(
			{
				headers: [["content-encoding", "gzip, br"]],
				body: emptyInnerChained,
			},
			{
				scope: makeScope(),
				credentials: { token },
				recheckRelease: () => true,
			},
		);
		assertWithheldAndSanitized(emptyInnerRes, "decode_error", [token]);
	});
});
