import { expect, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { Goals } from "../../../packages/commitments/goals";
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
				expect(await b.dispatch()).toBe("pending");
				b.close();
				const c = await openAlertWatch(db, ctx, trial);
				if (cut === "local") expect(c).toBeNull();
				else {
					if (!c) throw Error();
					expect(await c.accept(one.signed)).toBe(
						cut === "receipt" ? "pending" : "duplicate",
					);
					expect(await c.dispatch()).toBe(
						cut === "receipt" ? "pending" : "idle",
					);
					c.close();
				}
				expect(calls).toEqual({
					events: 1,
					reads: cut === "local" || cut === "receipt" ? 0 : 1,
				});
				await verify(db, cut === "local" || cut === "receipt" ? 0 : 1, 0);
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
			expect(await b.dispatch()).toBe("pending");
			expect(calls).toEqual({ events: 1, reads: 0 });
			b.close();
			expect(await db`select from personal_change`).toHaveLength(0);
			await verify(db, 0, 0);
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
			const b = await openAlertWatch(db, ctx, trial);
			if (!b) throw Error();
			expect(await b.dispatch()).toBe("pending");
			await checkPublication(db, 0);
			b.close();
		}),
	30000,
);

async function interrupt(
	db: import("bun").SQL,
	ctx: Parameters<typeof openAlertWatch>[1],
) {
	const fixture = example();
	const one = fixture.event(1);
	const a = await openAlertWatch(db, ctx, fixture.trial);
	if (!a) throw Error();
	await a.book();
	await db`alter table personal_change add constraint cut_before_intake check(false)`;
	await expect(a.accept(one.signed)).rejects.toThrow("cut_before_intake");
	a.close();
	await db`alter table personal_change drop constraint cut_before_intake`;
	const [original] =
		await db`select receipt from provider_alert_event where outcome='allowed' and event_id=${one.eventId}`;
	expect(original.receipt).toBeTruthy();
	return { ...fixture, one, receipt: original.receipt };
}

local(
	"A30 repair one missing intake before resubmitting its successor",
	async () =>
		withAlertWatch(async (db, ctx) => {
			const { event, trial, calls, one, receipt, revision } = await interrupt(
				db,
				ctx,
			);
			const two = event(2);
			async function open() {
				const w = await openAlertWatch(db, ctx, trial);
				if (!w) throw Error();
				return w;
			}
			const a = await open(),
				b = await open();
			expect(await a.dispatch()).toBe("pending");
			expect(await a.accept(two.signed)).toBe("pending");
			expect(await a.accept(event(1).signed)).toBe("pending");
			expect(await a.accept({ ...one.signed, signature: "0".repeat(64) })).toBe(
				"pending",
			);
			expect(calls).toEqual({ events: 1, reads: 0 });
			const race = await Promise.all([
				a.accept(one.signed),
				b.accept(one.signed),
				b.accept(two.signed),
			]);
			if (!race.includes("queued")) race.push(await a.accept(one.signed));
			expect(race.filter((x) => x === "queued")).toHaveLength(1);
			a.close();
			b.close();
			const c = await open();
			expect(await c.accept(one.signed)).toBe("duplicate");
			expect(await c.accept(two.signed)).toBe("pending");
			expect(calls).toEqual({ events: 1, reads: 1 });
			expect(await db`select event_id from personal_change`).toEqual([
				{ event_id: JSON.stringify([one.eventId, 1, revision, receipt]) },
			]);
			expect(await c.dispatch()).toBe("waiting");
			await verify(db, 1, 1);
			expect(await c.accept(two.signed)).toBe("queued");
			c.close();
			const d = await open();
			expect(await d.dispatch()).toBe("waiting");
			for (const x of [two, one])
				expect(await d.accept(x.signed)).toBe("duplicate");
			expect(await d.dispatch()).toBe("idle");
			expect(calls).toEqual({ events: 2, reads: 3 });
			const notes =
				await db`select artifact::jsonb as note from commitment_artifact where current and resource like 'alert/%' order by artifact::jsonb->>'cursor'`;
			expect(notes).toHaveLength(2);
			expect(notes[0].note).toMatchObject({
				id: one.eventId,
				revision,
				receipt,
				cursor: 1,
			});
			expect(notes[1].note).toMatchObject({
				id: two.eventId,
				revision,
				cursor: 2,
			});
			expect(
				await db`select from commitment_event where processed`,
			).toHaveLength(2);
			await verify(db, 2, 2);
			d.close();
		}),
	30000,
);

