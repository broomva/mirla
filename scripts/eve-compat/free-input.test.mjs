import assert from "node:assert/strict";
import { test } from "node:test";
import {
	messages,
	validMessage,
	validOperationId,
	validSpend,
} from "./free-input.mjs";

async function collect(chunks) {
	const result = [];
	for await (const message of messages(chunks)) result.push(message);
	return result;
}

test("byte boundaries preserve Unicode, whitespace, CRLF and final text", async () => {
	const line = "🌙".repeat(128);
	const bytes = Buffer.from(`  parcel  \n${line}\r\nlast`);
	assert.deepEqual(await collect(Array.from(bytes, (b) => Uint8Array.of(b))), [
		"  parcel  ",
		line,
		"last",
	]);
	assert.deepEqual(await collect([]), []);
});

test("reject malformed, blank, overlong and unsafe input without echo", async () => {
	for (const bad of [
		"",
		"   ",
		"a\rb",
		"\uFEFFa",
		"a\u2028b",
		"a\u202eb",
		"a\0",
		"\x1b[0m",
		"🌙".repeat(129),
		"x".repeat(513),
	]) {
		assert.equal(validMessage(bad), false);
		await assert.rejects(collect([Buffer.from(`${bad}\n`)]), {
			message: "Invalid synthetic message",
		});
	}
	for (const bad of [null, 42, "\ud800"])
		assert.equal(validMessage(bad), false);
	for (const bad of [
		Buffer.from("canary\r"),
		Buffer.from([0xff]),
		Buffer.from([0xc3, 10]),
	])
		await assert.rejects(collect([bad]), {
			message: "Invalid synthetic message",
		});
});

test("six messages stop dispatch without reading another chunk", async () => {
	function* chunks() {
		yield Buffer.from("1\n2\n3\n4\n5\n6\n7\n");
		throw Error("read past limit");
	}
	assert.deepEqual(await collect(chunks()), ["1", "2", "3", "4", "5", "6"]);
});

test("free receipts preserve cumulative spending across zero-cost turns", () => {
	assert(validSpend(0, 1));
	assert(validSpend(1, 1));
	assert(validSpend(1, 50));
	for (const next of [0, 51, 1.5, NaN, null, "1"])
		assert.equal(validSpend(1, next), false);
});

test("operation receipts require a canonical worker UUID", () => {
	const id = crypto.randomUUID();
	assert(validOperationId(id));
	for (const value of [
		"-".repeat(36),
		"a".repeat(36),
		id.replace("-", "0"),
		`${id.slice(0, 14)}1${id.slice(15)}`,
		`${id.slice(0, 19)}0${id.slice(20)}`,
		[id],
		undefined,
		null,
	]) {
		assert.equal(validOperationId(value), false);
	}
});
