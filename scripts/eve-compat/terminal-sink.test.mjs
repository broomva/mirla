import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import {
	closeSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { terminalSink } from "./terminal-sink.mjs";

function withLocalSink(run, flags = "w+") {
	const dir = mkdtempSync(join(tmpdir(), "mirla-terminal-sink-"));
	const path = join(dir, "out.log");
	if (flags === "r") closeSync(openSync(path, "w"));
	const fd = openSync(path, flags);
	let closed = false;
	const close = () => {
		if (!closed) {
			closed = true;
			closeSync(fd);
		}
	};
	try {
		return run({
			close,
			write: (chunk) => writeSync(fd, chunk),
			read: () => readFileSync(path),
		});
	} finally {
		close();
		rmSync(dir, { recursive: true, force: true });
	}
}

test("real disposable local sink confirms one exact write and never duplicates", () => {
	withLocalSink((local) => {
		const text = "Venue Hall B, 09:00 UTC.";
		let calls = 0;
		const sink = terminalSink(text, (chunk) => {
			calls++;
			expect(Buffer.isBuffer(chunk)).toBe(true);
			expect(chunk.equals(Buffer.from(`${text}\n`))).toBe(true);
			return local.write(chunk);
		});

		expect(sink.status()).toBe("unknown");
		expect(calls).toBe(0);
		expect(local.read().length).toBe(0);

		expect(sink.commit()).toBe("confirmed");
		expect(sink.status()).toBe("confirmed");
		expect(calls).toBe(1);
		expect(local.read().equals(Buffer.from(`${text}\n`))).toBe(true);

		expect(sink.commit()).toBe("confirmed");
		expect(sink.status()).toBe("confirmed");
		expect(calls).toBe(1);
		expect(local.read().equals(Buffer.from(`${text}\n`))).toBe(true);
	});
});

test("real disposable sink errors and partial writes stay unknown without retry", () => {
	withLocalSink((local) => {
		local.close();
		let calls = 0;
		const sink = terminalSink("Venue Hall D, 11:30 UTC.", (chunk) => {
			calls++;
			return local.write(chunk);
		});
		expect(sink.commit()).toBe("unknown");
		expect(sink.status()).toBe("unknown");
		expect(sink.commit()).toBe("unknown");
		expect(calls).toBe(1);
		expect(local.read().length).toBe(0);
	});

	withLocalSink((local) => {
		let calls = 0;
		const sink = terminalSink("Read-only sink", (chunk) => {
			calls++;
			return local.write(chunk);
		});
		expect(sink.commit()).toBe("unknown");
		expect(sink.status()).toBe("unknown");
		expect(sink.commit()).toBe("unknown");
		expect(calls).toBe(1);
		expect(local.read().length).toBe(0);
	}, "r");

	withLocalSink((local) => {
		const text = "Partial line";
		let calls = 0;
		const sink = terminalSink(text, (chunk) => {
			calls++;
			return local.write(chunk.subarray(0, chunk.length - 1));
		});
		expect(sink.commit()).toBe("unknown");
		expect(sink.status()).toBe("unknown");
		expect(sink.commit()).toBe("unknown");
		expect(calls).toBe(1);
		expect(local.read().equals(Buffer.from(text))).toBe(true);
	});
});

test("silent sink never writes and stays silent across commits", () => {
	withLocalSink((local) => {
		let calls = 0;
		const sink = terminalSink(null, (chunk) => {
			calls++;
			return local.write(chunk);
		});

		expect(sink.status()).toBe("silent");
		expect(sink.commit()).toBe("silent");
		expect(sink.commit()).toBe("silent");
		expect(sink.status()).toBe("silent");
		expect(calls).toBe(0);
		expect(local.read().length).toBe(0);
	});
});

test("accepts printable single-line ASCII boundaries and rejects invalid inputs without echo", () => {
	const allPrintable = Array.from({ length: 95 }, (_, i) =>
		String.fromCharCode(0x20 + i),
	).join("");
	for (const ok of [" ", "~", allPrintable, "x".repeat(240)]) {
		let seen;
		const sink = terminalSink(ok, (chunk) => {
			seen = chunk;
			return chunk.length;
		});
		expect(sink.commit()).toBe("confirmed");
		expect(seen.equals(Buffer.from(`${ok}\n`))).toBe(true);
	}

	const invalidTexts = [
		"",
		"x".repeat(241),
		"canary\nsecond",
		"canary\rsecond",
		"canary\tsecond",
		"\x1b[31mcanary",
		"canary\x00",
		"canary\x1f",
		"canary\x7f",
		"caf\u00e9",
		"\u{1f319}",
		undefined,
		42,
		true,
		Buffer.from("canary"),
		Object("canary"),
		{ toString: () => "canary" },
	];
	for (const bad of invalidTexts) {
		let thrown;
		try {
			terminalSink(bad, () => 0);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(TypeError);
		expect(thrown.message).toBe("Invalid terminal text");
		expect(thrown.message).not.toContain("canary");
	}

	for (const badWrite of [null, undefined, 3, "stdout", {}]) {
		expect(() => terminalSink("ok", badWrite)).toThrow(
			new TypeError("Invalid terminal writer"),
		);
		expect(() => terminalSink(null, badWrite)).toThrow(
			new TypeError("Invalid terminal writer"),
		);
	}
});

test("short, ambiguous, overlong and invalid byte counts stay unknown and never retry", () => {
	const text = "Label: Cobalt.";
	const expected = Buffer.byteLength(`${text}\n`);
	const badCounts = [
		0,
		1,
		expected - 1,
		expected + 1,
		-1,
		-0,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
		expected - 0.5,
		String(expected),
		BigInt(expected),
		Object(expected),
		{ valueOf: () => expected },
		Promise.resolve(expected),
		[expected],
		undefined,
		null,
		true,
		false,
	];

	for (const count of badCounts) {
		let calls = 0;
		const sink = terminalSink(text, () => {
			calls++;
			// Return the exact count if a buggy implementation retried.
			return calls === 1 ? count : expected;
		});
		expect(sink.status()).toBe("unknown");
		expect(sink.commit()).toBe("unknown");
		expect(sink.status()).toBe("unknown");
		expect(sink.commit()).toBe("unknown");
		expect(calls).toBe(1);
	}
});

test("writer throws stay unknown without leaking raw exceptions or retrying", () => {
	for (const failure of [new Error("EPIPE: secret-line"), "raw-secret-error"]) {
		let calls = 0;
		const sink = terminalSink("secret-line", (chunk) => {
			calls++;
			if (calls === 1) throw failure;
			return chunk.length;
		});
		expect(sink.commit()).toBe("unknown");
		expect(sink.status()).toBe("unknown");
		expect(sink.commit()).toBe("unknown");
		expect(calls).toBe(1);
	}
});

test("reentrant commit inside writer never causes a second write", () => {
	for (const shouldThrow of [false, true]) {
		let calls = 0;
		let duringStatus;
		let duringCommit;
		const sink = terminalSink("Label: Amber.", (chunk) => {
			calls++;
			duringStatus = sink.status();
			duringCommit = sink.commit();
			if (shouldThrow) throw new Error("interrupted");
			return chunk.length;
		});

		const outcome = sink.commit();
		expect(calls).toBe(1);
		expect(duringStatus).toBe("unknown");
		expect(duringCommit).toBe("unknown");
		expect(outcome).toBe(shouldThrow ? "unknown" : "confirmed");
		expect(sink.status()).toBe(outcome);
		expect(sink.commit()).toBe(outcome);
		expect(calls).toBe(1);
	}
});

test("mutation controls: buffer tampering, handle immutability, no leaks and no direct fd access", () => {
	const text = "sensitive-canary";
	let calls = 0;
	const tampered = terminalSink(text, (chunk) => {
		calls++;
		chunk.fill(0x21);
		Object.defineProperty(chunk, "length", { value: 1 });
		return 1;
	});
	expect(tampered.commit()).toBe("unknown");
	expect(tampered.status()).toBe("unknown");
	expect(calls).toBe(1);

	const sink = terminalSink(text, (chunk) => chunk.length);
	expect(Object.keys(sink)).toEqual(["status", "commit"]);
	expect(Object.getOwnPropertySymbols(sink)).toEqual([]);
	expect(Object.isFrozen(sink)).toBe(true);
	expect(() => {
		sink.status = () => "confirmed";
	}).toThrow(TypeError);
	expect(() => {
		sink.commit = () => "confirmed";
	}).toThrow(TypeError);
	expect(JSON.stringify(sink)).not.toContain(text);

	const { status, commit } = sink;
	expect(status()).toBe("unknown");
	expect(commit()).toBe("confirmed");
	expect(status()).toBe("confirmed");

	const source = readFileSync(
		new URL("./terminal-sink.mjs", import.meta.url),
		"utf8",
	);
	expect(source).not.toMatch(
		/node:fs|\bprocess\b|\bwriteSync\b|\bwriteFileSync\b|\bopenSync\b/,
	);
});
