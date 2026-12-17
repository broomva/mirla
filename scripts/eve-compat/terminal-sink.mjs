import { Buffer } from "node:buffer";

const printableAscii = /^[ -~]{1,240}$/;

export function terminalSink(text, write) {
	if (typeof write !== "function")
		throw new TypeError("Invalid terminal writer");
	if (text !== null && (typeof text !== "string" || !printableAscii.test(text)))
		throw new TypeError("Invalid terminal text");

	let state = text === null ? "silent" : "unknown";
	let payload = text === null ? null : Buffer.from(`${text}\n`);
	let writer = text === null ? null : write;

	function commit() {
		const chunk = payload;
		const fn = writer;
		if (chunk === null || fn === null) return state;
		payload = null;
		writer = null;
		const expected = chunk.length;
		try {
			const written = fn(chunk);
			if (Number.isInteger(written) && written === expected)
				state = "confirmed";
		} catch {
			// Keep status unknown and withhold raw writer exceptions.
		}
		return state;
	}

	return Object.freeze({
		status: () => state,
		commit,
	});
}
