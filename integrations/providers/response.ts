import { AccessDenied } from "../../packages/capabilities/broker/connection";

export function requireValid(value: unknown): asserts value {
	if (!value) throw Error("Invalid provider response");
}

// Byte limits alone cannot bound a stream of empty chunks.
export const maxEmptyChunks = 32;

export async function json(response: Response, parse = JSON.parse) {
	const type = response.headers
		.get("content-type")
		?.split(";")[0]
		.trim()
		.toLowerCase();
	if (
		response.status !== 200 ||
		response.redirected ||
		type !== "application/json" ||
		!response.body
	) {
		void response.body?.cancel().catch(() => {});
		if (response.status === 401 || response.status === 403)
			throw new AccessDenied();
		throw Error("Invalid provider response");
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf8", { fatal: true });
	let body = "",
		size = 0,
		empty = 0;
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			if (!chunk.value.byteLength) requireValid(++empty <= maxEmptyChunks);
			size += chunk.value.byteLength;
			requireValid(size <= 1_048_576);
			body += decoder.decode(chunk.value, { stream: true });
		}
		return parse(body + decoder.decode());
	} finally {
		await reader.cancel();
	}
}
