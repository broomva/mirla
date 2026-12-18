import { expect, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { SQL } from "bun";
import { createBroker, type Receipt } from "../../packages/capabilities/broker";
import {
	AccessDenied,
	connect,
} from "../../packages/capabilities/broker/connection";
import { alertRecovery, alertSubscription } from "./alert-events";

const caller = {
	personId: "alex",
	workspaceId: "desk",
	goalId: "review",
	sourceId: "local",
	executionId: "run",
	grantRevision: "1/2",
};
const workspace = crypto.randomUUID(),
	alert = crypto.randomUUID();
const origin = "https://provider.example.test";
const uri = `control-vivo://alerts/v1/${workspace}/${alert}`;
const createdAt = "2032-02-29T00:45:01.000123Z";
const revision = createHash("sha256")
	.update(JSON.stringify([uri, "low", "open", createdAt]))
	.digest("hex");
const item = {
	id: alert,
	reference: uri,
	level: "low",
	state: "open",
	createdAt,
	revision,
};
const page = { version: 1, workspace, items: [item], next: null };
const token = randomBytes(32).toString("base64url");

const key = randomBytes(32);
async function fixture(subject = "reader", failAt = 0) {
	let active = true;
	const receipts: Receipt[] = [];
	const broker = createBroker(
		{
			async recheck() {
				return {
					work: active,
					role: "owner",
					state: "active",
					paused: false,
					initiative: true,
					notify: false,
					expiresAt: new Date("2099-01-01"),
				};
			},
		},
		(r) => {
			if (receipts.length + 1 === failAt) throw Error("Receipt unavailable");
			receipts.push(r);
		},
	);
	const binding = {
		provider: "control-vivo",
		tenant: workspace,
		origin,
		sourceId: caller.sourceId,
		personId: caller.personId,
		subject,
		audience: "desk",
	};
	const connection = await connect(
		broker,
		{ ...caller, executionId: crypto.randomUUID() },
		binding,
		async () => ({
			...binding,
			token,
			webhookKey: key,
		}),
		Date.now() + 60000,
		new AbortController().signal,
	);
	if (!connection) throw Error();
	return {
		connection,
		receipts,
		revoke() {
			active = false;
		},
	};
}

const socket = process.env.MIRLA_TEST_SOCKET;
if (socket && !socket.startsWith("/")) throw Error("Local socket required");
function exercise(
	name: string,
	run: (db: SQL, reopen: () => SQL) => Promise<void>,
) {
	test.skipIf(!socket)(name, async () => {
		const database = `events_${crypto.randomUUID().replaceAll("-", "")}`;
		const options = { path: socket, username: "synthetic", port: 5432 };
		const admin = new SQL({ ...options, database: "postgres" });
		await admin`create database ${admin(database)}`.simple();
		const reopen = () => new SQL({ ...options, database });
		const db = reopen();
		try {
			await db.file(`${import.meta.dir}/alert-events.sql`);
			await run(db, reopen);
		} finally {
			await db.close();
			await admin`drop database ${admin(database)}`.simple();
			await admin.close();
		}
	});
}

const grant = crypto.randomUUID();
function change(cursor: number) {
	return {
		version: 1,
		provider: "control-vivo",
		audience: "desk",
		grant,
		workspace,
		eventId: crypto.randomUUID(),
		alert,
		revision,
		cursor,
	};
}
function sign(body: unknown, secret = key) {
	const payload = typeof body === "string" ? body : JSON.stringify(body);
	return {
		payload,
		signature: createHmac("sha256", secret).update(payload).digest("hex"),
	};
}
const allowed = { outcome: "allowed", workspace, page };
exercise(
	"A30 scripted replay across fresh broker and SQL sessions",
	async (db, reopen) => {
		const one = change(1),
			two = { ...change(2), revision: "0".repeat(64) },
			three = change(3);
		const sent: string[] = [];
		const receive = async (secret: string, signed: { payload: string }) => {
			expect(secret).toBe(token);
			const { eventId } = JSON.parse(signed.payload);
			sent.push(eventId);
			if (eventId === two.eventId)
				return { outcome: "stale", page: undefined, workspace: undefined };
			if (sent.length === 4) return { outcome: "denied" };
			return allowed;
		};
		const a = await fixture();
		const read = alertSubscription(a.connection, db, grant, alert, receive);
		const input = sign(one);
		const start = read(input);
		Object.assign(input, sign(three));
		const first = await start;
		expect(first).toMatchObject({
			status: "allowed",
			value: item,
			eventId: one.eventId,
			cursor: 1,
		});
		expect(await read(sign(three))).toEqual({ status: "gap" });
		expect(await read(sign(two))).toMatchObject({ status: "stale", cursor: 2 });
		a.connection.disconnect();
		const other = reopen();
		try {
			const b = await fixture();
			const next = alertSubscription(
				b.connection,
				other,
				grant,
				alert,
				receive,
			);
			expect(await next(sign(two))).toEqual({ status: "duplicate" });
			const third = await next(sign(three));
			expect(third).toMatchObject({
				status: "allowed",
				value: item,
				eventId: three.eventId,
				cursor: 3,
			});
			expect(await next(sign(one))).toEqual({ status: "duplicate" });
			const four = change(4);
			const denied = await next(sign(four));
			expect(denied.status).toBe("denied");
			expect(denied).not.toHaveProperty("value");
			expect(await next(sign(four))).toEqual({ status: "denied" });
			expect(sent).toEqual([one, two, three, four].map((x) => x.eventId));
			const rows: {
				receipt: string;
				event_id: string;
				position: number;
				revision: string;
				outcome: string;
			}[] = await db`select event_id, position::int,revision,outcome,receipt
 from provider_alert_event order by position`;
			expect(rows.map(({ receipt, ...rest }) => rest)).toEqual(
				[one, two, three, four].map(({ cursor, eventId, revision }, i) => ({
					event_id: eventId,
					position: cursor,
					revision,
					outcome: ["allowed", "stale", "allowed", "denied"][i],
				})),
			);
			expect(new Set(rows.map((r) => r.receipt)).size).toBe(4);
			for (const row of rows)
				expect([...a.receipts, ...b.receipts]).toContainEqual({
					id: row.receipt,
					operation: "connector.read",
					outcome: "completed",
				});
		} finally {
			await other.close();
		}
	},
);

exercise(
	"A30 reject tampering, scope changes and identity collisions",
	async (db) => {
		let calls = 0;
		const receive = async () => {
			calls++;
			return allowed;
		};
		const a = await fixture();
		const read = alertSubscription(a.connection, db, grant, alert, receive);
		const one = change(1);
		const signed = sign(one);
		for (const bad of [
			null,
			{ ...signed, other: 1 },
			sign(one, randomBytes(32)),
			{ ...signed, payload: JSON.stringify(change(1)) },
			sign(signed.payload.replace("{", '{"cursor":2,')),
			...Object.keys(one).map((k) => sign({ ...one, [k]: "bad" })),
			...["workspace", "grant", "alert"].map((k) =>
				sign({ ...one, [k]: crypto.randomUUID() }),
			),
			sign({ ...one, cursor: 0 }),
			sign({ ...one, cursor: 1.1 }),
			sign({ ...one, cursor: 2 ** 53 }),
		]) {
			expect(await read(bad)).toEqual({ status: "denied" });
		}
		expect(calls).toBe(0);
		expect((await read(signed)).status).toBe("allowed");
		for (const conflict of [
			change(1),
			{ ...one, cursor: 2 },
			{ ...one, revision: "f".repeat(64) },
		])
			expect(await read(sign(conflict))).toEqual({ status: "denied" });
		const changed = alertSubscription(
			(await fixture("other")).connection,
			db,
			grant,
			alert,
			receive,
		);
		expect(await changed(sign(change(2)))).toEqual({ status: "denied" });
		a.revoke();
		expect(await read(sign(change(2)))).toEqual({ status: "denied" });
		expect(calls).toBe(1);
	},
);

exercise(
	"A30 lost or inconsistent responses block replay and later positions",
	async (db) => {
		for (const reply of [
			null,
			{ outcome: "duplicate" },
			{ outcome: "gap" },
			{ outcome: "stale", page },
			{ ...allowed, workspace: crypto.randomUUID() },
			{ ...allowed, page: { ...page, next: alert } },
			{ ...allowed, page: { ...page, items: [{ ...item, state: "other" }] } },
			allowed,
		]) {
			const id = crypto.randomUUID();
			const one = sign({
				...change(1),
				grant: id,
				revision: reply === allowed ? "b".repeat(64) : revision,
			});
			let calls = 0;
			async function open() {
				return alertSubscription(
					(await fixture()).connection,
					db,
					id,
					alert,
					async () => {
						calls++;
						if (!reply) throw Error("Lost response");
						return reply;
					},
				);
			}
			expect(await (await open())(one)).toEqual({ status: "pending" });
			const restarted = await open();
			expect(await restarted(one)).toEqual({ status: "pending" });
			expect(await restarted(sign({ ...change(2), grant: id }))).toEqual({
				status: "pending",
			});
			expect(calls).toBe(1);
		}
	},
);

exercise(
	"A30 concurrent delivery and withdrawal during provider read",
	async (db) => {
		for (const withdraw of [false, true]) {
			const a = await fixture();
			const id = crypto.randomUUID();
			const one = sign({ ...change(1), grant: id });
			const entered = Promise.withResolvers<void>(),
				resume = Promise.withResolvers<void>();
			let calls = 0;
			const read = alertSubscription(a.connection, db, id, alert, async () => {
				calls++;
				entered.resolve();
				await resume.promise;
				return allowed;
			});
			const first = read(one);
			await entered.promise;
			expect(await read(one)).toEqual({ status: "pending" });
			if (withdraw) a.revoke();
			resume.resolve();
			const result = await first;
			expect(result.status).toBe(withdraw ? "revoked" : "allowed");
			if (withdraw) expect(result).not.toHaveProperty("value");
			const [row] =
				await db`select outcome from provider_alert_event where grant_id=${id}`;
			expect(row.outcome).toBe(withdraw ? "pending" : "allowed");
			expect(calls).toBe(1);
		}
	},
);

exercise(
	"A30 broker receipt loss never releases or dispatches twice",
	async (db) => {
		for (const stage of [1, 2, 3]) {
			const a = await fixture("reader", stage);
			const id = crypto.randomUUID();
			const one = sign({ ...change(1), grant: id });
			let calls = 0;
			const receive = async () => {
				calls++;
				return allowed;
			};
			const read = alertSubscription(a.connection, db, id, alert, receive);
			expect(await read(one)).toEqual({ status: "pending" });
			const reopened = alertSubscription(
				(await fixture()).connection,
				db,
				id,
				alert,
				receive,
			);
			expect(await reopened(one)).toEqual({
				status: stage === 3 ? "duplicate" : "pending",
			});
			expect(calls).toBe(stage === 1 ? 0 : 1);
		}
	},
);

// Synthetic lookup contract only. The current adapter has no such API.
function proofFor(event: ReturnType<typeof change>, result: unknown = allowed) {
	return { origin, subject: "reader", change: event, result };
}

exercise(
	"A30 lookup binds the exact pending change and original evidence",
	async (db, reopen) => {
		const one = change(1),
			two = change(2);
		const a = await fixture();
		let sends = 0,
			lookups = 0;
		const send = async () => {
			if (++sends === 1) throw Error("reply lost");
			return allowed;
		};
		const read = alertSubscription(a.connection, db, grant, alert, send);
		expect(await read(sign(one))).toEqual({ status: "pending" });
		a.connection.disconnect();
		const other = reopen();
		try {
			const b = await fixture();
			const proof = proofFor(one);
			let response: unknown;
			const recover = alertRecovery(
				b.connection,
				other,
				grant,
				alert,
				async (secret, key) => {
					lookups++;
					expect(secret).toBe(token);
					expect(key).toEqual({ grant, eventId: one.eventId, cursor: 1 });
					return response;
				},
			);
			expect(await recover(sign(two))).toEqual({ status: "pending" });
			expect(await recover(sign(change(1)))).toEqual({ status: "denied" });
			expect(await recover(sign(one, randomBytes(32)))).toEqual({
				status: "denied",
			});
			expect(await recover(sign({ ...one, revision: "d".repeat(64) }))).toEqual(
				{ status: "denied" },
			);
			expect(lookups).toBe(0);
			const invalid = [
				{ ...proof, result: null },
				{ ...proof, result: undefined },
				null,
				{ grant, eventId: one.eventId, cursor: 1 },
				allowed,
				{ ...proof, origin: "https://other.example.test" },
				{ ...proof, subject: "other" },
				...Object.keys(one).map((k) => ({
					...proof,
					change: { ...one, [k]: k === "cursor" ? 2 : crypto.randomUUID() },
				})),
				...[
					{ outcome: "duplicate" },
					{ outcome: "denied" },
					{ outcome: "stale", page },
					{ ...allowed, page: { ...page, next: alert } },
					{
						...allowed,
						page: { ...page, items: [{ ...item, state: "changed" }] },
					},
				].map((x) => proofFor(one, x)),
			];
			for (response of invalid)
				expect(await recover(sign(one))).toEqual({ status: "pending" });
			const restart = alertSubscription(
				b.connection,
				other,
				grant,
				alert,
				send,
			);
			expect(await restart(sign(one))).toEqual({ status: "pending" });
			expect(await restart(sign(two))).toEqual({ status: "pending" });
			expect(sends).toBe(1);
			expect(
				await db`select outcome,receipt from provider_alert_event`,
			).toEqual([{ outcome: "pending", receipt: null }]);
			response = proof;
			const result = await recover(sign(one));
			expect(result).toMatchObject({
				status: "allowed",
				eventId: one.eventId,
				cursor: 1,
				value: item,
			});
			if (result.status !== "allowed") throw Error();
			expect(
				await db`select outcome,receipt from provider_alert_event`,
			).toEqual([{ outcome: "allowed", receipt: result.receipt }]);
			expect(b.receipts).toContainEqual({
				id: result.receipt,
				operation: "connector.read",
				outcome: "completed",
			});
			expect(await recover(sign(one))).toEqual({ status: "duplicate" });
			expect(await restart(sign(one))).toEqual({ status: "duplicate" });
			expect((await restart(sign(two))).status).toBe("allowed");
			expect(lookups).toBe(invalid.length + 1);
			expect(sends).toBe(2);
		} finally {
			await other.close();
		}
	},
);

exercise("A30 stale proof consumes only its own position", async (db) => {
	const one = { ...change(1), revision: "a".repeat(64) };
	const a = await fixture();
	let calls = 0;
	const read = alertSubscription(a.connection, db, grant, alert, async () =>
		++calls === 1 ? null : allowed,
	);
	expect(await read(sign(one))).toEqual({ status: "pending" });
	let answer: unknown = allowed;
	const recover = alertRecovery(a.connection, db, grant, alert, async () =>
		proofFor(one, answer),
	);
	expect(await recover(sign(one))).toEqual({ status: "pending" });
	answer = { outcome: "stale" };
	const result = await recover(sign(one));
	expect(result.status).toBe("stale");
	expect(result).not.toHaveProperty("value");
	expect(await read(sign(one))).toEqual({ status: "duplicate" });
	expect((await read(sign(change(2)))).status).toBe("allowed");
	expect(calls).toBe(2);
});

exercise(
	"A30 two concurrent lookups release at most one item",
	async (db, reopen) => {
		const one = sign(change(1));
		const a = await fixture(),
			b = await fixture();
		const read = alertSubscription(
			a.connection,
			db,
			grant,
			alert,
			async () => null,
		);
		expect(await read(one)).toEqual({ status: "pending" });
		const both = Promise.withResolvers<void>();
		let count = 0;
		const lookup = async () => {
			if (++count === 2) both.resolve();
			await both.promise;
			return proofFor(JSON.parse(one.payload));
		};
		const other = reopen();
		try {
			const first = alertRecovery(a.connection, db, grant, alert, lookup);
			const second = alertRecovery(b.connection, other, grant, alert, lookup);
			const results = await Promise.all([first(one), second(one)]);
			expect(results.map((r) => r.status).sort()).toEqual([
				"allowed",
				"pending",
			]);
			expect(results.filter((r) => "value" in r)).toHaveLength(1);
			expect(await second(one)).toEqual({ status: "duplicate" });
			expect(count).toBe(2);
			expect(await db`select outcome from provider_alert_event`).toEqual([
				{ outcome: "allowed" },
			]);
		} finally {
			await other.close();
		}
	},
);

exercise(
	"A30 recheck scope and authority on either side of lookup",
	async (db) => {
		const one = change(1);
		const a = await fixture();
		const read = alertSubscription(
			a.connection,
			db,
			grant,
			alert,
			async () => null,
		);
		expect(await read(sign(one))).toEqual({ status: "pending" });
		let count = 0;
		const lookup = async () => {
			count++;
			a.revoke();
			return proofFor(one);
		};
		const denied = alertRecovery(a.connection, db, grant, alert, async () => {
			throw new AccessDenied();
		});
		expect(await denied(sign(one))).toEqual({ status: "denied" });
		const other = await fixture("other");
		expect(
			await alertRecovery(
				other.connection,
				db,
				grant,
				alert,
				lookup,
			)(sign(one)),
		).toEqual({ status: "denied" });
		const recover = alertRecovery(a.connection, db, grant, alert, lookup);
		expect(await recover(sign(one))).toEqual({ status: "revoked" });
		expect(await recover(sign(one))).toEqual({ status: "denied" });
		expect(count).toBe(1);
		expect(await db`select outcome,receipt from provider_alert_event`).toEqual([
			{ outcome: "pending", receipt: null },
		]);
	},
);

exercise(
	"A30 recovery cannot start a change or repeat a live receive",
	async (db) => {
		const a = await fixture(),
			original = change(1),
			signed = sign(original);
		let lookups = 0,
			sends = 0;
		const recover = alertRecovery(a.connection, db, grant, alert, async () => {
			lookups++;
			if (lookups === 1) throw Error("Unavailable");
			return proofFor(original);
		});
		expect(await recover(signed)).toEqual({ status: "pending" });
		expect(lookups).toBe(0);
		expect(await db`select position from provider_alert_event`).toHaveLength(0);
		const attempts: unknown[] = [];
		const read = alertSubscription(a.connection, db, grant, alert, async () => {
			sends++;
			attempts.push(await recover(signed), await recover(signed));
			return allowed;
		});
		expect(await read(signed)).toEqual({ status: "pending" });
		expect(attempts).toMatchObject([
			{ status: "pending" },
			{ status: "allowed", value: item },
		]);
		expect(await read(signed)).toEqual({ status: "duplicate" });
		expect(await recover(signed)).toEqual({ status: "duplicate" });
		expect(sends).toBe(1);
		expect(lookups).toBe(2);
	},
);

exercise(
	"A30 recovery honors a closed stream for unseen changes",
	async (db) => {
		const { connection } = await fixture();
		let calls = 0;
		const receive = alertSubscription(
			connection,
			db,
			grant,
			alert,
			async () => ({ outcome: "denied" }),
		);
		const recover = alertRecovery(connection, db, grant, alert, async () => {
			calls++;
			return null;
		});
		expect((await receive(sign(change(1)))).status).toBe("denied");
		const next = sign(change(2));
		expect(await recover(next)).toEqual({ status: "denied" });
		expect(await receive(next)).toEqual({ status: "denied" });
		expect(calls).toBe(0);
		expect(await db`select outcome from provider_alert_event`).toEqual([
			{ outcome: "denied" },
		]);
	},
);