for (const cut of [
	"local",
	"remote",
	"changed",
	"missing",
	"scope",
	"substitute",
	"lost settlement",
	"lost ledger",
	"during read",
	"proof race",
	"outage",
]) {
	local(
		`A30 refuse intake repair on ${cut}`,
		async () =>
			withAlertWatch(async (db, ctx) => {
				const { event, one, calls, trial, page } = await interrupt(db, ctx);
				if (cut === "missing") await db`delete from alert_broker`;
				if (cut === "scope")
					await db`update provider_alert_event set scope='different'`;
				if (cut === "substitute")
					await db`update provider_alert_event set receipt=(select id from alert_broker where id<>receipt and outcome='completed' limit 1)`;
				if (cut === "lost settlement") await db`delete from alert_settlement`;
				if (cut === "lost ledger") await db`delete from provider_alert_event`;
				trial.send = async () => {
					calls.reads++;
					if (cut === "remote") return new Response(null, { status: 403 });
					if (cut === "outage") throw Error("offline");
					if (cut === "during read")
						await db`update identity_source set active=false where source_id='alerts'`;
					if (cut === "proof race") await db`delete from alert_broker`;
					if (cut === "changed") {
						const item = { ...page.items[0], state: "closed" };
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
					}
					return Response.json(page);
				};
				const b = await openAlertWatch(db, ctx, trial);
				if (!b) throw Error();
				if (cut === "local")
					await db`update identity_source set active=false where source_id='alerts'`;
				expect(await b.accept(one.signed)).toBe("pending");
				expect(await b.accept(event(2).signed)).toBe("pending");
				expect(await b.dispatch()).toBe("pending");
				expect(calls.events).toBe(1);
				expect(calls.reads).toBe(
					["remote", "outage", "changed", "during read", "proof race"].includes(
						cut,
					)
						? 1
						: 0,
				);
				expect(
					await db`select from personal_change union all select from personal_batch union all select from commitment_event`,
				).toHaveLength(0);
				await verify(db, 0, 0);
				b.close();
			}),
		30000,
	);
}

local(
	"A30 withdrawal inside repaired intake rolls back the change and wake",
	async () =>
		withAlertWatch(async (db, ctx) => {
			const { one, trial, calls } = await interrupt(db, ctx);
			const w = await openAlertWatch(db, ctx, trial);
			if (!w) throw Error();
			await db`create sequence attempted_change`;
			await db`create function withdraw() returns trigger language plpgsql as $$
 begin
 update identity_source set active=false where source_id='alerts';
 if found then perform nextval('attempted_change'); end if;
 return new;
 end $$`;
			await db`create trigger withdraw after insert on personal_change for each row execute function withdraw()`;
			expect(await w.accept(one.signed)).toBe("pending");
			expect(
				await db`select from attempted_change where is_called and last_value=1`,
			).toHaveLength(1);
			expect(
				await db`select from personal_change union all select from personal_batch union all select from commitment_event`,
			).toHaveLength(0);
			await verify(db, 0, 0);
			await db`drop trigger withdraw on personal_change`;
			expect(await w.accept(one.signed)).toBe("queued");
			expect(await w.dispatch()).toBe("waiting");
			expect(calls).toEqual({ events: 1, reads: 3 });
			await verify(db, 1, 1);
			w.close();
		}),
	30000,
);

