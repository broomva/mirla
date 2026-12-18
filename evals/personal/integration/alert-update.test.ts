import { expect, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import {
	type AlertTrial,
	openAlertWatch,
	withAlertWatch,
} from "./alert-update";

function example() {
	const alert = crypto.randomUUID(),
		grant = crypto.randomUUID(),
		tenant = crypto.randomUUID();
	const webhookKey = randomBytes(32);
	const reference = `control-vivo://alerts/v1/${tenant}/${alert}`;
	const createdAt = "2032-02-29T00:45:01.000123Z";
	const revision = createHash("sha256")
		.update(JSON.stringify([reference, "low", "open", createdAt]))
		.digest("hex");
	const item = {
		id: alert,
		reference,
		level: "low",
		state: "open",
		createdAt,
		revision,
	};
	const page = { version: 1, workspace: tenant, next: null, items: [item] };
	const calls = { events: 0, reads: 0 };
	const trial: AlertTrial = {
		alert,
		grant,
		tenant,
		webhookKey,
		origin: "https://provider.example.test",
		subject: "reader",
		audience: "desk",
		token: randomBytes(32).toString("base64url"),
		async receive(_, signed) {
			calls.events++;
			if (JSON.parse(signed.payload).revision !== revision)
				return { outcome: "stale" };
			return { outcome: "allowed", workspace: tenant, page };
		},
		async send() {
			calls.reads++;
			return Response.json(page);
		},
	};
	function event(cursor: number, stale = false) {
		const eventId = crypto.randomUUID();
		const payload = JSON.stringify({
			version: 1,
			provider: "control-vivo",
			grant,
			workspace: tenant,
			audience: "desk",
			alert,
			eventId,
			cursor,
			revision: stale ? "f".repeat(64) : revision,
		});
		return {
			eventId,
			signed: {
				payload,
				signature: createHmac("sha256", webhookKey)
					.update(payload)
					.digest("hex"),
			},
		};
	}
	return { event, trial, calls, revision, page };
}

const local = test.skipIf(!process.env.MIRLA_TEST_SOCKET);
local(
	"A30 one private journal update per distinct allowed event across restart",
	async () => {
		await withAlertWatch(async (db, ctx) => {
			const { event, trial, calls, revision } = example();
			const one = event(1),
				two = event(2, true),
				three = event(3);
			async function open() {
				const worker = await openAlertWatch(db, ctx, trial);
				if (!worker) throw Error();
				return worker;
			}
			const a = await open();
			await a.book();
			expect(await a.dispatch()).toBe("idle");
			const results = await Promise.all([
				a.accept(one.signed),
				a.accept(one.signed),
			]);
			expect(results.filter((x) => x === "queued")).toHaveLength(1);
			a.close();
			const other = await openAlertWatch(db, ctx, {
				...trial,
				grant: crypto.randomUUID(),
			});
			if (!other) throw Error();
			expect(await other.dispatch()).toBe("pending");
			other.close();
			const b = await open(),
				c = await open();
			expect(await b.accept(one.signed)).toBe("duplicate");
			expect((await Promise.all([b.dispatch(), c.dispatch()])).sort()).toEqual([
				"idle",
				"waiting",
			]);
			expect(await b.accept(two.signed)).toBe("stale");
			expect(await b.dispatch()).toBe("idle");
			expect(await b.accept(three.signed)).toBe("queued");
			expect(await b.dispatch()).toBe("waiting");
			b.close();
			c.close();
			const d = await open();
			expect(await d.accept(three.signed)).toBe("duplicate");
			expect(await d.dispatch()).toBe("idle");
			expect(calls).toEqual({ events: 3, reads: 2 });
			const rows =
				await db`select resource,artifact,current,conflict from commitment_artifact where resource<>'report'`;
			expect(rows).toHaveLength(2);
			for (const [i, x] of [one, three].entries()) {
				const cursor = i * 2 + 1;
				const [receipt] =
					await db`select receipt from provider_alert_event where event_id=${x.eventId} and position=${cursor} and revision=${revision} and outcome='allowed'`;
				const id = x.eventId;
				const currentReceipt = JSON.parse(
					rows.find((r: { resource: string }) => r.resource === `alert/${id}`)
						.artifact,
				).currentReceipt;
				expect(
					await db`select from alert_broker where id=${currentReceipt} and outcome='completed' and id<>${receipt.receipt}`,
				).toHaveLength(1);
				expect(rows).toContainEqual({
					resource: `alert/${id}`,
					current: true,
					conflict: false,
					artifact: JSON.stringify({
						id,
						cursor,
						revision,
						receipt: receipt.receipt,
						state: "open",
						currentReceipt,
					}),
				});
				expect(
					await db`select c.event_id,ev.processed from personal_change c join personal_evidence v on v.version=c.version join commitment_event ev on ev.event_id=v.batch::text where c.version=${i + 1}`,
				).toEqual([
					{
						event_id: JSON.stringify([id, cursor, revision, receipt.receipt]),
						processed: true,
					},
				]);
			}
			await verify(db, 2, 2);
			d.close();
		});
	},
	30000,
);

async function verify(db: import("bun").SQL, attempts: number, notes: number) {
	const rows =
		await db`select operation_id,capability,state,held::float8,spent::float8,invalid,evidence from commitment_effect full join billing_usage using(operation_id)`;
	expect(rows).toHaveLength(3 * attempts);
	expect(
		rows.filter((r: { capability: string }) => r.capability === "compute"),
	).toHaveLength(2 * attempts);
	const saved: string[] = [];
	for (const row of rows) {
		expect(row).toMatchObject({
			state: "settled",
			held: 0,
			spent: 1,
			invalid: false,
		});
		const receipt = JSON.parse(row.evidence);
		if (row.capability === "compute") expect(receipt.decision).toBeTruthy();
		else {
			expect(row.capability).toBe("publish");
			if (receipt.artifact) {
				expect(receipt.evidence).toBe(row.operation_id);
				saved.push(receipt.artifact);
			} else expect(receipt.evidence).toBe("pending");
		}
	}
	expect(saved).toHaveLength(notes);
	expect(
		(await db`select version from commitment_artifact where resource<>'report'`)
			.map((r: { version: string }) => r.version)
			.sort(),
	).toEqual(saved.sort());
	expect(
		await db`select from commitment_artifact where resource='report' and current and artifact='Synthetic citation'`,
	).toHaveLength(1);
	expect(
		await db`select from delivery_receipt union all select from delivery_result`,
	).toHaveLength(0);
	expect(
		await db`select from billing_balances where spent=${3 * attempts} and reserved=0`,
	).toHaveLength(2);
}
for (const cut of [
	"local",
	"changed",
	"remote",
	"outage",
	"receipt",
	"missing",
	"batch",
]) {
	local(
		`A30 withhold on ${cut}`,
		async () =>
			withAlertWatch(async (db, ctx) => {
				const { trial, calls, event, page } = example();
				if (cut === "changed")
					trial.send = async () => {
						calls.reads++;
						const item = { ...page.items[0], level: "high" };
						item.revision = createHash("sha256")
							.update(
								JSON.stringify([
									item.reference,
									item.level,
									item.state,
									item.createdAt,
								]),
							)
							.digest("hex");
						return Response.json({ ...page, items: [item] });
					};
				const one = event(1);
				if (cut === "outage" || cut === "remote")
					trial.send = async () => {
						calls.reads++;
						return new Response(null, { status: cut === "remote" ? 403 : 503 });
					};
				const a = await openAlertWatch(db, ctx, trial);
				if (!a) throw Error();
				await a.book();
				expect(await a.accept(one.signed)).toBe("queued");
				a.close();
				const b = await openAlertWatch(db, ctx, trial);
				if (!b) throw Error();
				if (cut === "local")
					await db`update identity_source set active=false where source_id='alerts'`;
				if (cut === "receipt")
					await db`update provider_alert_event set receipt=gen_random_uuid()`;
				if (cut === "missing") await db`delete from alert_broker`;
				if (cut === "batch")
					expect(await b.accept(event(2).signed)).toBe("pending");
				expect(await b.dispatch()).toBe("pending");
				b.close();
				const c = await openAlertWatch(db, ctx, trial);
				if (cut === "local") expect(c).toBeNull();
				else {
					if (!c) throw Error();
					expect(await c.accept(one.signed)).toBe("duplicate");
					expect(await c.dispatch()).toBe("idle");
					c.close();
				}
				expect(calls).toEqual({
					events: cut === "batch" ? 2 : 1,
					reads: cut === "local" || cut === "batch" ? 0 : 1,
				});
				await verify(db, cut === "local" ? 0 : 1, 0);
			}),
		30000,
	);
}
local(
	"A30 lost outcome cannot wake from replay or a current read",
	async () =>
		withAlertWatch(async (db, ctx) => {
			const { trial, calls, event } = example();
			trial.receive = async () => {
				calls.events++;
				throw Error("lost reply");
			};
			const one = event(1);
			const a = await openAlertWatch(db, ctx, trial);
			if (!a) throw Error();
			await a.book();
			expect(await a.accept(one.signed)).toBe("pending");
			a.close();
			const b = await openAlertWatch(db, ctx, trial);
			if (!b) throw Error();
			expect(await b.accept(one.signed)).toBe("pending");
			expect(await b.accept(one.signed, "recover")).toBe("pending");
			expect(await b.accept(event(2).signed)).toBe("pending");
			expect(await b.dispatch()).toBe("idle");
			expect(calls).toEqual({ events: 1, reads: 0 });
			b.close();
			expect(await db`select from personal_change`).toHaveLength(0);
			await verify(db, 0, 0);
		}),
	30000,
);

local(
	"A30 committed allowance without typed intake remains pending after restart",
	async () =>
		withAlertWatch(async (db, ctx) => {
			const { event, trial, calls } = example();
			const one = event(1);
			const a = await openAlertWatch(db, ctx, trial);
			if (!a) throw Error();
			await a.book();
			await db`alter table personal_change add constraint cut_before_intake check (false)`;
			await expect(a.accept(one.signed)).rejects.toThrow("cut_before_intake");
			a.close();
			await db`alter table personal_change drop constraint cut_before_intake`;
			expect(
				await db`select from provider_alert_event where outcome='allowed' and event_id=${one.eventId} and receipt is not null`,
			).toHaveLength(1);
			const b = await openAlertWatch(db, ctx, trial);
			if (!b) throw Error();
			expect(await b.accept(event(2).signed)).toBe("pending");
			expect(calls.events).toBe(1);
			expect(await b.accept(one.signed)).toBe("pending");
			expect(await b.dispatch()).toBe("pending");
			expect(calls).toEqual({ events: 1, reads: 0 });
			expect(
				await db`select from personal_change union all select from personal_batch union all select from commitment_event`,
			).toHaveLength(0);
			await verify(db, 0, 0);
			b.close();
		}),
	30000,
);

local(
	"A30 loss of authority inside publication rolls the note back",
	async () =>
		withAlertWatch(async (db, ctx) => {
			const { event, trial, calls } = example();
			const one = event(1);
			const a = await openAlertWatch(db, ctx, trial);
			if (!a) throw Error();
			await a.book();
			expect(await a.accept(one.signed)).toBe("queued");
			// Sequence increments survive rollback and witness the attempted insert.
			await db`create sequence attempted_insert`;
			await db`create function revoke_on_insert() returns trigger language plpgsql as $$
begin
update identity_source set active=false where source_id='alerts';
if found then perform nextval('attempted_insert'); end if;
return new;
end $$`;
			await db`create trigger revoke_after_save after insert on commitment_artifact for each row execute function revoke_on_insert()`;
			expect(await a.dispatch()).toBe("pending");
			expect(calls).toEqual({ events: 1, reads: 1 });
			expect(
				await db`select from attempted_insert where is_called and last_value=1`,
			).toHaveLength(1);
			expect(
				await db`select from identity_source where active and source_id='alerts'`,
			).toHaveLength(1);
			expect(
				await db`select from commitment_artifact where resource<>'report'`,
			).toHaveLength(0);
			expect(
				await db`select from delivery_receipt union all select from delivery_result`,
			).toHaveLength(0);
			a.close();
		}),
	30000,
);
