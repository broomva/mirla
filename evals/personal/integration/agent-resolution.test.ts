import { expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import type { SQL } from "bun";
import { createAgent } from "../../../apps/agent";
import { Billing } from "../../../packages/billing";
import type { Change } from "../../../packages/commitments/events";
import { Events, envelope } from "../../../packages/commitments/events";
import type { Execution } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import { pickupDecision } from "./agent-owner";
import { withPickup } from "./discovery-fixture";

const Q = "The North branch closed. Where should the hold move?";
const EW = ["East", "West"];
const NO_FILE = { file: { export: () => Promise.reject(Error("no read")) } };
const MIGS = ["022_discovery", "023_owner_decision", "024_owner_resolution"];

type Facts = { current: string | null; choices: string[]; version: number };
type Res = { batch: string; revision: string; choice: string | null };
type Case = readonly [
	"same" | "swapped" | "removed" | "resolved" | "dismissed",
	string[],
	(string | null)?,
	(string | null)?,
];

const CASES: readonly Case[] = [
	["same", EW, undefined, "East"],
	["swapped", ["South", "West"], undefined, "South"],
	["removed", []],
	["resolved", EW, "East", null],
	["dismissed", EW, null, "West"],
];

const req = (b: string, r: string, choices: string[]) => ({
	batch: b,
	revision: r,
	question: Q,
	choices,
});
const res = (b: string, r: string, c: string | null): Res => ({
	batch: b,
	revision: r,
	choice: c,
});
const sign = (k: Uint8Array, e: Execution, c: Change) =>
	createHmac("sha256", k).update(envelope(e, c)).digest();
const readRes = (db: SQL) =>
	db`select r.batch,r.revision,r.choice from worker_owner_resolution r left join worker_discovery w using(batch) order by w.version nulls last,r.batch`;

async function prepare(db: SQL, source: Execution, key: Uint8Array) {
	const dir = `${import.meta.dir}/../../../apps/worker/migrations`;
	for (const f of MIGS) await db.file(`${dir}/${f}.sql`);
	await new Billing(db).setLimit("workspace", "space", "tokens", 2);
	await db`create table catalog(revision text primary key, available jsonb not null)`;
	const [direct]: Execution[] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id) select person_id,workspace_id,goal_id,revision,'local' from identity_authority returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
	await new Events(db, () => key).book(source, {
		kind: "discovery",
		key: "pickup",
		resource: "holds",
		revision: null,
		cursor: 1,
		expiresAt: new Date(Date.now() + 180_000),
		reason: "Maintain my library hold.",
	});
	return direct;
}

