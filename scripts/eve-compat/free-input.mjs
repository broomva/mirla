import { Buffer } from "node:buffer";

const limit = 512;

export function validMessage(value) {
	return (
		typeof value === "string" &&
		value.isWellFormed() &&
		value.trim().length > 0 &&
		Buffer.byteLength(value) <= limit &&
		!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
	);
}

// Read raw stdin bytes. Decoding each complete frame catches malformed UTF-8
// even when an input chunk splits a character or the CRLF delimiter.
export async function* messages(stream) {
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	const line = Buffer.alloc(limit + 1);
	let length = 0;
	let count = 0;
	function finish() {
		let text;
		try {
			text = decoder.decode(line.subarray(0, length));
		} catch {
			throw Error("Invalid synthetic message");
		}
		if (!validMessage(text)) throw Error("Invalid synthetic message");
		length = 0;
		return text;
	}
	for await (const chunk of stream) {
		if (!(chunk instanceof Uint8Array)) throw Error("Expected byte input");
		for (const byte of chunk) {
			if (byte === 10) {
				if (length && line[length - 1] === 13) length--;
				yield finish();
				if (++count === 6) return;
			} else {
				if (length >= limit && !(length === limit && byte === 13))
					throw Error("Invalid synthetic message");
				line[length++] = byte;
			}
		}
	}
	if (length) yield finish();
}

// The synthetic workspace shares 50 units across all goals. A free turn can cost zero.
export function validSpend(previous, current) {
	return (
		Number.isSafeInteger(previous) &&
		previous >= 0 &&
		Number.isSafeInteger(current) &&
		current >= previous &&
		current <= 50
	);
}

// The worker allocates both tool and delivery operations with crypto.randomUUID().
export function validOperationId(value) {
	return (
		typeof value === "string" &&
		/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
			value,
		)
	);
}