local(
	"A30 repaired intake cannot spend beyond the shared spending limit",
	async () =>
		withAlertWatch(async (db, ctx) => {
			const { one, trial, calls } = await interrupt(db, ctx);
			const w = await openAlertWatch(db, ctx, trial);
			if (!w) throw Error();
			await db`update billing_limits set ceiling=1`;
			expect(await w.accept(one.signed)).toBe("queued");
			expect(await w.dispatch()).toBe("pending");
			expect(
				await db`select from commitment_artifact where resource like 'alert/%'`,
			).toHaveLength(0);
			expect(
				await db`select from billing_usage where spent=1 and held=0`,
			).toHaveLength(1);
			expect(await db`select from billing_usage`).toHaveLength(1);
			expect(calls).toEqual({ events: 1, reads: 1 });
			w.close();
		}),
	30000,
);

local(
	"A30 disconnect during receipt confirmation prevents publication",
	async () =>
		withAlertWatch(async (db, ctx) => {
			const { event, trial, calls } = example();
			const w = await openAlertWatch(db, ctx, trial);
			if (!w) throw Error();
			await w.book();
			const one = event(1);
			expect(await w.accept(one.signed)).toBe("queued");
			const observer = await openAlertWatch(db, ctx, trial);
			if (!observer) throw Error();
			let dispatched: ReturnType<typeof w.dispatch> | undefined;
			await db.begin(async (tx) => {
				await tx`select from provider_alert_event for update`;
				dispatched = w.dispatch();
				const deadline = Date.now() + 5000;
				while (true) {
					const [blocked] =
						await tx`select from pg_stat_activity where datname=current_database() and pg_backend_pid()=any(pg_blocking_pids(pid))`;
					if (blocked) break;
					if (Date.now() > deadline) throw Error("No receipt lock wait");
					await Bun.sleep(10);
				}
				expect(await observer.dispatch()).toBe("pending");
				expect(
					await db`select from billing_usage where held=1 and spent is null`,
				).toHaveLength(1);
				observer.close();
				w.close();
			});
			expect(await dispatched).toBe("pending");
			expect(
				await db`select from commitment_artifact where resource like 'alert/%'`,
			).toHaveLength(0);
			const a = await openAlertWatch(db, ctx, trial);
			const b = await openAlertWatch(db, ctx, trial);
			if (!a || !b) throw Error();
			expect(await Promise.all([a.dispatch(), b.dispatch()])).toEqual([
				"pending",
				"pending",
			]);
			expect(await a.dispatch()).toBe("pending");
			expect(await b.accept(one.signed)).toBe("duplicate");
			await checkPublication(db, 0);
			expect(
				await db`select from commitment_effect where capability='publish' and evidence::jsonb->>'evidence'='rolled-back'`,
			).toHaveLength(1);
			expect(calls).toEqual({ events: 1, reads: 1 });
			const before = await originalCharges(db);
			expect(await a.resume(event(1).signed)).toBe("pending");
			expect(await a.resume({ ...one.signed, signature: "0".repeat(64) })).toBe(
				"pending",
			);
			const race = await Promise.all([
				a.resume(one.signed),
				b.resume(one.signed),
			]);
			expect(race.sort()).toEqual(["pending", "queued"]);
			const two = event(2);
			expect(await a.accept(two.signed)).toBe("pending");
			a.close();
			b.close();
			const send = trial.send;
			const during: string[] = [];
			trial.send = async (...args) => {
				if (calls.reads === 1) {
					const concurrent = await openAlertWatch(db, ctx, trial);
					if (!concurrent) throw Error();
					during.push(await concurrent.accept(two.signed));
					concurrent.close();
				}
				return send(...args);
			};
			const c = await openAlertWatch(db, ctx, trial),
				d = await openAlertWatch(db, ctx, trial);
			if (!c || !d) throw Error();
			expect(await c.resume(one.signed)).toBe("pending");
			const results = await Promise.all([c.dispatch(), d.dispatch()]);
			expect(results).toContain("waiting");
			expect(await d.dispatch()).toBe("idle");
			expect(await d.resume(one.signed)).toBe("pending");
			expect(await c.accept(one.signed)).toBe("duplicate");
			expect(calls).toEqual({ events: 1, reads: 2 });
			expect(during).toEqual(["pending"]);
			await resumed(db, 5, 1);
			expect(await c.accept(two.signed)).toBe("queued");
			expect(await d.dispatch()).toBe("waiting");
			expect(await c.dispatch()).toBe("idle");
			expect(calls).toEqual({ events: 2, reads: 3 });
			await resumed(db, 8, 2);
			expect(await originalCharges(db)).toEqual(before);
			c.close();
			d.close();
		}),
	30000,
);

