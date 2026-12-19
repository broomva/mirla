import { describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import type { SQL } from "bun";
import { type AgentHost, createAgent } from "../../../apps/agent";
import { Billing } from "../../../packages/billing";
import {
	type Change,
	Events,
	envelope,
} from "../../../packages/commitments/events";
import type { Execution } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import { withPickup } from "./discovery-fixture";

const REASON = "Keep pickup private.";

type DiscoveryAdapter = NonNullable<AgentHost["discovery"]>;

interface DiscoveryRow {
	batch: string;
	revision: string;
	operation: string | null;
	state: string;
	note: string | null;
}

interface BillingReceiptRow {
	operation_id: string;
	person_id: string;
	workspace_id: string;
	goal_id: string;
	grant_revision: string;
	resource: string;
	state: string;
	maximum: number;
	spent: number | null;
	invalid: boolean;
}

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

async function prepare(db: SQL, source: Execution, key: Uint8Array) {
	await db.file(
		`${import.meta.dir}/../../../apps/worker/migrations/022_discovery.sql`,
	);
	const [direct] = await db<Execution[]>`
		insert into identity_execution(person_id, workspace_id, goal_id, grant_revision, session_id)
		select person_id, workspace_id, goal_id, revision, 'local' from identity_authority
		returning execution_id as "executionId", person_id as "personId",
			workspace_id as "workspaceId", goal_id as "goalId",
			grant_revision as "grantRevision", source_id as "sourceId"
	`;
	const events = new Events(db, () => key);
	await events.book(source, {
		kind: "discovery",
		key: "pickup",
		resource: "holds",
		revision: null,
		cursor: 1,
		expiresAt: new Date(Date.now() + 180_000),
		reason: REASON,
	});
	return direct;
}

function makeChange(body: string, resource = "holds"): Change {
	return {
		id: digest(body),
		resource,
		version: 2,
		occurredAt: new Date(),
		parent: null,
	};
}

function sign(key: Uint8Array, source: Execution, change: Change) {
	return createHmac("sha256", key).update(envelope(source, change)).digest();
}

function snapshotReader(db: SQL, onRead?: (revision: string) => Promise<void>) {
	return async (revision: string) => {
		const [row] =
			await db`select body from snapshot where revision=${revision}`;
		if (onRead) await onRead(revision);
		return (row?.body as string | undefined) ?? null;
	};
}

function makeFactory(
	direct: Execution,
	source: Execution,
	key: Uint8Array,
	buildDiscovery?: (db: SQL) => DiscoveryAdapter,
) {
	let starts = 0;
	const agent = (db: SQL) =>
		createAgent(
			{
				db,
				clock: () => new Date(),
				key: () => key,
				leaseMs: 5_000,
				discovery: buildDiscovery?.(db),
				start() {
					starts++;
					throw Error("unexpected inference");
				},
			},
			direct,
			{
				file: {
					export() {
						throw Error("unexpected read");
					},
				},
			},
			source,
		);
	return { agent, starts: () => starts };
}

async function inspect(db: SQL) {
	for (const table of [
		"commitment_goal",
		"commitment_task",
		"commitment_effect",
	] as const) {
		expect((await db`select from ${db(table)}`).length).toBe(0);
	}
	const discoveries = await db<DiscoveryRow[]>`
		select batch, revision, operation, state, note
		from worker_discovery
		order by batch
	`;
	const receipts = await db<BillingReceiptRow[]>`
		select operation_id, person_id, workspace_id, goal_id, grant_revision,
			resource, state, maximum::float8 as maximum, spent::float8 as spent, invalid
		from billing_receipts
		order by operation_id
	`;
	return {
		discoveries: [...discoveries],
		receipts: [...receipts],
	};
}

function settledReceipt(source: Execution, batch: string): BillingReceiptRow {
	return {
		operation_id: `discovery/${batch}`,
		person_id: source.personId,
		workspace_id: source.workspaceId,
		goal_id: source.goalId,
		grant_revision: source.grantRevision,
		resource: "tokens",
		state: "settled",
		maximum: 1,
		spent: 1,
		invalid: false,
	};
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38 opt-in agent discovery",
	() => {
		for (const trial of [
			"noted",
			"quiet",
			"default",
			"unrelated",
			"budget",
			"missing",
			"mismatch",
			"ambiguous",
		]) {
			test(
				trial,
				async () =>
					withPickup(
						true,
						true,
						trial === "budget" ? 0 : 1,
						async (db, source, reopen) => {
							const key = randomBytes(32);
							const direct = await prepare(db, source, key);
							const body = JSON.stringify({
								current: "East",
								choices: [],
								catalog: 2,
							});
							const change = makeChange(
								body,
								trial === "unrelated" ? "catalog" : "holds",
							);
							if (trial !== "missing")
								await db`insert into snapshot values(${change.id},${trial === "mismatch" ? "wrong" : body})`;
							const seen: unknown[] = [];
							let reads = 0;
							const { agent, starts } = makeFactory(
								direct,
								source,
								key,
								trial === "default"
									? undefined
									: (client) => ({
											maximum: 1,
											read: snapshotReader(client, async () => {
												reads++;
											}),
											async decide(input) {
												seen.push(input);
												if (trial === "ambiguous")
													throw Error("Lost inference acknowledgement");
												return {
													actual: 1,
													note: trial === "quiet" ? null : "private East",
												};
											},
										}),
							);
							const signal = new AbortController().signal;
							const initial = agent(db);
							const signature = sign(key, source, change);
							const receipt = await initial.receive(change, signature);
							expect(receipt.wakes).toHaveLength(trial === "unrelated" ? 0 : 1);
							const [batch] = receipt.wakes;
							const idle = trial === "default" || trial === "unrelated";
							const restore = ["missing", "mismatch", "budget"].includes(trial);
							const pending = trial === "ambiguous";
							const first = await initial.dispatch(signal);
							expect(first.status).toBe(
								idle
									? "idle"
									: trial === "budget"
										? "budget"
										: restore || pending
											? "pending"
											: trial,
							);
							if (restore) {
								const blocked = await reopen();
								expect((await agent(blocked).dispatch(signal)).status).toBe(
									first.status,
								);
								expect(seen).toHaveLength(0);
								expect(await inspect(blocked)).toEqual({
									discoveries: [
										{
											batch,
											revision: change.id,
											operation: null,
											state: "ready",
											note: null,
										},
									],
									receipts: [],
								});
								if (trial === "budget")
									await new Billing(blocked).setLimit(
										"person",
										source.personId,
										"tokens",
										1,
									);
								else
									await blocked`insert into snapshot values(${change.id},${body}) on conflict(revision) do update set body=excluded.body`;
								expect((await agent(blocked).dispatch(signal)).status).toBe(
									"noted",
								);
							}
							const fresh = await reopen();
							const restarted = agent(fresh);
							expect(await restarted.receive(change, signature)).toEqual({
								wakes: [],
								gaps: [],
							});
							expect((await restarted.dispatch(signal)).status).toBe(
								pending ? "pending" : "idle",
							);
							const state = await inspect(fresh);
							expect(starts()).toBe(0);
							if (idle) {
								expect(seen).toEqual([]);
								expect(reads).toBe(0);
								expect(state).toEqual({ discoveries: [], receipts: [] });
								expect(
									(await new Events(fresh, () => key).discover(source))?.batch,
								).toBe(batch);
								return;
							}
							expect(seen).toEqual([
								{
									resource: "holds",
									reason: REASON,
									revision: change.id,
									body,
								},
							]);
							const charge = settledReceipt(source, batch);
							expect(state.receipts).toEqual([
								pending ? { ...charge, state: "pending", spent: null } : charge,
							]);
							expect(state.discoveries).toEqual([
								{
									batch,
									revision: change.id,
									operation: charge.operation_id,
									state: pending ? "started" : "done",
									note: pending || trial === "quiet" ? null : "private East",
								},
							]);
						},
					),
				15000,
			);
		}
		test(
			"serializes competing dispatches and ignores duplicate deliveries",
			async () =>
				withPickup(true, true, 1, async (db, source, reopen) => {
					const key = randomBytes(32);
					const direct = await prepare(db, source, key);
					const body = JSON.stringify({
						current: "East",
						choices: [],
						catalog: 2,
					});
					const change = makeChange(body);
					await db`insert into snapshot values(${change.id}, ${body})`;

					let waiting = 0;
					let decisions = 0;
					const ready = deferred();
					const inFlight = deferred();
					const release = deferred();

					const { agent, starts } = makeFactory(direct, source, key, (d) => ({
						maximum: 1,
						read: snapshotReader(d, async () => {
							if (waiting < 2) {
								waiting++;
								if (waiting === 2) ready.resolve();
								await ready.promise;
							}
						}),
						async decide() {
							decisions++;
							inFlight.resolve();
							await release.promise;
							return { actual: 1, note: "private East" };
						},
					}));

					const signal = new AbortController().signal;
					const firstAgent = agent(db);
					const secondAgent = agent(db);
					const thirdAgent = agent(db);
					const receipt = await firstAgent.receive(
						change,
						sign(key, source, change),
					);
					expect(receipt.wakes).toHaveLength(1);
					const [batch] = receipt.wakes;

					const competing = Promise.all([
						firstAgent.dispatch(signal),
						secondAgent.dispatch(signal),
					]);
					const entered = await Promise.race([
						inFlight.promise.then(() => true),
						competing.then(() => false),
					]);
					expect(entered).toBe(true);

					let mid: Awaited<ReturnType<typeof thirdAgent.dispatch>>;
					try {
						mid = await thirdAgent.dispatch(signal);
					} finally {
						release.resolve();
					}
					const [first, second] = await competing;
					expect([first.status, second.status].sort()).toEqual([
						"noted",
						"pending",
					]);
					expect(first.gaps).toEqual([]);
					expect(second.gaps).toEqual([]);
					expect(mid).toEqual({ status: "pending", gaps: [] });

					expect(
						await firstAgent.receive(change, sign(key, source, change)),
					).toEqual({ wakes: [], gaps: [] });

					const fresh = await reopen();
					const restarted = agent(fresh);
					expect(
						await restarted.receive(change, sign(key, source, change)),
					).toEqual({ wakes: [], gaps: [] });
					expect(await restarted.dispatch(signal)).toEqual({
						status: "idle",
						gaps: [],
					});

					expect(starts()).toBe(0);
					expect(decisions).toBe(1);
					const state = await inspect(fresh);
					expect(state.discoveries).toEqual([
						{
							batch,
							revision: change.id,
							operation: `discovery/${batch}`,
							state: "done",
							note: "private East",
						},
					]);
					expect(state.receipts).toEqual([settledReceipt(source, batch)]);
				}),
			30_000,
		);
	},
);