async function runCase([mode, v4Choices, v2Answer, v4Answer]: Case) {
	await withPickup(true, true, 2, async (db, source, reopen) => {
		const key = randomBytes(32);
		const direct = await prepare(db, source, key);
		let calls = 0;
		const versions: number[] = [];
		const service = (client: SQL) =>
			createAgent(
				{
					db: client,
					clock: () => new Date(),
					key: () => key,
					leaseMs: 5_000,
					start() {
						throw Error("no task");
					},
					discovery: {
						maximum: 1,
						ownerSession: "local",
						ownerDecision: pickupDecision(source.personId),
						read: async (id) =>
							(await client`select body from snapshot where revision=${id}`)[0]
								?.body ?? null,
						async decide(input) {
							calls++;
							const { choices, version }: Facts = JSON.parse(input.body);
							versions.push(version);
							expect(input.notifyAllowed).toBe(true);
							return choices.length
								? { actual: 1, note: null, ask: [...choices].reverse() }
								: { actual: 1, note: null };
						},
					},
				},
				direct,
				NO_FILE,
				source,
			);
		type Agent = ReturnType<typeof service>;
		const signal = new AbortController().signal;
		const expectedRes: Res[] = [];
		async function accept(a: Agent, item: Res, retry: string | null) {
			expect(await a.confirmOwnerDecision(item)).toBe("unverified");
			expect(await a.resolveOwnerDecision(item)).toBe(true);
			expect(await a.confirmOwnerDecision(item)).toBe("recorded");
			expectedRes.push(item);
			expect(await a.currentOwnerDecision(item.batch)).toBeNull();
			const dup = { ...item, choice: retry };
			expect(await a.resolveOwnerDecision(dup)).toBe(false);
			expect(await a.confirmOwnerDecision(dup)).toBe("unverified");
		}
		async function ingest(client: SQL, version: number, choices: string[]) {
			const cur = choices.length ? "Closed" : null;
			const body = JSON.stringify({ current: cur, choices, version });
			const id = digest(body);
			await client`insert into snapshot values(${id},${body})`;
			await client`insert into catalog values(${id},${JSON.stringify(choices)}::text::jsonb)`;
			const change: Change = {
				id,
				resource: "holds",
				version,
				occurredAt: new Date(),
				parent: null,
			};
			const sig = sign(key, source, change);
			const r = await service(client).receive(change, sig);
			return { id, change, wakes: r.wakes, gaps: r.gaps };
		}

		const a0 = service(db);
		const v2 = await ingest(db, 2, EW);
		expect(v2.gaps).toEqual([]);
		expect(v2.wakes).toHaveLength(1);
		const [b2] = v2.wakes;
		expect((await a0.dispatch(signal)).status).toBe("requested");
		expect(await a0.currentOwnerDecision(b2)).toEqual(req(b2, v2.id, EW));
		if (v2Answer !== undefined)
			await accept(a0, res(b2, v2.id, v2Answer), v2Answer ? "West" : "East");

		const v4 = await ingest(db, 4, v4Choices);
		expect(v4.wakes).toEqual([]);
		expect(v4.gaps.map((g) => g.missing)).toEqual([3]);
		const [c2] = await db`select cursor from personal_commitment`;
		expect(c2.cursor).toBe(2);
		for (const saved of expectedRes)
			expect(await a0.confirmOwnerDecision(saved)).toBe("recorded");
		expect((await a0.dispatch(signal)).status).toBe("idle");
		expect(await a0.currentOwnerDecision(b2)).toBeNull();
		for (const c of ["East", null])
			expect(await a0.resolveOwnerDecision(res(b2, v2.id, c))).toBe(false);
		expect([...(await readRes(db))]).toEqual(expectedRes);

		const fresh = await reopen();
		const a1 = service(fresh);
		const v3 = await ingest(fresh, 3, ["Birch", "Maple"]);
		expect(v3.gaps).toEqual([]);
		expect(v3.wakes).toHaveLength(1);
		const [b4] = v3.wakes;
		const wake = async () => (await service(fresh).dispatch(signal)).status;
		const statuses = await Promise.all([wake(), wake(), wake(), wake()]);
		const target = v4Choices.length ? "requested" : "quiet";
		expect(statuses.filter((st) => st === target)).toHaveLength(1);
		for (const st of statuses)
			expect([target, "idle", "pending"]).toContain(st);
		expect(versions).toEqual([2, 4]);
		expect(await a1.currentOwnerDecision(b2)).toBeNull();
		for (const saved of expectedRes) {
			expect(await a1.confirmOwnerDecision(saved)).toBe("recorded");
			// Even an equivalent new question needs its own response.
			expect(await a1.confirmOwnerDecision(res(b4, v4.id, saved.choice))).toBe(
				"unverified",
			);
			expect(await a1.confirmOwnerDecision({ ...saved, revision: v4.id })).toBe(
				"unverified",
			);
			expect(await a1.confirmOwnerDecision({ ...saved, batch: b4 })).toBe(
				"unverified",
			);
		}
		const current4 = v4Choices.length ? req(b4, v4.id, v4Choices) : null;
		expect(await a1.currentOwnerDecision(b4)).toEqual(current4);
		expect([...(await readRes(fresh))]).toEqual(expectedRes);

		const pick = v4Choices[0] ?? "East";
		const stale = [
			res(b2, v2.id, "West"),
			res(b2, v4.id, pick),
			res(b4, v2.id, pick),
			res(b4, v2.id, null),
		];
		if (mode === "swapped" || mode === "removed")
			stale.push(res(b4, v4.id, "East"));
		if (mode === "removed") stale.push(res(b4, v4.id, null));
		for (const item of stale)
			expect(await a1.resolveOwnerDecision(item)).toBe(false);
		expect(await a1.currentOwnerDecision(b4)).toEqual(current4);
		expect([...(await readRes(fresh))]).toEqual(expectedRes);
		if (v4Answer !== undefined)
			await accept(a1, res(b4, v4.id, v4Answer), v4Answer ? null : "East");

		const final = await reopen();
		const a2 = service(final);
		for (const { change } of [v3, v4, v2]) {
			const replay = await a2.receive(change, sign(key, source, change));
			expect(replay).toEqual({ wakes: [], gaps: [] });
		}
		for (const saved of expectedRes)
			expect(await a2.confirmOwnerDecision(saved)).toBe("recorded");
		const idle = await a2.dispatch(signal);
		expect(idle).toEqual({ status: "idle", gaps: [] });
		for (const b of [b2, b4])
			expect(await a2.currentOwnerDecision(b)).toBeNull();
		expect(await a2.resolveOwnerDecision(res(b4, v4.id, null))).toBe(false);
		expect({ calls, versions }).toEqual({ calls: 2, versions: [2, 4] });
		const [meta] =
			await final`select (select cursor from personal_commitment) as cursor,
 (select jsonb_agg(version order by version) from personal_change) as versions,
 (select count(*)::int from billing_usage) as charges,
 (select bool_and(grant_revision=${source.grantRevision}) from billing_usage) as original,
 (select count(*)::int from commitment_goal)+(select count(*)::int from commitment_task)
 +(select count(*)::int from commitment_effect)+(select count(*)::int from local_effect) as effects`;
		expect(meta).toEqual({
			cursor: 4,
			versions: [2, 3, 4],
			charges: 2,
			original: true,
			effects: 0,
		});
		const base = { state: "done", note: null, spent: 1, held: 0 };
		const ledger =
			await final`select w.batch,w.version,w.revision,w.state,w.note,u.spent::int as spent,u.held::int as held from worker_discovery w join billing_usage u on u.operation_id=w.operation order by w.version`;
		expect([...ledger]).toEqual([
			{ ...base, batch: b2, version: 2, revision: v2.id },
			{ ...base, batch: b4, version: 4, revision: v4.id },
		]);
		const balances =
			await final`select kind,spent,reserved,available from billing_balances where resource='tokens' order by kind`;
		expect([...balances]).toEqual([
			{ kind: "person", spent: 2, reserved: 0, available: 0 },
			{ kind: "workspace", spent: 2, reserved: 0, available: 0 },
		]);
		const decisions =
			await final`select q.batch,q.owner_id as owner,q.revision,q.question,q.choices from worker_owner_decision q left join worker_discovery w using(batch) order by w.version nulls last,q.batch`;
		const kept = [{ ...req(b2, v2.id, EW), owner: source.personId }];
		if (v4Choices.length)
			kept.push({ ...req(b4, v4.id, v4Choices), owner: source.personId });
		expect([...decisions]).toEqual(kept);
		expect([...(await readRes(final))]).toEqual(expectedRes);
	});
}

for (const c of CASES)
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A38 owner resolution / ${c[0]}`,
		() => runCase(c),
		30_000,
	);