async function checkPublication(db: import("bun").SQL, notes: number) {
	expect(await db`select from commitment_effect`).toHaveLength(2);
	expect(
		await db`select from billing_usage where spent=1 and held=0 and state='settled'`,
	).toHaveLength(2);
	expect(
		await db`select from billing_balances where spent=2 and reserved=0`,
	).toHaveLength(2);
	expect(
		await db`select from commitment_artifact where resource like 'alert/%'`,
	).toHaveLength(notes);
	expect(
		await db`select from delivery_receipt union all select from delivery_result`,
	).toHaveLength(0);
}

for (const cut of ["commit", "lost proof", "changed artifact", "revoked"]) {
	local(
		`A30 lost publication acknowledgement: ${cut}`,
		async () =>
			withAlertWatch(async (db, ctx) => {
				const { event, trial, calls } = example();
				const one = event(1),
					two = event(2);
				const w = await openAlertWatch(db, ctx, {
					...trial,
					afterPublication() {
						throw Error("lost acknowledgement");
					},
				});
				if (!w) throw Error();
				await w.book();
				expect(await w.accept(one.signed)).toBe("queued");
				expect(await w.dispatch()).toBe("pending");
				w.close();
				const [original] =
					await db`select operation_id,version from alert_publication`;
				expect(original.version).toBeTruthy();
				const a = await openAlertWatch(db, ctx, trial),
					b = await openAlertWatch(db, ctx, trial);
				if (!a || !b) throw Error();
				expect(await a.resume(one.signed)).toBe("pending");
				if (cut === "lost proof") await db`delete from alert_publication`;
				if (cut === "changed artifact")
					await db`update commitment_artifact set artifact='other' where version=${original.version}`;
				if (cut === "revoked")
					await db`update identity_source set active=false where source_id='alerts'`;
				expect(await a.accept(two.signed)).toBe("pending");
				const results = await Promise.all([a.dispatch(), b.dispatch()]);
				if (cut === "commit") {
					expect(results).toContain("waiting");
					expect(await b.accept(one.signed)).toBe("duplicate");
					expect(await a.dispatch()).toBe("idle");
					await checkPublication(db, 1);
					const [row] =
						await db`select evidence from commitment_effect where operation_id=${original.operation_id}`;
					expect(JSON.parse(row.evidence)).toEqual({
						evidence: original.operation_id,
						artifact: original.version,
					});
				} else {
					expect(results).toEqual(["pending", "pending"]);
					expect(await a.dispatch()).toBe("pending");
					expect(
						await db`select from billing_usage where operation_id=${original.operation_id} and held=1 and spent is null`,
					).toHaveLength(1);
					expect(
						await db`select from commitment_effect where evidence is null`,
					).toHaveLength(1);
				}
				expect(calls).toEqual({ events: 1, reads: 1 });
				expect(
					await db`select from commitment_artifact where resource like 'alert/%'`,
				).toHaveLength(1);
				expect(
					await db`select from delivery_receipt union all select from delivery_result`,
				).toHaveLength(0);
				if (cut === "commit") {
					expect(await a.accept(two.signed)).toBe("queued");
					expect(await b.dispatch()).toBe("waiting");
					expect(await a.dispatch()).toBe("idle");
					expect(calls).toEqual({ events: 2, reads: 2 });
					expect(
						await db`select from billing_balances where spent=5 and reserved=0`,
					).toHaveLength(2);
					expect(
						await db`select from commitment_artifact where resource like 'alert/%'`,
					).toHaveLength(2);
				}
				a.close();
				b.close();
			}),
		30000,
	);
}

