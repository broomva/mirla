import assert from "node:assert/strict";
import { attachComputer, type Fixture } from "../../../apps/agent/fixture";
import type { Execution } from "../../../packages/identity";
import type { Evidence } from "../../../packages/memory";
import { bounded } from "./constraint-process";
import { subject } from "./learning-proof";

const inbox = "Pending preference";
const hint = "Superseded display example";
const newer = "Review temperature units";
type Job = { database: string; execution: Execution; source: string };

// This journal belongs only to the disposable exercise. A started merge
// cannot be resubmitted, even if its verification receipt is missing.
async function resume({ database, execution: e, source }: Job) {
	const { db, memory: m, close } = await attachComputer(database);
	try {
		const [job] =
			await db`select * from merge_job where source=${source} and owner_execution=${e.executionId}`;
		if (!job) return "pending";
		if (job.cleaned) return "replay";
		const input = await m.open(e, source);
		if (input.status !== "found" || input.item.subject !== inbox)
			return "pending";
		if (!job.started) {
			const [claim] =
				await db`update merge_job set started=true where source=${source} and not started returning source`;
			if (!claim) return "pending";
			const { assertion, expiresAt } = input.item;
			const saved = await m.remember(
				e,
				{ collection: "private" },
				{ subject, assertion, expiresAt },
			);
			const derived = await m.derive(e, saved.revision, {
				subject: "Prior hint",
				assertion: hint,
				expiresAt,
			});
			const reopened = await m.readEvidence(e, [
				source,
				saved.revision,
				derived.revision,
			]);
			assert(reopened.status === "found");
			assert.deepEqual(
				reopened.items.map((x) => [x.revision, x.assertion, x.parent]),
				[
					[source, assertion, null],
					[saved.revision, assertion, null],
					[derived.revision, hint, saved.revision],
				],
			);
			await db`update merge_job set destination=${saved.revision},derived=${derived.revision} where source=${source}`;
			process.exit(83);
		}
		if (!job.destination || !job.derived) return "pending";
		const prior = await m.readEvidence(e, [
			source,
			job.destination,
			job.derived,
		]);
		if (
			prior.status !== "found" ||
			prior.items[0].assertion !== prior.items[1].assertion ||
			prior.items[1].subject !== subject ||
			prior.items[2].parent !== job.destination
		)
			return "pending";
		// The parent corrects from a separate connection while this snapshot is held.
		if (!process.send || !process.connected) return "pending";
		const gate = Promise.withResolvers<boolean>();
		process.once("disconnect", () => gate.resolve(false));
		process.once("message", (v) => {
			assert.equal(v, "resume");
			gate.resolve(true);
		});
		process.send("verified");
		if (!(await gate.promise)) return "pending";
		// Only a visible direct successor proves the correction in this exercise.
		const current = await m.payload(e, { text: subject });
		if (
			current.status !== "found" ||
			current.items.length !== 1 ||
			current.items[0].supersedes !== job.destination
		)
			return "pending";
		if (!(await m.forget(e, source))) return "pending";
		await db`update merge_job set cleaned=true where source=${source}`;
		return "cleaned";
	} finally {
		if (process.connected) process.disconnect?.();
		await close();
	}
}
if (import.meta.main) console.log(await resume(await Bun.stdin.json()));

