import assert from "node:assert/strict";
import type { SQL } from "bun";
import { syntheticHost } from "../../../apps/worker/handoff";
import type { PeerWork } from "../../../apps/worker/peer-decision";
import { Billing } from "../../../packages/billing";
import { Goals, type Lease } from "../../../packages/commitments/goals";
import { type EveModel, run, type Turn } from "../../../packages/runtime";
import type { Project } from "./travel-records";

export type PeerTrial =
	"move" | "swap" | "stale" | "unavailable" | "withdraw" | "restart" | "revoke";
export interface PeerRun {
	trial: PeerTrial;
	deadline?: Date;
	fresh: () => EveModel;
}
export async function peerJournal(db: SQL) {
	await db.file(
		`${import.meta.dir}/../../../apps/worker/migrations/021_peer_decision.sql`,
	);
}

export function decidePeer(
	p: Project,
	l: Lease,
	peer: PeerRun,
	signal: AbortSignal,
	interrupt?: () => never,
): PeerWork {
	const { db, root, peer: actor } = p.team;
	const model = peer.fresh();
	const maximum = model.levels.get("default");
	assert(maximum && Number.isSafeInteger(maximum) && maximum > 0);
	return {
		maximum,
		outcome:
			"Confirm the current approved transit finding. Answer confirm or decline, or yield.",
		async run(task, open) {
			const goals = new Goals(db);
			try {
				const claim = await goals.claim(actor, task, l.revision, 60000);
				assert(claim);
				if (peer.trial === "unavailable")
					assert(await p.team.withdraw(p.ref.revision));
				const turn: Turn = {
					execution: actor,
					claim,
					signal,
					trigger: "change",
				};
				const adapters = syntheticHost(db, model).start(turn);
				const status = await run(
					{
						...adapters,
						goals,
						billing: new Billing(db),
						// Answers are proposals for this one confirmation, never delivery requests.
						deferAnswer: async () => true,
						model: {
							profile: model.profile,
							levels: new Map([["default", maximum]]),
							async *stream(c, d) {
								await d.guard();
								const evidence = await open(claim.lease, d.id);
								if (!evidence)
									return {
										actual: 0,
										decision: { kind: "yield", question: "Unavailable" },
									};
								const result = yield* model.stream(
									{ ...c, evidence: [evidence] },
									d,
								);
								if (
									result.decision.kind === "answer" ||
									result.decision.kind === "yield"
								)
									return result;
								return {
									actual: result.actual,
									decision: { kind: "yield", question: "Unsupported response" },
								};
							},
						},
					},
					turn,
				);
				assert(status === "waiting" || status === "budget");
			} finally {
				// Release the remainder of the one-turn allocation without creating a
				// second parent wake. The durable compute receipt survives cancellation.
				await goals.cancelBranch(root, l, task);
			}
			if (peer.trial === "withdraw")
				assert(await p.team.withdraw(p.ref.revision));
			if (peer.trial === "stale")
				await p.team.publish(
					"transit",
					JSON.stringify({ closed: "rail" }),
					p.ref,
				);
			interrupt?.();
		},
	};
}
