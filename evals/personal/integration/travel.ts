import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createWorker, type Host, runBranch } from "../../../apps/worker";
import { syntheticHost, syntheticTeam } from "../../../apps/worker/handoff";
import type { JourneyActor } from "../../../apps/worker/journey";
import { joined } from "../../../apps/worker/tools";
import { inbox } from "../../../packages/agents/handoffs";
import { Events, envelope } from "../../../packages/commitments/events";
import { Goals } from "../../../packages/commitments/goals";
import { pin } from "../../../packages/commitments/goals/authority";
import { ExecutionDenied } from "../../../packages/identity";
import type { EveModel, EveTool } from "../../../packages/runtime";
import { admitLocalSource, authority } from "./local-source";
import { brief, initialPlan } from "./replan-grade";
import { inspectTravel } from "./travel-evidence";
import { travelFeedback } from "./travel-guard";
import { travelProcess } from "./travel-watch";

type Models = Readonly<Record<JourneyActor, EveModel>>;
type Variant = "move" | "stale" | "withdrawn";
function publication(input: string) {
	try {
		const value = JSON.parse(input);
		if (
			typeof value?.completion === "string" &&
			value.plan &&
			typeof value.plan === "object" &&
			!Array.isArray(value.plan)
		) {
			return {
				completion: value.completion,
				plan: value.plan,
			};
		}
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
	return null;
}

export function runTravel(
	models: Models,
	variant: Variant = "move",
	time: "11:45" | "12:00" = "11:45",
) {
	return exerciseTravel(false, models, variant, time);
}

export function runGuardedTravel(
	models: Models,
	variant: Variant = "move",
	time: "11:45" | "12:00" = "11:45",
) {
	return exerciseTravel(true, models, variant, time);
}

async function exerciseTravel(
	guarded: boolean,
	models: Models,
	variant: Variant = "move",
	time: "11:45" | "12:00" = "11:45",
) {
	assert(["move", "stale", "withdrawn"].includes(variant));
	assert(["11:45", "12:00"].includes(time));
	let result: Awaited<ReturnType<typeof inspectTravel>> | undefined;
	await syntheticTeam(
		models.root,
		async ({ db, root, peer, task, version }) => {
			const { scope: source } = await admitLocalSource(db, root, "calendar");
			const report = crypto.randomUUID();
			await db`update commitment_artifact set resource='itinerary',artifact=${initialPlan} where version=${version}`;
			const [prior] =
				await db`select artifact from commitment_artifact where version=${version} and resource='itinerary' and current and not conflict`;
			const assignment = {
				outcome: `Delegate venue verification with only the report. Reopen the completion before calling publish with its id as completion and the itinerary object as plan. Stay quiet. ${guarded ? "If a proposal is rejected, use the feedback to revise it within budget or yield. " : ""}${brief} Previous itinerary: ${prior.artifact}`,
				inputs: { report },
				stop: "Wait after one revision or a gap",
				success: "A feasible saved itinerary",
				audience: "owner",
				capabilities: [
					"compute",
					"initiative",
					"watch_resource",
					"agents.discover",
					"agents.delegate",
					"agents.message",
					"publish",
				],
			};
			const [{ goal }] =
				await db`update commitment_task set assignment=${assignment},share=16 where id=${task} returning goal`;
			await db`update commitment_goal set ceiling=16,mandate=${assignment} where id=${goal}`;
			await db`update commitment_revision set mandate=${assignment} where goal=${goal}`;

			await db`create table travel_revision(operation text primary key, batch uuid, completion uuid, plan uuid)`;
			await travelProcess(db, root, source, true);
			const base = syntheticHost(db, models.root, [peer]);
			const watches = await new Events(db, base.key).list(source);
			assert.equal(watches.length, 1);
			assert.equal(watches[0].state, "active");
			const signal = new AbortController().signal;
			const update = { venue: "Cedar", meeting: `2027-01-12T${time}-06:00` };
			const text = JSON.stringify(update);
			const id = createHash("sha256")
				.update(report + text)
				.digest("hex");
			const change = {
				resource: "venue",
				version: 1,
				occurredAt: new Date(),
				parent: null,
				id,
			};
			const signature = createHmac("sha256", base.key(source))
				.update(envelope(source, change))
				.digest();
			const receive = () =>
				createWorker(base, root, source).receive(change, signature);
			await receive();
			const [{ batch }] =
				await db`select event_id as batch from commitment_event where task=${task} and not processed`;
			// Materialize only the content addressed by the authenticated batch.
			await db.begin(async (tx) => {
				const evidence = await new Events(joined(tx), base.key).evidence(
					source,
					batch,
				);
				assert.deepEqual([...evidence.changes], [change]);
				await tx`insert into commitment_artifact(version,goal,resource,artifact,current,conflict) values(${report},${goal},'report',${text},true,false)`;
			});
			const host: Host = {
				...base,
				start(turn) {
					const runtime = base.start(turn);
					const lease = turn.claim.lease;
					const publish: EveTool = {
						maximum: 1,
						async run(input, d) {
							await d.guard(source);
							const parsed = publication(input);
							if (!parsed)
								return {
									actual: 0,
									evidence: "Expected a completion ID and itinerary object",
								};
							const { completion, plan } = parsed;
							return db.begin(async (tx) => {
								const client = joined(tx);
								const [reply] = await inbox(client, root, lease);
								if (
									reply?.kind !== "work.completed" ||
									reply.gap ||
									reply.id !== completion ||
									reply.sender !== peer.agentId ||
									reply.version !== report ||
									reply.artifact !== text
								)
									return {
										actual: 0,
										evidence: "Missing current verification",
									};
								const evidence = await new Events(client, base.key).evidence(
									source,
									batch,
								);
								assert.deepEqual([...evidence.changes], [change]);
								const previous =
									await tx`select artifact from commitment_artifact where goal=${goal} and resource='itinerary' and version=${version} and current and not conflict`;
								if (previous[0]?.artifact !== prior.artifact)
									return { actual: 0, evidence: "Itinerary changed" };
								if (guarded) {
									// Keep the verifier's grant pinned through the itinerary commit.
									await pin(tx, peer, true);
									const feedback = travelFeedback(
										input,
										plan,
										JSON.parse(reply.artifact),
										JSON.parse(previous[0].artifact),
									);
									if (feedback) return { actual: 0, evidence: feedback };
								}
								const artifact = JSON.stringify(plan);
								const saved = await new Goals(client).publish(
									root,
									lease,
									"itinerary",
									version,
									artifact,
								);
								assert(!saved.conflict);
								await tx`insert into travel_revision values(${d.id},${batch},${reply.id},${saved.version})`;
								return {
									actual: 1,
									artifact: saved.version,
									evidence: saved.version,
								};
							});
						},
					};
					return {
						...runtime,
						identity: authority(db),
						tools: new Map([["publish", () => publish]]),
					};
				},
			};
			const dispatch = () => createWorker(host, root, source).dispatch(signal);
			assert.equal((await dispatch()).status, "waiting");
			const [{ branch }] =
				await db`select branch from agent_event where cause is null`;
			const child = syntheticHost(db, models.peer, [peer]);
			assert.equal(await runBranch(child, peer, branch, 1, signal), "complete");
			if (variant === "stale")
				await new Goals(db).edit(root, "report", report, "Superseded");
			if (variant === "withdrawn")
				await db`update agent_identity set state='retired' where agent_id=${peer.agentId ?? null}`;
			assert.equal((await dispatch()).status, "waiting");
			const before = await inspectTravel(db, root, peer);
			assert.equal(before.current, variant !== "stale");
			assert.equal(before.peerActive, variant !== "withdrawn");
			if (variant !== "move") assert.equal(before.publications, 0);
			await receive();
			assert.equal(await new Goals(db).wake(root, task, 1, batch), false);
			const replay = runBranch(child, peer, branch, 1, signal);
			if (variant === "withdrawn")
				await assert.rejects(replay, ExecutionDenied);
			else assert.equal(await replay, "idle");
			await travelProcess(db, root, source, false);
			result = await inspectTravel(db, root, peer);
			assert.deepEqual(result, before);
		},
	);
	assert(result);
	return result;
}