function originalCharges(db: import("bun").SQL) {
	return db`select operation_id,evidence,spent,held from commitment_effect join billing_usage using(operation_id)
 where evidence::jsonb->>'evidence'='rolled-back' order by operation_id`;
}

async function resumed(db: import("bun").SQL, spent: number, notes: number) {
	expect(
		await db`select from billing_usage where spent=1 and held=0 and state='settled' and not invalid`,
	).toHaveLength(spent);
	expect(
		await db`select from billing_balances where spent=${spent} and reserved=0`,
	).toHaveLength(2);
	expect(
		await db`select from commitment_artifact where resource like 'alert/%'`,
	).toHaveLength(notes);
	const saved =
		await db`select a.version,a.resource,a.artifact,p.change_id,f.evidence from commitment_artifact a join alert_publication p using(version)
 join commitment_effect f using(operation_id) where a.current and not a.conflict`;
	expect(saved).toHaveLength(notes);
	for (const row of saved) {
		const [id, cursor, revision, receipt] = JSON.parse(row.change_id);
		expect(row.resource).toBe(`alert/${id}`);
		expect(JSON.parse(row.artifact)).toMatchObject({
			id,
			cursor,
			revision,
			receipt,
		});
		expect(JSON.parse(row.evidence).artifact).toBe(row.version);
	}
	expect(
		await db`select from delivery_receipt union all select from delivery_result`,
	).toHaveLength(0);
}

for (const cut of [
	"short budget",
	"withdrawal",
	"changed",
	"lost proof",
	"second rollback",
	"lost acknowledgement",
	"revised mandate",
]) {
	local(
		`A30 explicit resume: ${cut}`,
		async () =>
			withAlertWatch(async (db, ctx) => {
				const { trial, event, calls, page } = example();
				const one = event(1);
				const a = await openAlertWatch(db, ctx, trial);
				if (!a) throw Error();
				await a.book();
				expect(await a.accept(one.signed)).toBe("queued");
				await db`alter table commitment_artifact add constraint interrupt_note check(resource='report')`;
				expect(await a.dispatch()).toBe("pending");
				expect(await a.resume(one.signed)).toBe("pending");
				expect(await a.dispatch()).toBe("pending");
				a.close();
				const prior = await originalCharges(db);
				expect(prior).toHaveLength(1);
				if (cut !== "second rollback")
					await db`alter table commitment_artifact drop constraint interrupt_note`;
				if (cut === "lost acknowledgement")
					trial.afterPublication = () => {
						throw Error("lost acknowledgement");
					};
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
				const b = await openAlertWatch(db, ctx, trial);
				if (!b) throw Error();
				if (cut === "short budget")
					await db`update billing_limits set ceiling=4 where kind='workspace'`;
				if (cut === "lost proof") await db`delete from alert_publication`;
				if (cut === "revised mandate")
					await db`update commitment_goal set revision=revision+1`;
				if (["short budget", "lost proof", "revised mandate"].includes(cut)) {
					expect(await b.resume(one.signed)).toBe("pending");
					expect(
						await db`select from commitment_event where not processed`,
					).toHaveLength(0);
					await resumed(db, 2, 0);
					expect(calls).toEqual({ events: 1, reads: 1 });
				} else {
					expect(await b.resume(one.signed)).toBe("queued");
					if (cut === "withdrawal")
						await db`update identity_source set active=false where source_id='alerts'`;
					expect(await b.dispatch()).toBe("pending");
					expect(await b.resume(one.signed)).toBe("pending");
					if (cut === "second rollback") {
						await db`alter table commitment_artifact drop constraint interrupt_note`;
						expect(await b.dispatch()).toBe("pending");
						await resumed(db, 4, 0);
						expect(await b.resume(one.signed)).toBe("queued");
						expect(await b.dispatch()).toBe("waiting");
						expect(await b.dispatch()).toBe("idle");
						await resumed(db, 7, 1);
					} else if (cut === "lost acknowledgement") {
						expect(await b.dispatch()).toBe("waiting");
						expect(await b.resume(one.signed)).toBe("pending");
						expect(await b.dispatch()).toBe("idle");
						await resumed(db, 4, 1);
					} else {
						expect(await b.dispatch()).toBe("pending");
						await resumed(db, cut === "changed" ? 5 : 2, 0);
					}
					expect(calls).toEqual({
						events: 1,
						reads: cut === "withdrawal" ? 1 : cut === "second rollback" ? 3 : 2,
					});
				}
				expect(await originalCharges(db)).toContainEqual(prior[0]);
				b.close();
			}),
		30000,
	);
}

