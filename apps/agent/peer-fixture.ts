// Disposable synthetic PeerWork adapter for tests.
import assert from "node:assert/strict";
import { Billing } from "../../packages/billing";
import { Goals, type Lease } from "../../packages/commitments/goals";
import { type EveModel, run, type Turn } from "../../packages/runtime";
import type { FindingFixture } from "../worker/finding-fixture";
import { syntheticHost } from "../worker/handoff";
import type { PeerWork } from "../worker/peer-decision";

export function syntheticPeer(
	team: FindingFixture,
	lease: Lease,
	model: EveModel,
	signal: AbortSignal,
	after?: () => void,
): PeerWork {
	const { db, root, peer } = team;
	const maximum = model.levels.get("default");
	assert(maximum && Number.isSafeInteger(maximum) && maximum > 0);
	return {
		maximum,
		outcome:
			"Confirm the current approved finding. Answer confirm or decline, or yield.",
		async run(task, open) {
			const goals = new Goals(db);
			try {
				const claim = await goals.claim(peer, task, lease.revision, 60000);
				assert(claim);
				const turn: Turn = {
					execution: peer,
					claim,
					signal,
					trigger: "change",
				};
				const adapters = syntheticHost(db, model).start(turn);
				let invoked = false;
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
								const evidence = invoked ? null : await open(claim.lease, d.id);
								if (!evidence)
									return {
										actual: 0,
										decision: { kind: "yield", question: "Unavailable" },
									};
								invoked = true;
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
				await goals.cancelBranch(root, lease, task);
			}
			after?.();
		},
	};
}
