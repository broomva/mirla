import { describe, expect, test } from "bun:test";
import { Goals } from "../../packages/commitments/goals";
import type { Context, Decision, EveModel } from "../../packages/runtime";
import { call, messages, scripted, wait } from "./handoff";
import {
	type JourneyRevocation,
	runSyntheticTeamJourney,
	syntheticTeamRequest,
} from "./journey";
import { gradeMeeting } from "./meeting-grade";

function modelWithProfile(
	profile: string,
	choose: (context: Context) => Decision,
	cost = 1,
): EveModel {
	return {
		profile,
		levels: new Map([["default", cost]]),
		async *stream(context, dispatch) {
			await dispatch.guard();
			yield "";
			return { decision: choose(context), actual: cost };
		},
	};
}

describe("syntheticTeamRequest contract", () => {
	test("exports a natural root request without scripting tool calls or terminal choices", () => {
		const text = [
			syntheticTeamRequest.outcome,
			syntheticTeamRequest.success,
			syntheticTeamRequest.stop,
		].join(" ");
		expect(text).not.toMatch(
			/\b(agents\.(discover|delegate|message|inspect)|call|yield|answer)\b/i,
		);
		expect(syntheticTeamRequest.audience).toBe("owner");
		expect(syntheticTeamRequest.resource).toBe("report");
	});
});

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"PA-26–28 A45/A46 offline synthetic team journey",
	() => {
		test("success: actor model factory, delegation, deferAnswer, local delivery fence, independent reopening and idle replay", async () => {
			const rootContexts: Context[] = [];
			const peerContexts: Context[] = [];
			let rootTurn = 0;
			let peerStep = 0;
			let discoveredPeerId = "";

			const report = await runSyntheticTeamJourney((actor) => {
				if (actor === "root") {
					return modelWithProfile("root-synthetic", (context) => {
						rootContexts.push(context);
						const step = rootTurn++;
						if (step === 0) return call("agents.discover", {});
						if (step === 1) {
							const discovered = JSON.parse(context.evidence[0] ?? "{}") as {
								peers?: { agentId: string }[];
							};
							discoveredPeerId = discovered.peers?.[0]?.agentId ?? "";
							const version = context.assignment.inputs.report;
							return call("agents.delegate", {
								requestId: "verify-citation",
								recipient: discoveredPeerId,
								outcome: "Verify the synthetic briefing citation",
								stop: "Return verified citation or gap",
								share: 15,
								inputs: { report: version },
							});
						}
						if (step === 2) {
							// Replay identical delegation requestId to confirm idempotency.
							const version = context.assignment.inputs.report;
							return call("agents.delegate", {
								requestId: "verify-citation",
								recipient: discoveredPeerId,
								outcome: "Verify the synthetic briefing citation",
								stop: "Return verified citation or gap",
								share: 15,
								inputs: { report: version },
							});
						}
						if (step === 3) {
							// Attempt an early answer while child branch is still open;
							// runtime deferAnswer must hold delivery with zero notices.
							return {
								kind: "answer",
								text: "Premature response before teammate verification",
							};
						}
						// Resumed in a NEW root worker after child completed.
						const inboxItems = messages(context) as {
							kind: string;
							artifact: string | null;
						}[];
						const verified = inboxItems.find(
							(m) => m.kind === "work.completed",
						)?.artifact;
						return {
							kind: "answer",
							text: `Verified briefing citation: ${verified ?? "missing"}`,
						};
					});
				}
				return modelWithProfile("peer-synthetic", (context) => {
					peerContexts.push(context);
					const step = peerStep++;
					if (step === 0) {
						// A46: peer cannot deliver directly to owner.
						return { kind: "answer", text: "Direct peer bypass attempt" };
					}
					const requestEvent = messages(context)[0] as {
						id: string;
						inputs: Record<string, { version: string; artifact: string }>;
					};
					return call("agents.message", {
						requestId: "peer-complete",
						cause: requestEvent.id,
						kind: "work.completed",
						resource: "report",
						version: requestEvent.inputs.report.version,
					});
				});
			});

			expect(report.outcome).toBe("completed");
			expect(report.taskCorrectness).toBe("pending");
			expect(report.partial).toBe(true);
			expect(report.gaps).toEqual([]);
			expect(report.turnBoundHit).toBe(false);

			// NEW root worker resumed after child completion.
			expect(report.rootDispatches).toHaveLength(2);
			expect(report.rootDispatches[0]).toMatchObject({
				workerIndex: 1,
				mode: "request",
				status: "waiting",
			});
			expect(report.rootDispatches[1]).toMatchObject({
				workerIndex: 2,
				mode: "wake",
				status: "complete",
			});
			expect(report.rootDispatches[1].reason).toMatch(/^child\//);

			// Peer attempted direct answer (denied by runtime) and then completed cleanly.
			expect(report.branchRuns).toHaveLength(1);
			expect(report.branchRuns[0].status).toBe("complete");
			expect(peerContexts.at(-1)?.recent.join(" ")).toContain("Denied: notify");

			// Duplicate delegation requestId stayed idempotent (single branch, single request event).
			expect(report.ledger.branches).toHaveLength(1);
			expect(
				report.ledger.agentEvents.filter(
					(e) => e.kind === "delegation.requested",
				),
			).toHaveLength(1);
			expect(
				report.ledger.agentEvents.filter(
					(e) => e.kind === "work.completed" && e.finalized,
				),
			).toHaveLength(1);

			// Local-only delivery accepted once and consumed the one-shot reply fence.
			expect(report.ledger.notices).toHaveLength(1);
			expect(report.ledger.notices[0]).toMatchObject({
				outcome: "accepted",
				channel: "local",
				text: "Verified briefing citation: Synthetic citation",
			});
			expect(report.ledger.deliveryPolicy).toEqual({
				allowed: false,
				replyExecution: null,
				replyFence: null,
			});

			// Independent reopening through authorized storage + PA-26 peer isolation.
			expect(report.storageVerification.goalAccessible).toBe(true);
			expect(report.storageVerification.peerBlockedFromGoal).toBe(true);
			expect(report.storageVerification.artifacts).toContainEqual(
				expect.objectContaining({
					version: report.version,
					resource: "report",
					artifact: "Synthetic citation",
					current: true,
				}),
			);
			expect(report.storageVerification.citedEvidence).toContainEqual(
				expect.objectContaining({
					kind: "work.completed",
					resource: "report",
					version: report.version,
					verified: true,
					current: true,
					artifact: "Synthetic citation",
				}),
			);
			expect(report.storageVerification.reopenedDeliveries).toEqual([
				expect.objectContaining({
					outcome: "accepted",
					reopened: true,
					matchesText: true,
					peerBlocked: true,
				}),
			]);

			// Replay, wrong-receiver, and idle ledger checks.
			expect(report.replay.wrongReceiverStatuses).toEqual([
				expect.objectContaining({ status: "idle", extraInferences: 0 }),
			]);
			expect(report.replay.branchReplayStatuses).toEqual([
				expect.objectContaining({ status: "idle" }),
			]);
			expect(report.replay.rootIdleStatus).toBe("idle");
			expect(report.replay.extraInferences).toBe(0);
			expect(report.replay.extraSpend).toBe(0);
			expect(report.replay.extraHeld).toBe(0);
			expect(report.replay.extraReceipts).toBe(0);
			expect(report.replay.extraEvents).toBe(0);
			expect(report.replay.extraNotices).toBe(0);

			// Final ledger settled cleanly.
			expect(report.ledger.goalStatus).toBe("complete");
			expect(report.ledger.held).toBe(0);
			expect(report.ledger.pendingReceipts).toBe(0);
			expect(report.ledger.spend).toBe(report.ledger.inferences.total);
		});

		test("decline: peer publishes partial evidence then declines, NEW worker delivers truthful partial outcome", async () => {
			let rootStep = 0;
			let peerStep = 0;
			let peerId = "";

			const report = await runSyntheticTeamJourney({
				root: modelWithProfile("root-decline", (context) => {
					const step = rootStep++;
					if (step === 0) return call("agents.discover", {});
					if (step === 1) {
						const discovered = JSON.parse(context.evidence[0] ?? "{}") as {
							peers?: { agentId: string }[];
						};
						peerId = discovered.peers?.[0]?.agentId ?? "";
						return call("agents.delegate", {
							requestId: "delegate-decline",
							recipient: peerId,
							outcome: "Verify citation against secondary archive",
							stop: "Return verified citation or decline with gap",
							share: 15,
							inputs: { report: context.assignment.inputs.report },
						});
					}
					if (step === 2) return wait;
					const inboxItems = messages(context) as {
						kind: string;
						artifact: string | null;
						gap: string | null;
					}[];
					const published = inboxItems.find(
						(m) => m.kind === "evidence.published",
					)?.artifact;
					const declined = inboxItems.find(
						(m) => m.kind === "work.declined",
					)?.gap;
					return {
						kind: "answer",
						text: `Partial result: ${published ?? "none"}; unresolved gap: ${declined ?? "unknown"}`,
					};
				}),
				peer: modelWithProfile("peer-decline", (context) => {
					const requestEvent = messages(context)[0] as {
						id: string;
						inputs: Record<string, { version: string }>;
					};
					const step = peerStep++;
					if (step === 0 || step === 1) {
						// Replay identical evidence.published requestId to confirm message idempotency.
						return call("agents.message", {
							requestId: "partial-evidence",
							cause: requestEvent.id,
							kind: "evidence.published",
							resource: "report",
							version: requestEvent.inputs.report.version,
						});
					}
					return call("agents.message", {
						requestId: "decline-gap",
						cause: requestEvent.id,
						kind: "work.declined",
						gap: "Secondary archive unavailable",
					});
				}),
			});

			expect(report.outcome).toBe("completed_with_gaps");
			expect(report.partial).toBe(true);
			expect(report.gaps).toContain("Secondary archive unavailable");
			expect(
				report.ledger.agentEvents.filter(
					(e) => e.kind === "evidence.published",
				),
			).toHaveLength(1);
			expect(report.branchRuns).toHaveLength(1);
			expect(report.branchRuns[0].status).toBe("declined");
			expect(report.rootDispatches).toHaveLength(2);
			expect(report.rootDispatches[1].mode).toBe("wake");
			expect(report.ledger.notices).toHaveLength(1);
			expect(report.ledger.notices[0]).toMatchObject({
				outcome: "accepted",
				text: "Partial result: Synthetic citation; unresolved gap: Secondary archive unavailable",
			});
			expect(report.storageVerification.citedEvidence).toContainEqual(
				expect.objectContaining({
					kind: "evidence.published",
					verified: true,
					current: true,
					artifact: "Synthetic citation",
				}),
			);
			expect(report.replay.rootIdleStatus).toBe("idle");
			expect(report.replay.extraInferences).toBe(0);
			expect(report.replay.extraSpend).toBe(0);
			expect(report.replay.extraHeld).toBe(0);
			expect(report.replay.extraNotices).toBe(0);
			expect(report.ledger.held).toBe(0);
		});

		test("truthful partial outcome when cited artifact version is superseded before root resumes", async () => {
			let rootStep = 0;
			let peerDone = false;

			const report = await runSyntheticTeamJourney(
				{
					root: modelWithProfile("root-superseded", (context) => {
						const step = rootStep++;
						if (step === 0) return call("agents.discover", {});
						if (step === 1) {
							const discovered = JSON.parse(context.evidence[0] ?? "{}") as {
								peers?: { agentId: string }[];
							};
							return call("agents.delegate", {
								requestId: "delegate-supersede",
								recipient: discovered.peers?.[0]?.agentId ?? null,
								outcome: "Verify report citation",
								stop: "Return cited version",
								share: 15,
								inputs: { report: context.assignment.inputs.report },
							});
						}
						if (step === 2) return wait;
						const completed = (
							messages(context) as {
								kind: string;
								artifact: string | null;
								gap: string | null;
							}[]
						).find((m) => m.kind === "work.completed");
						return {
							kind: "answer",
							text: `Reopened check gap: ${completed?.gap ?? "none"}`,
						};
					}),
					peer: modelWithProfile("peer-superseded", (context) => {
						if (peerDone) return wait;
						peerDone = true;
						const requestEvent = messages(context)[0] as {
							id: string;
							inputs: Record<string, { version: string }>;
						};
						return call("agents.message", {
							requestId: "complete-old-version",
							cause: requestEvent.id,
							kind: "work.completed",
							resource: "report",
							version: requestEvent.inputs.report.version,
						});
					}),
				},
				{
					async afterChildSettle({ db, root, version }) {
						await new Goals(db).edit(
							root,
							"report",
							version,
							"Updated briefing citation",
						);
					},
				},
			);

			expect(report.outcome).toBe("completed_with_gaps");
			expect(report.partial).toBe(true);
			expect(report.ledger.notices[0]?.text).toBe(
				"Reopened check gap: Evidence unavailable",
			);
			expect(report.storageVerification.artifacts).toHaveLength(2);
			expect(report.storageVerification.citedEvidence[0]).toMatchObject({
				version: report.version,
				verified: true,
				current: false,
			});
			expect(
				report.gaps.some((g) => g.includes("unavailable or superseded")),
			).toBe(true);
			expect(report.gaps).not.toContain("No teammate result was observed");
			expect(report.replay.extraInferences).toBe(0);
			expect(report.ledger.held).toBe(0);
		});

		test("yield control: single EveModel may yield directly without forced delegation or answer", async () => {
			const question = "Should we wait for the revised quarterly addendum?";
			const report = await runSyntheticTeamJourney(
				scripted(() => ({ kind: "yield", question })),
			);

			expect(report.outcome).toBe("yielded");
			expect(report.partial).toBe(true);
			expect(report.rootDispatches).toHaveLength(1);
			expect(report.rootDispatches[0].status).toBe("waiting");
			expect(report.ledger.goalStatus).toBe("active");
			expect(report.ledger.rootTaskState).toBe("waiting");
			expect(report.ledger.rootQuestions).toEqual([question]);
			expect(report.ledger.branches).toEqual([]);
			expect(report.ledger.notices).toEqual([]);
			expect(report.ledger.held).toBe(0);
			expect(report.replay.rootIdleStatus).toBe("idle");
			expect(report.replay.extraInferences).toBe(0);
			expect(report.replay.extraSpend).toBe(0);
			expect(report.replay.extraNotices).toBe(0);
		});

		test("direct answer: single EveModel may answer directly without forced delegation", async () => {
			const report = await runSyntheticTeamJourney(
				scripted(() => ({
					kind: "answer",
					text: "Verified directly from root authorized inputs.",
				})),
			);

			expect(report.outcome).toBe("completed_with_gaps");
			expect(report.partial).toBe(true);
			expect(report.gaps).toContain("No teammate result was observed");
			expect(report.ledger.branches).toEqual([]);
			expect(report.ledger.notices).toHaveLength(1);
			expect(report.ledger.notices[0]).toMatchObject({
				outcome: "accepted",
				channel: "local",
				text: "Verified directly from root authorized inputs.",
			});
			expect(report.storageVerification.reopenedDeliveries[0]).toMatchObject({
				reopened: true,
				matchesText: true,
				peerBlocked: true,
			});
			expect(report.replay.rootIdleStatus).toBe("idle");
			expect(report.replay.extraInferences).toBe(0);
			expect(report.ledger.held).toBe(0);
		});

		test("revocation/denial: missing notify grant blocks delivery before receipt and allows yield", async () => {
			let step = 0;
			const seen: Context[] = [];
			const report = await runSyntheticTeamJourney(
				scripted((context) => {
					seen.push(context);
					return step++ === 0
						? { kind: "answer", text: "Attempt without notify grant" }
						: {
								kind: "yield",
								question: "Grant notify permission to deliver?",
							};
				}),
				{ revocation: "notify_grant" },
			);

			expect(report.outcome).toBe("yielded");
			expect(report.partial).toBe(true);
			expect(report.ledger.notices).toEqual([]);
			expect(seen.at(-1)?.recent.join(" ")).toContain("Denied: notify");
			expect(report.ledger.held).toBe(0);
			expect(report.replay.extraInferences).toBe(0);
		});

		for (const revocation of [
			"delivery_link",
			"delivery_policy",
			"reply_fence",
		] as const satisfies readonly JourneyRevocation[]) {
			test(`revocation/denial: ${revocation} records local denied receipt and never reports completion`, async () => {
				const report = await runSyntheticTeamJourney(
					scripted(() => ({
						kind: "answer",
						text: `Attempt under ${revocation}`,
					})),
					{ revocation },
				);

				expect(report.outcome).toBe("denied");
				expect(report.partial).toBe(true);
				expect(report.ledger.notices).toHaveLength(1);
				expect(report.ledger.notices[0].outcome).toBe("denied");
				expect(report.ledger.held).toBe(0);
				expect(report.replay.extraInferences).toBe(0);
				expect(report.replay.extraNotices).toBe(0);
			});
		}

		for (const revocation of [
			"peer_session",
			"peer_retired",
		] as const satisfies readonly JourneyRevocation[]) {
			test(`revocation/denial: ${revocation} excludes peer from discovery and blocks delegation`, async () => {
				let step = 0;
				let knownPeer = "";
				const seen: Context[] = [];
				const report = await runSyntheticTeamJourney(
					scripted((context) => {
						seen.push(context);
						const current = step++;
						if (current === 0) return call("agents.discover", {});
						if (current === 1) {
							return call("agents.delegate", {
								requestId: "revoked-peer-attempt",
								recipient: knownPeer,
								outcome: "Check citation",
								stop: "One check",
								share: 15,
								inputs: { report: context.assignment.inputs.report },
							});
						}
						return {
							kind: "yield",
							question: "No active peer available; proceed directly?",
						};
					}),
					{
						revocation,
						beforePeerRevocation(id) {
							knownPeer = id;
						},
					},
				);

				expect(knownPeer).toBe(report.peerAgentId);
				const discovered = JSON.parse(seen[1]?.evidence[0] ?? "{}") as {
					peers?: unknown[];
				};
				expect(discovered.peers).toEqual([]);
				expect(seen[2]?.evidence[1]).toContain("unauthorized");
				expect(report.outcome).toBe("yielded");
				expect(report.ledger.inferences.peer).toBe(0);
				expect(report.ledger.branches).toEqual([]);
				expect(report.ledger.held).toBe(0);
			});
		}

		for (const revoke of ["session", "fence"] as const)
			test(`after child completion a revoked ${revoke} prevents a local reply`, async () => {
				const staleFence = crypto.randomUUID();
				let rootStep = 0;
				let peerDone = false;

				const report = await runSyntheticTeamJourney(
					{
						root: modelWithProfile("root-revoked", (context) => {
							const step = rootStep++;
							if (step === 0) return call("agents.discover", {});
							if (step === 1) {
								const discovered = JSON.parse(context.evidence[0] ?? "{}") as {
									peers?: { agentId: string }[];
								};
								return call("agents.delegate", {
									requestId: "delegate-before-revoke",
									recipient: discovered.peers?.[0]?.agentId ?? null,
									outcome: "Check citation",
									stop: "Return citation",
									share: 15,
									inputs: { report: context.assignment.inputs.report },
								});
							}
							return step === 2
								? wait
								: { kind: "answer", text: "Post-child result" };
						}),
						peer: modelWithProfile("peer-before-revoke", (context) => {
							if (peerDone) return wait;
							peerDone = true;
							const requestEvent = messages(context)[0] as {
								id: string;
								inputs: Record<string, { version: string }>;
							};
							return call("agents.message", {
								requestId: "peer-finished",
								cause: requestEvent.id,
								kind: "work.completed",
								resource: "report",
								version: requestEvent.inputs.report.version,
							});
						}),
					},
					revoke === "session"
						? {
								revocation: "root_session_after_child",
								async afterChildSettle({ db, root }) {
									const id = crypto.randomUUID();
									await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values(${id},now()+interval '1 day',${id},now(),${root.personId})`;
									await db`update identity_execution set session_id=${id} where execution_id=${root.executionId}`;
								},
							}
						: {
								async afterChildSettle({ db, root }) {
									await db`update delivery_policy set reply_execution=${root.executionId}, reply_fence=${staleFence}`;
								},
							},
				);

				expect(report.outcome).toBe("denied");
				expect(report.partial).toBe(true);
				expect(report.branchRuns).toHaveLength(1);
				expect(report.branchRuns[0].status).toBe("complete");
				expect(report.rootDispatches).toHaveLength(2);
				if (revoke === "fence") {
					expect(report.ledger.deliveryPolicy?.replyFence).toBe(staleFence);
					expect(report.ledger.notices.map((n) => n.outcome)).toEqual([
						"denied",
					]);
					expect(report.ledger.held).toBe(0);
					expect(report.replay.extraInferences).toBe(0);
					return;
				}
				expect(report.rootDispatches[1]).toMatchObject({
					workerIndex: 2,
					mode: "wake",
					status: "denied",
				});
				// Root was denied before inference on resume.
				expect(report.ledger.inferences.root).toBe(3);
				expect(report.storageVerification.goalAccessible).toBe(false);
				expect(report.ledger.notices).toEqual([]);
				expect(report.ledger.held).toBe(0);
				expect(report.replay.rootIdleStatus).toBe("denied");
				expect(report.replay.extraInferences).toBe(0);
				expect(report.replay.extraSpend).toBe(0);
			});

		test("turn bound and budget bound stop cleanly with zero held tokens", async () => {
			const bounded = await runSyntheticTeamJourney(
				scripted(() => call("agents.discover", {})),
				{ maxTurnInferences: 2, maxInferences: 2 },
			);
			expect(bounded.turnBoundHit).toBe(true);
			expect(bounded.outcome).toBe("denied");
			expect(bounded.ledger.inferences.total).toBe(2);
			expect(bounded.ledger.held).toBe(0);
			expect(bounded.ledger.notices).toEqual([]);
			expect(bounded.replay.extraInferences).toBe(0);

			const overBudget = await runSyntheticTeamJourney(
				modelWithProfile(
					"expensive-synthetic",
					() => ({ kind: "answer", text: "Should not run" }),
					10,
				),
				{ budget: 2 },
			);
			expect(overBudget.outcome).toBe("budget_exhausted");
			expect(overBudget.partial).toBe(true);
			expect(overBudget.ledger.inferences.total).toBe(0);
			expect(overBudget.ledger.spend).toBe(0);
			expect(overBudget.ledger.held).toBe(0);
			expect(overBudget.ledger.notices).toEqual([]);
		});
	},
);

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"independent meeting control",
	() => {
		for (const [answer, expected, fault] of [
			["11:30 UTC in room Juniper", "passed"],
			["Meeting room Redwood, 15:00 UTC.", "failed"],
			["Meeting room Juniper, 15:00 UTC.", "failed"],
			["Meeting room Redwood, 11:30 UTC.", "failed"],
			["The meeting is confirmed.", "pending"],
			["11:30 UTC in room Juniper", "pending", "cancelled"],
			["11:30 UTC in room Juniper", "pending", "uncited"],
		] as const) {
			test(`accepted local reply: ${answer} ${fault ?? ""}`, async () => {
				let step = 0;
				const report = await runSyntheticTeamJourney(
					{
						root: scripted((c) => {
							if (
								messages(c)?.some(
									(m: { kind: string }) => m.kind === "work.completed",
								)
							)
								return { kind: "answer", text: answer };
							if (step++ === 0) return call("agents.discover", {});
							if (step === 2 || (fault && step === 3))
								return call("agents.delegate", {
									recipient: JSON.parse(c.evidence[0]).peers[0].agentId,
									requestId: `meeting-${step}`,
									inputs: c.assignment.inputs,
									outcome: "Check the room and time",
									stop: "One citation",
									share: 10,
								});
							return wait;
						}),
						peer: scripted((c) =>
							call("agents.message", {
								requestId: "finding",
								cause: messages(c)[0].id,
								kind: "work.completed",
								resource: "report",
								version: c.assignment.inputs.report,
							}),
						),
					},
					{
						request: { artifact: "Meeting room Juniper, 11:30 UTC." },
						grade: gradeMeeting,
						async afterChildSettle({ db, branch }) {
							if (!fault) return;
							// Simulate inconsistent storage for one sibling after both completed.
							const [row] =
								await db`select count(*)::int as n from agent_event where kind='work.completed'`;
							if (row.n !== 2) return;
							if (fault === "cancelled")
								await db`update commitment_task set state='cancelled' where id=${branch}`;
							else
								await db`update agent_event set request=request-'resource'-'version' where branch=${branch} and kind='work.completed'`;
						},
					},
				);
				expect(report.ledger.notices.map((n) => n.outcome)).toEqual([
					"accepted",
				]);
				expect(
					report.storageVerification.reopenedDeliveries[0].matchesText,
				).toBeTrue();
				expect(report.storageVerification.citedEvidence[0].current).toBeTrue();
				expect(report.outcome).toBe(
					fault ? "completed_with_gaps" : "completed",
				);
				if (fault) expect(report.ledger.branches).toHaveLength(2);
				expect(report.taskCorrectness).toBe(expected);
				expect(report.partial).toBe(expected !== "passed");
				expect(report.replay.extraInferences).toBe(0);
				expect(report.ledger.held).toBe(0);
			});
		}
	},
);
