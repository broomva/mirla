import {
	createHash,
	createHmac,
	randomUUID,
	timingSafeEqual,
} from "node:crypto";

export const CONTROL_PROTOCOL_VERSION = "mirla.worker-control.v1";
export const MAX_CLOCK_SKEW_MS = 30_000;
export const MAX_BODY_BYTES = 32_768;
export const MAX_RETRY_ATTEMPTS = 1;

export function sha256Hex(value) {
	return createHash("sha256").update(value).digest("hex");
}

export function canonicalSigningPayload({
	method,
	path,
	timestamp,
	nonce,
	caller,
	body,
}) {
	return [
		CONTROL_PROTOCOL_VERSION,
		method.toUpperCase(),
		path,
		String(timestamp),
		nonce,
		caller,
		sha256Hex(body),
	].join("\n");
}

export function signControlRequest({
	secret,
	method,
	path,
	caller,
	body,
	timestamp = Date.now(),
	nonce = randomUUID(),
}) {
	const canonical = canonicalSigningPayload({
		method,
		path,
		timestamp,
		nonce,
		caller,
		body,
	});
	const digest = createHmac("sha256", secret).update(canonical).digest("hex");
	return {
		"content-type": "application/json",
		"x-mirla-protocol": CONTROL_PROTOCOL_VERSION,
		"x-mirla-caller": caller,
		"x-mirla-timestamp": String(timestamp),
		"x-mirla-nonce": nonce,
		"x-mirla-signature": `hmac-sha256=${digest}`,
	};
}

export function assertLoopbackUrl(rawUrl) {
	const parsed = new URL(rawUrl);
	if (parsed.protocol !== "http:") {
		throw new Error(`Expected loopback http URL, received ${parsed.protocol}`);
	}
	if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
		throw new Error(
			`Refusing non-loopback control URL host: ${parsed.hostname}`,
		);
	}
	return parsed;
}

export function createReplayGuard(ttlMs = MAX_CLOCK_SKEW_MS * 2) {
	const seen = new Map();
	return {
		consume(nonce, now = Date.now()) {
			for (const [key, expiresAt] of seen) {
				if (expiresAt < now) seen.delete(key);
			}
			if (seen.has(nonce)) return false;
			seen.set(nonce, now + ttlMs);
			return true;
		},
	};
}

export function verifyControlRequest({
	secret,
	allowedCallers,
	replayGuard,
	method,
	path,
	headers,
	body,
	now = Date.now(),
}) {
	const getHeader = (name) =>
		typeof headers.get === "function"
			? headers.get(name)
			: headers[name.toLowerCase()];

	const protocol = getHeader("x-mirla-protocol");
	if (protocol !== CONTROL_PROTOCOL_VERSION) {
		return { ok: false, status: 400, code: "protocol_mismatch" };
	}

	const caller = getHeader("x-mirla-caller");
	if (!caller || !allowedCallers.has(caller)) {
		return { ok: false, status: 401, code: "unknown_caller" };
	}

	const rawTimestamp = getHeader("x-mirla-timestamp");
	if (
		typeof rawTimestamp !== "string" ||
		!/^(0|[1-9][0-9]*)$/.test(rawTimestamp)
	)
		return { ok: false, status: 401, code: "invalid_timestamp" };
	const timestamp = Number(rawTimestamp);
	if (
		!Number.isSafeInteger(timestamp) ||
		Math.abs(now - timestamp) > MAX_CLOCK_SKEW_MS
	) {
		return { ok: false, status: 401, code: "stale_timestamp" };
	}

	const nonce = getHeader("x-mirla-nonce");
	if (!nonce || nonce.length < 8 || nonce.length > 128) {
		return { ok: false, status: 401, code: "invalid_nonce" };
	}

	const signatureHeader = getHeader("x-mirla-signature");
	if (!signatureHeader?.startsWith("hmac-sha256=")) {
		return { ok: false, status: 401, code: "missing_signature" };
	}

	const providedHex = signatureHeader.slice("hmac-sha256=".length);
	const expectedHex = createHmac("sha256", secret)
		.update(
			canonicalSigningPayload({
				method,
				path,
				timestamp,
				nonce,
				caller,
				body,
			}),
		)
		.digest("hex");

	const providedBuf = Buffer.from(providedHex, "utf8");
	const expectedBuf = Buffer.from(expectedHex, "utf8");
	if (
		providedBuf.length !== expectedBuf.length ||
		!timingSafeEqual(providedBuf, expectedBuf)
	) {
		return { ok: false, status: 401, code: "invalid_signature" };
	}

	if (!replayGuard.consume(nonce, now)) {
		return { ok: false, status: 401, code: "replayed_nonce" };
	}

	return { ok: true, caller, timestamp, nonce };
}

export async function callControlEndpoint({
	baseUrl,
	secret,
	caller,
	path,
	payload,
	signal,
}) {
	const url = assertLoopbackUrl(new URL(path, assertLoopbackUrl(baseUrl)));
	const body = JSON.stringify(payload ?? {});
	const headers = signControlRequest({
		secret,
		method: "POST",
		path: url.pathname,
		caller,
		body,
	});
	const response = await fetch(url, {
		redirect: "error",
		method: "POST",
		headers,
		body,
		signal,
	});
	const data = await response.json();
	return { status: response.status, ok: response.ok, data };
}

export function createSyntheticJwt({
	secret,
	subject,
	principalType = "user",
	allowAgentInfo = false,
	issuer = "mirla-compat",
	audience = "mirla-eve-compat",
	ttlSeconds = 3600,
}) {
	const nowSec = Math.floor(Date.now() / 1000);
	const header = Buffer.from(
		JSON.stringify({ alg: "HS256", typ: "JWT" }),
	).toString("base64url");
	const payload = Buffer.from(
		JSON.stringify({
			iss: issuer,
			aud: audience,
			sub: subject,
			principalType,
			allowAgentInfo,
			iat: nowSec,
			exp: nowSec + ttlSeconds,
		}),
	).toString("base64url");
	const signingInput = `${header}.${payload}`;
	const signature = createHmac("sha256", secret)
		.update(signingInput)
		.digest("base64url");
	return `${signingInput}.${signature}`;
}