export async function interruptMerge(
	f: Fixture,
	assertion: string,
	expiresAt: Date,
) {
	const { db, memory: m, execution: e } = f;
	const [{ database }] = await db`select current_database() as database`;
	const { revision: source } = await m.remember(
		e,
		{ collection: "private" },
		{ subject: inbox, assertion, expiresAt },
	);
	await db`create table merge_job(source uuid primary key,owner_execution uuid not null,started boolean default false,destination uuid,derived uuid,cleaned boolean default false)`;
	await db`insert into merge_job(source,owner_execution) values(${source},${e.executionId})`;
	await db
		.unsafe(`create table merge_insert(revision uuid primary key);
 create function audit_merge() returns trigger language plpgsql as $$
 begin insert into merge_insert values(new.revision); return null; end $$;
 create trigger track_memory after insert on memory_record for each row execute function audit_merge()`)
		.simple();
	const pids: number[] = [];
	async function run(
		expected: "exit" | "pending" | "cleaned" | "replay",
		correct?: () => Promise<void>,
	) {
		const verified = Promise.withResolvers<void>();
		const child = Bun.spawn(
			[process.execPath, "--no-env-file", import.meta.path],
			{
				stdin: new Blob([JSON.stringify({ database, source, execution: e })]),
				stdout: "pipe",
				...(correct
					? {
							ipc(message: unknown) {
								if (message === "verified") verified.resolve();
							},
						}
					: {}),
				stderr: "inherit",
				env: {
					PATH: process.env.PATH,
					MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
				},
			},
		);
		pids.push(child.pid);
		const [code, text] = await bounded(child, async () => {
			if (correct) {
				await Promise.race([
					verified.promise,
					child.exited.then(() => {
						throw Error("Missing verified snapshot");
					}),
				]);
				await correct();
				child.send("resume");
			}
			return Promise.all([child.exited, new Response(child.stdout).text()]);
		});
		assert.equal(code, expected === "exit" ? 83 : 0);
		assert.equal(text.trim(), expected === "exit" ? "" : expected);
	}
	await run("exit");
	const [job] =
		await db`select destination,derived from merge_job where source=${source} and started and not cleaned`;
	const saved = await m.readEvidence(e, [source, job.destination, job.derived]);
	assert(saved.status === "found");
	assert.equal(saved.items[0].assertion, assertion);
	assert.equal(saved.items[1].assertion, assertion);
	assert.equal(saved.items[2].parent, job.destination);
	assert.equal(saved.items[2].assertion, hint);
	const revision: string = job.destination;
	const derived: string = job.derived;
	return {
		revision,
		forbidden: [source, derived, hint, newer, inbox, "Prior hint"],
		async cleanup(correct: () => Promise<Evidence>) {
			// Remove only the proof, then restore it from the independent reopen.
			await db`update merge_job set destination=null where source=${source}`;
			await run("pending");
			assert.equal((await m.open(e, source)).status, "found");
			await db`update merge_job set destination=${revision} where source=${source}`;
			// Reopening without a supervisor must not start cleanup.
			await run("pending");
			assert.equal((await m.open(e, source)).status, "found");
			const changes: Evidence[] = [];
			await run("cleaned", async () => {
				changes.push(
					await correct(),
					await m.remember(
						e,
						{ collection: "private" },
						{ subject: inbox, assertion: newer, expiresAt },
					),
				);
				assert.equal((await m.open(e, derived)).status, "unavailable");
			});
			const [corrected, next] = changes;
			assert.equal(corrected.supersedes, revision);
			await run("replay");
			const inspect = async () => {
				const [receipt] =
					await db`select source from merge_job where source=${source} and destination=${revision} and derived=${derived} and cleaned`;
				assert(receipt);
				const rows =
					await db`select revision,assertion from memory_record where subject in (${inbox},'Prior hint') or assertion=${assertion}`;
				assert.deepEqual(
					[...rows],
					[{ revision: next.revision, assertion: newer }],
				);
				for (const id of [source, revision, derived])
					assert.equal((await m.open(e, id)).status, "unavailable");
			};
			await inspect();
			return {
				corrected,
				newInput: next.revision,
				async retry(child: string) {
					await run("replay");
					await inspect();
					assert.equal(new Set(pids).size, 6);
					const writes = await db`select revision from merge_insert`;
					assert.deepEqual(
						writes.map((r: { revision: string }) => r.revision).sort(),
						[
							revision,
							derived,
							corrected.revision,
							next.revision,
							child,
						].sort(),
					);
					return {
						source,
						derived,
						newInput: next.revision,
						pids,
						missingProof: "pending",
						missingChannel: "pending",
						cleanup: ["cleaned", "replay", "replay"],
					} as const;
				},
			};
		},
	};
}
