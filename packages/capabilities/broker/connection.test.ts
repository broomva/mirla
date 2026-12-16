import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { type Credentials, connect } from "./connection";
import { createBroker } from "./index";

test("PA-20 recheck authority after receipt persistence before releasing staged evidence", async () => {
	const execution = {
		personId: "owner",
		sourceId: "files",
		workspaceId: "space",
		goalId: "report",
		grantRevision: "1/2",
		executionId: "run",
	};
	const binding = {
		personId: "owner",
		sourceId: "files",
		tenant: "east",
		subject: "external",
		provider: "archive",
		origin: "https://archive.example.test",
		audience: "watch",
	};
	const proof = {
		...binding,
		token: crypto.randomUUID(),
		webhookKey: randomBytes(32),
	};
	let work = true;
	const broker = createBroker(
		{
			async recheck() {
				return {
					work,
					role: "owner",
					state: "active",
					paused: false,
					initiative: false,
					notify: false,
					expiresAt: new Date("2099-01-01"),
				};
			},
		},
		async () => {
			work = false;
		},
	);
	const connectWith = (identity: typeof binding & Credentials) =>
		connect(
			broker,
			execution,
			binding,
			async () => identity,
			Date.now() + 60000,
			new AbortController().signal,
		);
	for (const field of Object.keys(binding))
		expect(await connectWith({ ...proof, [field]: "other" })).toBeNull();
	for (const webhookKey of [
		{},
		null,
		new Uint8Array(31),
		new Uint16Array(16),
	]) {
		expect(
			await connectWith({ ...proof, webhookKey } as typeof binding &
				Credentials),
		).toBeNull();
	}
	for (const token of [
		" secret",
		"secret ",
		"secret\n",
		"secret with spaces",
	]) {
		expect(await connectWith({ ...proof, token })).toBeNull();
	}
	for (const shared of [
		new Uint8Array(32),
		new Uint8Array(new SharedArrayBuffer(32)),
	]) {
		work = true;
		shared.set(proof.webhookKey);
		const connection = await connectWith({ ...proof, webhookKey: shared });
		if (!connection) throw Error();
		expect(JSON.stringify(connection)).not.toContain(proof.token);
		shared.fill(7);
		let owned: Uint8Array | undefined;
		const result = await connection.read(
			execution,
			"files",
			async ({ webhookKey }) => {
				owned = webhookKey;
				return "private evidence";
			},
		);
		expect(result).toEqual({ status: "revoked" });
		expect(
			(
				await connection.read(
					execution,
					"files",
					async () => "private evidence",
				)
			).status,
		).toBe("denied");
		expect(owned).toEqual(new Uint8Array(proof.webhookKey));
		connection.disconnect();
		expect(owned).toEqual(new Uint8Array(32));
		expect(shared.every((byte) => byte === 7)).toBeTrue();
	}
});
