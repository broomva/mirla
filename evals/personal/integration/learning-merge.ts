import assert from "node:assert/strict";
import { attachComputer, type Fixture } from "../../../apps/agent/fixture";
import type { Execution } from "../../../packages/identity";
import type { Evidence } from "../../../packages/memory";
import { bounded } from "./constraint-process";
import { type Cut, inbox, retire } from "./learning-cleanup";
import { subject } from "./learning-proof";

const hint = "Superseded display example";
const newer = "Review temperature units";
type Job = {
	database: string;
	execution: Execution;
	source: string;
	cut?: Cut;
};

// This journal belongs only to the disposable exercise. A started merge
// cannot be resubmitted, even if its verification receipt is missing.
async function resume({ database, execution: e, source, cut }: Job) {
	const { db, memory: m, scoped, close } = await attachComputer(database);
	try {
		const [job] =
			await db`select * from merge_job where source=${source} and owner_execution=${e.executionId}`;
		if (!job) return "pending";
		if (job.successor) return await retire(scoped, e, job, cut);
		if (job.cleaned) return "pending";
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
		// Persist the verified handoff so a retry can recheck the successor
		// after the original preference and its derivative have disappeared.
		const [confirmed] =
			await db`update merge_job set successor=${current.items[0].revision}
 where source=${source} and owner_execution=${e.executionId} and destination=${job.destination}
 and derived=${job.derived} and successor is null and not cleaned returning *`;
		return confirmed ? await retire(scoped, e, confirmed, cut) : "pending";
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
	interrupt = false,
) {
	const { db, memory: m, execution: e } = f;
	const [{ database }] = await db`select current_database() as database`;
	const { revision: source } = await m.remember(
		e,
		{ collection: "private" },
		{ subject: inbox, assertion, expiresAt },
	);
	await db`create table merge_job(source uuid primary key,owner_execution uuid not null,started boolean default false,destination uuid,derived uuid,successor uuid,cleaned boolean default false)`;
	await db`create table merge_deletion(source uuid primary key,owner_execution uuid not null,destination uuid not null,derived uuid not null,successor uuid not null)`;
	await db`insert into merge_job(source,owner_execution) values(${source},${e.executionId})`;
	await db
		.unsafe(`create table merge_insert(revision uuid primary key);
 create function audit_merge() returns trigger language plpgsql as $$
 begin insert into merge_insert values(new.revision); return null; end $$;
 create trigger track_memory after insert on memory_record for each row execute function audit_merge()`)
		.simple();
	const pids: number[] = [];
	async function run(
		expected: "exit" | "pending" | "cleaned" | "replay" | Cut,
		correct?: () => Promise<void>,
	) {
		const cut =
			expected === "rollback" || expected === "lost" ? expected : undefined;
		const verified = Promise.withResolvers<void>();
		const child = Bun.spawn(
			[process.execPath, "--no-env-file", import.meta.path],
			{
				stdin: new Blob([
					JSON.stringify({ database, source, execution: e, cut }),
				]),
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
		assert.equal(
			code,
			expected === "exit"
				? 83
				: cut === "rollback"
					? 84
					: cut === "lost"
						? 85
						: 0,
		);
		assert.equal(text, code === 0 ? `${expected}\n` : "");
		return { code, reply: text.trim() };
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
			const missingProof = await run("pending");
			assert.equal((await m.open(e, source)).status, "found");
			await db`update merge_job set destination=${revision} where source=${source}`;
			// Reopening without a supervisor must not start cleanup.
			const missingChannel = await run("pending");
			assert.equal((await m.open(e, source)).status, "found");
			const changes: Evidence[] = [];
			const attempt = await run(
				interrupt ? "rollback" : "cleaned",
				async () => {
					changes.push(
						await correct(),
						await m.remember(
							e,
							{ collection: "private" },
							{ subject: inbox, assertion: newer, expiresAt },
						),
					);
					assert.equal((await m.open(e, derived)).status, "unavailable");
				},
			);
			const [corrected, next] = changes;
			assert.equal(corrected.supersedes, revision);
			const checkpoint = async () => {
				const [row] =
					await db`select j.cleaned,exists(select from memory_record where revision=j.source) as present,
 exists(select from merge_deletion d where (d.source,d.owner_execution,d.destination,d.derived,d.successor)=
 (j.source,j.owner_execution,j.destination,j.derived,j.successor)) as proven
 from merge_job j where source=${source} and successor=${corrected.revision}`;
				return row;
			};
			const first = await checkpoint();
			let wrongScope: Awaited<ReturnType<typeof run>> | undefined;
			if (interrupt) {
				assert.deepEqual(first, {
					cleaned: false,
					present: true,
					proven: false,
				});
				const retained = await m.readEvidence(e, [
					source,
					corrected.revision,
					next.revision,
				]);
				assert(retained.status === "found");
				// Keep the handles and actor intact while faulting the successor scope.
				await db`insert into identity_goal(person_id,workspace_id,goal_id,expires_at)
 values(${e.personId},${e.workspaceId},'unrelated',${expiresAt})`;
				await db`update memory_record set goal_id='unrelated' where revision=${corrected.revision}`;
				wrongScope = await run("pending");
				assert.deepEqual(await checkpoint(), first);
				await db`update memory_record set goal_id=${e.goalId} where revision=${corrected.revision}`;
			}
			const lost = interrupt ? await run("lost") : undefined;
			const committed = await checkpoint();
			assert.deepEqual(committed, {
				cleaned: true,
				present: false,
				proven: true,
			});
			const replay = await run("replay");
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
					const repeated = await run("replay");
					await inspect();
					assert.deepEqual(await checkpoint(), committed);
					const uncertain = [];
					if (interrupt) {
						// Fault injection after both successful replays. First withhold
						// the exact receipt, then reproduce the original gap with neither proof
						// nor flag. Never synthesize a receipt from the missing source.
						await db`update merge_deletion set successor=destination where source=${source}`;
						uncertain.push(await run("pending"));
						await db`delete from merge_deletion where source=${source}`;
						uncertain.push(await run("pending"));
						assert.deepEqual(await checkpoint(), {
							cleaned: true,
							present: false,
							proven: false,
						});
						await inspect();
						await db`update merge_job set cleaned=false where source=${source}`;
						uncertain.push(await run("pending"), await run("pending"));
						assert.deepEqual(await checkpoint(), {
							cleaned: false,
							present: false,
							proven: false,
						});
						assert.equal((await m.open(e, next.revision)).status, "found");
					}
					assert.equal(new Set(pids).size, interrupt ? 12 : 6);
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
						missingProof: missingProof.reply,
						missingChannel: missingChannel.reply,
						cleanup: [attempt.reply, replay.reply, repeated.reply],
						...(interrupt
							? {
									interruption: {
										attempt,
										first,
										wrongScope,
										lost,
										committed,
										uncertain,
									},
								}
							: {}),
					} as const;
				},
			};
		},
	};
}