async function budgetCase(
	db: import("bun").SQL,
	ctx: Parameters<typeof openAlertWatch>[1],
	retry: boolean,
	cap: number,
) {
	const { event, trial, calls } = example();
	const one = event(1),
		two = event(2);
	async function open() {
		const w = await openAlertWatch(db, ctx, trial);
		if (!w) throw Error();
		return w;
	}
	const w = await open();
	await w.book();
	expect(await w.accept(one.signed)).toBe("queued");
	if (retry) {
		await db`alter table commitment_artifact add constraint budget_cut check(resource='report')`;
		expect(await w.dispatch()).toBe("pending");
		expect(await w.dispatch()).toBe("pending");
		await db`alter table commitment_artifact drop constraint budget_cut`;
		expect(await w.resume(one.signed)).toBe("queued");
	}
	await db`update billing_limits set ceiling=${cap} where kind='workspace'`;
	const initial = await w.dispatch();
	w.close();
	return { open, one, two, calls, initial };
}

for (const retry of [false, true])
	for (const units of [0, 1, 2, 3]) {
		const cap = units + (retry ? 2 : 0);
		local(
			`A30 funding after queue: ${retry ? "resumed" : "initial"} cap ${cap}`,
			async () =>
				withAlertWatch(async (db, ctx) => {
					const { open, one, two, calls, initial } = await budgetCase(
						db,
						ctx,
						retry,
						cap,
					);
					const committed = units >= 2;
					expect(initial).toBe(units === 3 ? "waiting" : "pending");
					await resumed(db, cap, committed ? 1 : 0);
					const snapshot = () =>
						db`select operation_id,evidence,spent,held from commitment_effect full join billing_usage using(operation_id) order by operation_id`;
					const before = await snapshot();
					const originalCalls = { ...calls };
					const a = await open(),
						b = await open();
					expect(await a.resume(one.signed)).toBe("pending");
					await db`update billing_limits set ceiling=12 where kind='workspace'`;
					expect(await a.dispatch()).toBe(committed ? "idle" : "pending");
					expect(await a.accept(one.signed)).toBe("duplicate");
					expect(await snapshot()).toEqual(before);
					expect(calls).toEqual(originalCalls);
					const race = await Promise.all([
						a.resume(one.signed),
						b.resume(one.signed),
					]);
					expect(race.sort()).toEqual([
						"pending",
						committed ? "pending" : "queued",
					]);
					a.close();
					b.close();
					const c = await open(),
						d = await open();
					if (!committed) {
						expect(await c.accept(two.signed)).toBe("pending");
						expect(await Promise.all([c.dispatch(), d.dispatch()])).toContain(
							"waiting",
						);
					}
					expect(await c.dispatch()).toBe("idle");
					expect(await c.resume(one.signed)).toBe("pending");
					expect(calls).toEqual({ events: 1, reads: retry ? 2 : 1 });
					const spent = committed ? cap : retry ? 5 : 3;
					await resumed(db, spent, 1);
					const after = await snapshot();
					for (const row of before) expect(after).toContainEqual(row);
					expect(await c.accept(two.signed)).toBe("queued");
					expect(await d.dispatch()).toBe("waiting");
					expect(await c.dispatch()).toBe("idle");
					await resumed(db, spent + 3, 2);
					expect(calls).toEqual({ events: 2, reads: retry ? 3 : 2 });
					c.close();
					d.close();
				}),
			30000,
		);
	}

