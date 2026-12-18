import assert from "node:assert/strict";
import { SQL } from "bun";
import { createWorker, type Host } from "../../../apps/worker";
import { scripted, syntheticHost } from "../../../apps/worker/handoff";
import { joined } from "../../../apps/worker/tools";
import { Goals } from "../../../packages/commitments/goals";
import { Delivery } from "../../../packages/delivery";
import type { Execution } from "../../../packages/identity";
import { bounded } from "./constraint-process";
import { bindReply } from "./dialogue";

type Phase = "send" | "withdraw-before" | "recover" | "unavailable";

async function dispatch(db: SQL, root: Execution, phase: Phase) {
	const delivery = new Delivery(db);
	const sender = phase === "send" || phase === "withdraw-before";
	const signal = new AbortController().signal;
	const lookups: string[] = [];
	let claims = 0;
	const host = syntheticHost(
		db,
		scripted(() => {
			throw Error("Unexpected inference");
		}),
	);
	const local: Host = {
		...host,
		start(turn) {
			claims++;
			const base = host.start(turn);
			const { lease, assignment, checkpoint, events } = turn.claim;
			assert(
				checkpoint?.questions.includes(
					`share/${lease.revision}/${assignment.inputs.report}`,
				),
			);
			const version = checkpoint?.artifacts.at(-1);
			assert(version && version !== assignment.inputs.report);
			// Record entry before guards or deduplication, including an
			// erroneous delivery call on a lookup-only replacement.
			const record = (
				operation: string,
			) => db`insert into reply_attempt(operation,execution,fence,phase)
 values(${operation},${root.executionId},${lease.fence},${phase})`;
			if (!sender)
				return {
					...base,
					delivery: {
						maximum: 1,
						async run(_text, d) {
							await record(d.id);
							throw Error("Replacement attempted another delivery");
						},
					},
					async lookup(id) {
						lookups.push(id);
						// An unavailable proof source cannot establish either outcome.
						if (phase === "unavailable") return null;
						// A later wake is not itself evidence. Require the exact receipt
						// observed for this signal and pin it through Delivery.lookup.
						return db.begin(async (tx) => {
							const [receipt] = await tx`select from delivery_receipt r
 join delivery_result d on d.id=r.result and d.goal=r.goal and d.evidence=r.evidence
 join reply_attempt q on q.operation=r.operation_id and q.result=d.id and q.fence=d.fence
 and q.execution=${root.executionId} and q.link=r.link
 join commitment_task t on t.goal=d.goal and t.id=${lease.task}
 join commitment_effect f on f.task=t.id and f.operation_id=r.operation_id
 join billing_receipts b on b.operation_id=f.operation_id and not b.invalid
 join commitment_artifact a on a.goal=t.goal and a.version::text=d.evidence
 where r.operation_id=${id} and f.capability='notify' and f.revision=${lease.revision}
 and d.goal_revision=f.revision and d.grant_revision=${root.grantRevision}
 and r.channel='local' and r.outcome in ('accepted','denied')
 and a.version=${version} and a.base=${assignment.inputs.report} and a.current and not a.conflict
 and a.resource='report' and a.artifact=d.artifact
 and (b.state='started' or (b.state='pending' and exists(
 select from reply_proof p where p.signal=${events.length === 1 && events[0].startsWith(`receipt/${id}/`) ? events[0] : null}
 and p.receipt=to_jsonb(r) for share))) for share of r,d,q,a`;
							return receipt ? new Delivery(joined(tx)).lookup(id) : null;
						});
					},
				};
			assert.deepEqual(events, [`reply/${version}`]);
			return {
				...base,
				model: {
					...base.model,
					async *stream(_live, d) {
						await d.guard();
						yield "";
						const file = (await new Goals(db).inspect(root)).artifacts.find(
							(a: { version: string }) => a.version === version,
						);
						assert(
							file?.current &&
								!file.conflict &&
								file.base === assignment.inputs.report &&
								file.resource === "report",
						);
						return {
							actual: 1,
							decision: {
								kind: "answer" as const,
								text: file.artifact as string,
							},
						};
					},
				},
				delivery: {
					maximum: 1,
					async run(text, d) {
						await record(d.id);
						await d.guard();
						await db.begin(async (tx) => {
							assert(await bindReply(tx, root, lease));
							const allowed =
								await tx`update delivery_policy set allowed=true where reply_execution=${root.executionId} and reply_fence=${lease.fence} and evidence=${version} and channel='local' and not allowed returning goal`;
							assert.equal(allowed.length, 1);
						});
						const review = await delivery.review(root);
						assert.equal(review.evidence, version);
						const result = await delivery.save(
							root,
							lease,
							review.revision,
							text,
							{
								notify: true,
								work: false,
								reason: "Requested private reply",
								changed: version,
								whyNow: "Direct request",
								nextDecision: "Sharing still needs approval",
							},
						);
						const attempt =
							await db`update reply_attempt q set result=${result},link=p.link from delivery_policy p
 where q.operation=${d.id} and q.execution=p.reply_execution and q.fence=p.reply_fence
 and q.phase=${phase} and q.result is null and p.evidence=${version}
 and p.revision=${review.revision} and p.allowed and p.channel='local' returning q.operation`;
						assert.equal(attempt.length, 1);
						if (phase === "withdraw-before") await withdraw(db);
						// The adapter throws only after its own transaction commits. Exit
						// before the runtime catches the exception or settles its reservation.
						await assert.rejects(
							delivery.tool(root, lease, result, "lose-response").run(text, d),
							/^Error: Unknown delivery outcome$/,
						);
						process.exit(87);
					},
				},
			};
		},
	};
	const { status } = await createWorker(local, root).dispatch(
		signal,
		sender ? "request" : "wake",
	);
	assert(!sender, "Expected lost acknowledgement");
	assert.equal(
		(await createWorker(local, root).dispatch(signal)).status,
		"idle",
	);
	return { status, lookups, claims };
}

export async function withdraw(db: SQL) {
	const rows =
		await db`update identity_link set revoked_at=clock_timestamp() where channel='local' and revoked_at is null returning link_id`;
	assert.equal(rows.length, 1);
}

export async function replyProcess(db: SQL, root: Execution, phase: Phase) {
	const [{ database }] = await db`select current_database() as database`;
	const child = Bun.spawn(
		[process.execPath, "--no-env-file", import.meta.path],
		{
			stdin: new Blob([JSON.stringify({ database, root, phase })]),
			stdout: "pipe",
			stderr: "inherit",
			env: {
				PATH: process.env.PATH,
				MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
			},
		},
	);
	return bounded(child, async () => {
		const [code, out] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
		]);
		if (phase === "send" || phase === "withdraw-before") {
			assert.equal(code, 87);
			assert.equal(out, "");
			return null;
		}
		assert.equal(code, 0);
		return JSON.parse(out) as Awaited<ReturnType<typeof dispatch>>;
	});
}

if (import.meta.main) {
	const { database, root, phase } = JSON.parse(await Bun.stdin.text());
	const path = process.env.MIRLA_TEST_SOCKET;
	assert(
		path?.startsWith("/tmp/mirla.") && /^team_[a-f0-9]{32}$/.test(database),
	);
	assert(["send", "withdraw-before", "recover", "unavailable"].includes(phase));
	const db = new SQL({ path, username: "synthetic", port: 5432, database });
	try {
		console.log(JSON.stringify(await dispatch(db, root, phase)));
	} finally {
		await db.close();
	}
}
