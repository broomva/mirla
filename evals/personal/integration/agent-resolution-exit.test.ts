import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { Billing } from "../../../packages/billing";
import { digest } from "../../../packages/sandbox";
import { runOwnerDiscovery } from "./agent-owner";
import { bounded } from "./constraint-process";

const childPath = `${import.meta.dir}/agent-resolution-child.ts`;
const socketPattern = /^\/tmp\/mirla\.[a-zA-Z0-9]+$/;
const databasePattern = /^pickup_[a-f0-9]{32}$/;

type Verdict = "recorded" | "unverified";

interface ConfirmResult {
	pid: number;
	reads: number;
	decisionChecks: number;
	exact: Verdict;
	wrongChoices: Verdict[];
	wrongRevision: Verdict;
}

interface ResolutionRow {
	batch: string;
	revision: string;
	choice: string | null;
	resolvedAt: string;
	xmin: string;
	ctid: string;
}

function validateLocalTarget(database: string) {
	const socket = process.env.MIRLA_TEST_SOCKET;
	if (!socket || !socketPattern.test(socket))
		throw Error("Disposable local socket required");
	if (!databasePattern.test(database))
		throw Error("Disposable pickup database required");
	return socket;
}

async function spawnChild<T extends { pid: number } = { pid: number }>(
	socket: string,
	payload: object,
	expected: number,
) {
	const env = {
		PATH: process.env.PATH,
		MIRLA_TEST_SOCKET: socket,
	};
	const child = Bun.spawn([process.execPath, "--no-env-file", childPath], {
		stdin: new Blob([JSON.stringify(payload)]),
		stdout: "pipe",
		stderr: "pipe",
		env,
	});
	return bounded(
		child,
		async () => {
			const [code, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(code, stderr).toBe(expected);
			if (expected !== 0) {
				expect(stdout).toBe("");
				return { pid: child.pid, out: null as T | null };
			}
			const out = JSON.parse(stdout) as T;
			expect(out.pid).toBe(child.pid);
			return { pid: child.pid, out };
		},
		8000,
	);
}

const readResolutions = (db: SQL) =>
	db<
		ResolutionRow[]
	>`select batch,revision,choice,resolved_at::text as "resolvedAt",xmin::text as xmin,ctid::text as ctid from worker_owner_resolution order by batch`;

async function snapshotState(db: SQL) {
	return {
		decisions: [
			...(await db`select batch,owner_id,revision,question,choices,xmin::text as xmin,ctid::text as ctid from worker_owner_decision order by batch`),
		],
		discovery: [
			...(await db`select batch,agent_id,agent_revision,revision,version,operation,state,note,xmin::text as xmin,ctid::text as ctid from worker_discovery order by batch`),
		],
		pickup: [
			...(await db`select owner_id,location,xmin::text as xmin,ctid::text as ctid from pickup order by owner_id`),
		],
		receipts: [
			...(await db`select operation_id,grant_revision,resource,maximum::int,state,spent::int,invalid,xmin::text as xmin,ctid::text as ctid from billing_receipts order by operation_id`),
		],
		usage: [
			...(await db`select operation_id,state,spent::int,held::int,released::int,grant_revision,invalid from billing_usage order by operation_id`),
		],
		balances: [
			...(await db`select kind,owner_id,resource,spent,reserved,available from billing_balances where resource='tokens' order by kind`),
		],
		effects: [...(await db`select * from local_effect`)],
		proposals: [...(await db`select * from proposal`)],
	};
}

const wrongChoices = (choice: string | null): (string | null)[] => [
	...(["East", "West", null] as const).filter((item) => item !== choice),
	"South",
];

for (const cut of ["before", "after"] as const) {
	for (const choice of ["East", "West", null] as const) {
		const label = choice === null ? "dismiss" : choice.toLowerCase();
		test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
			`A38/A31 owner resolution exit / ${cut}-commit / ${label}`,
			async () => {
				let targetBatch = "";
				const result = await runOwnerDiscovery(
					async ({ choices }) => ({ ask: choices, note: null }),
					"ambiguous",
					async (db, batch, revision, connect, direct, source) => {
						targetBatch = batch;
						const [{ database }] = await db<
							{ database: string }[]
						>`select current_database() as database`;
						const socket = validateLocalTarget(database);
						const before = await snapshotState(db);
						expect(before.decisions).toHaveLength(1);
						expect(before.discovery).toHaveLength(1);
						expect(before.effects).toHaveLength(0);
						expect(before.proposals).toHaveLength(0);
						expect([...(await readResolutions(db))]).toEqual([]);

						const answer = { batch, revision, choice };
						const wrongs = wrongChoices(choice);
						const otherRevision = digest("other-revision");
						expect(otherRevision).not.toBe(revision);
						const base = { database, direct, source, answer };
						const pids = new Set<number>([process.pid]);

						const crash = await spawnChild(
							socket,
							{ ...base, mode: cut },
							cut === "before" ? 81 : 82,
						);
						pids.add(crash.pid);

						const afterCrash = [...(await readResolutions(db))];
						if (cut === "before") {
							expect(afterCrash).toEqual([]);
						} else {
							expect(afterCrash).toHaveLength(1);
							expect(afterCrash[0]).toMatchObject(answer);
						}

						const check = await spawnChild<ConfirmResult>(
							socket,
							{
								...base,
								mode: "confirm",
								wrongChoices: wrongs,
								wrongRevision: otherRevision,
							},
							0,
						);
						pids.add(check.pid);
						expect(check.out).toEqual({
							pid: check.pid,
							reads: 0,
							decisionChecks: 0,
							exact: cut === "after" ? "recorded" : "unverified",
							wrongChoices: wrongs.map(() => "unverified"),
							wrongRevision: "unverified",
						});
						expect([...(await readResolutions(db))]).toEqual(afterCrash);

						const current = await connect("local").currentOwnerDecision(batch);
						if (cut === "before") {
							expect(current).toMatchObject({
								batch,
								revision,
								choices: ["East", "West"],
							});
						} else {
							expect(current).toBeNull();
						}

						expect(pids.size).toBe(3);
						expect(await snapshotState(db)).toEqual(before);

						const billing = await new Billing(db).inspect(source);
						expect(billing.receipts).toHaveLength(1);
						expect(
							billing.balances
								.filter((entry) => entry.resource === "tokens")
								.map((entry) => [entry.kind, entry.spent, entry.reserved])
								.sort(),
						).toEqual([
							["person", 1, 0],
							["workspace", 1, 0],
						]);
					},
				);

				expect(result).toMatchObject({
					resolutions:
						cut === "before"
							? []
							: [{ batch: targetBatch, revision: result.revision, choice }],
					wakes: 1,
					state: "done",
					calls: 1,
					status: "requested",
					replay: "idle",
					spent: 1,
					held: 0,
					note: null,
					deliveries: 0,
				});
				expect(result.requests).toHaveLength(1);
			},
			30000,
		);
	}
}