for (const cut of [
	"missing",
	"authority",
	"revision",
	"pause",
	"after queue",
	"second stop",
	"missing rollback",
]) {
	local(
		`A30 funding proof: ${cut}`,
		async () =>
			withAlertWatch(async (db, ctx) => {
				const retry = cut === "missing rollback";
				const cap = retry ? 3 : 1;
				const { open, one, two, calls } = await budgetCase(db, ctx, retry, cap);
				const a = await open();
				await db`update billing_limits set ceiling=12 where kind='workspace'`;
				expect(await a.accept(two.signed)).toBe("pending");
				expect(await a.resume(two.signed)).toBe("pending");
				expect(
					await a.resume({ ...one.signed, signature: "0".repeat(64) }),
				).toBe("pending");
				if (cut === "missing") {
					await db`delete from alert_turn where stage='budget'`;
					expect(await a.accept(two.signed)).toBe("pending");
				}
				if (cut === "authority")
					await db`update identity_source set active=false where source_id='alerts'`;
				if (cut === "pause") await new Goals(db).steer(ctx.root, 1, "pause");
				if (cut === "revision")
					await new Goals(db).steer(ctx.root, 1, {
						outcome: "Record only future changes",
						deadline: new Date(Date.now() + 60000),
					});
				if (cut === "missing rollback") await db`delete from alert_publication`;
				if (cut === "after queue" || cut === "second stop") {
					expect(await a.resume(one.signed)).toBe("queued");
					if (cut === "after queue")
						await db`update identity_source set active=false where source_id='alerts'`;
					else
						await db`update billing_limits set ceiling=1 where kind='workspace'`;
				}
				expect(await a.resume(one.signed)).toBe("pending");
				expect(await a.dispatch()).toBe("pending");
				expect(calls).toEqual({ events: 1, reads: retry ? 1 : 0 });
				await resumed(db, cap, 0);
				if (cut === "second stop") {
					await db`update billing_limits set ceiling=12 where kind='workspace'`;
					expect(await a.dispatch()).toBe("pending");
					expect(await a.resume(one.signed)).toBe("queued");
					expect(await a.dispatch()).toBe("waiting");
					expect(await a.dispatch()).toBe("idle");
					await resumed(db, 3, 1);
				}
				a.close();
			}),
		30000,
	);
}

local(
	"A30 rollback after funding recovery holds the successor until publication",
	async () =>
		withAlertWatch(async (db, ctx) => {
			const { open, one, two, calls } = await budgetCase(db, ctx, false, 1);
			await db`update billing_limits set ceiling=12 where kind='workspace'`;
			const a = await open();
			expect(await a.resume(one.signed)).toBe("queued");
			await db`alter table commitment_artifact add constraint funding_cut check(resource='report')`;
			expect(await a.dispatch()).toBe("pending");
			a.close();
			await db`alter table commitment_artifact drop constraint funding_cut`;
			const b = await open();
			expect(await b.dispatch()).toBe("pending");
			await resumed(db, 2, 0);
			expect(await b.accept(two.signed)).toBe("pending");
			expect(await b.resume(one.signed)).toBe("queued");
			expect(await b.dispatch()).toBe("waiting");
			expect(await b.dispatch()).toBe("idle");
			await resumed(db, 5, 1);
			expect(calls).toEqual({ events: 1, reads: 2 });
			expect(await b.accept(two.signed)).toBe("queued");
			b.close();
		}),
);
