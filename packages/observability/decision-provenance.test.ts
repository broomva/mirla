import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SQL } from "bun";
import { createWorker, runBranch } from "../../apps/worker/index";
import { operations as handoffOperations } from "../agents/handoffs";
import { Billing } from "../billing";
import {
	type Request as BrokerRequest,
	createBroker,
} from "../capabilities/broker";
import { Goals } from "../commitments/goals";
import { pin } from "../commitments/goals/authority";
import { createAuth, createIdentity, type Execution } from "../identity";
import type { Context, EveTool } from "../runtime";
import {
	assertDecisionProvenanceRedacted,
	buildDecisionProvenanceAuditExample,
	createBrokerDecisionHook,
	createDecisionReceiptSink,
	createWorkerDecisionHook,
	DECISION_AUDIT_EXAMPLE_VERSION,
	DECISION_PROVENANCE_SCHEMA,
	DECISION_RECEIPT_SCHEMA,
	type DecisionReceiptInput,
	readDecisionReceipts,
	reconstructDecisionProvenance,
	sanitizeDecisionOpaqueId,
	sanitizeDecisionReceipt,
	sanitizeGrantRevision,
	verifyApprovalBinding,
} from "./decision-provenance";
import { createLocalTraceSink, readLocalTraces } from "./evlog";
import { Usage } from "./index";

const socket = process.env.MIRLA_TEST_SOCKET;
const port = Number(process.env.PGPORT || 5432);
const pgRequire = createRequire(import.meta.resolve("../identity/index.ts"));
const { Pool } = pgRequire("pg") as {
	Pool: new (config: {
		host: string;
		port: number;
		user: string;
		database: string;
	}) => {
		query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
		end: () => Promise<void>;
	};
};

const key = new Uint8Array(32).fill(7);

function must<T>(value: T | null | undefined, label = "value"): T {
	if (value === null || value === undefined) {
		throw new Error(`Expected ${label} to be present`);
	}
	return value;
}

// ---------------------------------------------------------------------------
// 1. Unit & Red/Green Invariant Controls (no database required)
// ---------------------------------------------------------------------------

describe("PA-12/16 decision provenance unit & red/green controls", () => {
	test("concurrent broker calls retain their own operation, scope and receipt", async () => {
		const sink = createDecisionReceiptSink({
			enabled: true,
			sink: { kind: "memory" },
		});
		const hook = createBrokerDecisionHook(sink);
		const execution = {
			executionId: "exec_1",
			personId: "person_1",
			workspaceId: "space_1",
			goalId: "goal_1",
			grantRevision: "grant_1",
			sourceId: null,
		};
		const worker = createWorkerDecisionHook(sink, { execution });
		const first = hook.bind({ operationId: "op_first", execution });
		execution.goalId = "goal_2";
		const second = hook.bind({
			operationId: "op_second",
			execution,
			role: "peer",
		});
		const receipt = {
			id: "receipt_two",
			operation: null,
			outcome: "revoked",
		} as const;
		await second(receipt);
		await first({ id: "receipt_one", operation: null, outcome: "denied" });
		expect(await second(receipt)).toBeNull();
		const rows = await sink.read();
		expect(
			rows.map((r) => [
				r.operationId,
				r.scope.goalId,
				r.effect.brokerReceiptId,
			]),
		).toEqual([
			["op_second", "goal_2", "receipt_two"],
			["op_first", "goal_1", "receipt_one"],
		]);
		const variant = {
			...rows[0],
			effect: { ...rows[0].effect, brokerReceiptId: "receipt_other" },
		};
		const projected = async (decisionReceipts: typeof rows) =>
			(
				await reconstructDecisionProvenance({
					scope: rows[0].scope,
					decisionReceipts,
				})
			).records;
		const disputed = await projected([variant, rows[0], variant]);
		expect(disputed).toHaveLength(2);
		expect(disputed.map((row) => row.proofStatus)).toEqual([
			"conflict",
			"conflict",
		]);
		expect(await projected([rows[0], variant, rows[0]])).toEqual(disputed);
		expect(rows[0].actor.narrowerThanRoot).toBe(true);
		expect(rows[1].actor.narrowerThanRoot).toBeNull();
		expect(rows[1].actor.role).toBe("unknown");
		for (const outcome of [
			"denied",
			"failed",
			"revoked",
			"expired",
			"completed",
		] as const) {
			for (const id of ["bad//opaque", "unknown", ""]) {
				for (const metered of [undefined, true, false]) {
					const invalid = must(
						await hook.bind({
							execution,
							operationId: "op_invalid_broker",
							metered,
						})({
							id,
							operation: "publish",
							outcome,
						}),
					);
					const [record] = (
						await reconstructDecisionProvenance({
							scope: invalid.scope,
							decisionReceipts: [invalid],
						})
					).records;
					expect(record.effect.status).toBe("unknown");
					expect(record.effect.sideEffectOccurred).toBeNull();
					expect(record.unknowns).toContain("broker_receipt_missing");
					expect(invalid.cost.reportedSpent).toBeNull();
					expect(record.cost.status).toBe(
						metered === false ? "known" : "unknown",
					);
					expect(record.cost.spent).toBe(metered === false ? 0 : null);
					expect(record.unknowns.includes("cost_unverified")).toBe(
						metered !== false,
					);
				}
			}
		}
		for (const outcome of [
			"completed",
			"failed",
			"revoked",
			"expired",
			"denied",
		] as const) {
			for (const metered of [true, false, undefined]) {
				const row = must(
					await hook.bind({
						execution,
						operationId: "op_broker_usage",
						metered,
					})({ ...receipt, outcome }),
				);
				const rec = (
					await reconstructDecisionProvenance({
						scope: row.scope,
						decisionReceipts: [row],
					})
				).records[0];
				const unknown = metered ?? outcome !== "denied";
				expect(rec.cost.spent).toBe(unknown ? null : 0);
				expect(rec.unknowns.includes("cost_unverified")).toBe(unknown);
			}
		}
		for (const status of [undefined, "unknown", "not_required"] as const) {
			const row = must(
				await hook.bind({
					execution,
					operationId: "op_broker_partial",
					approval: {
						status,
						approvalId: "appr_1",
						approverId: "owner_1",
						approverKind: "owner",
						approvedGrantRevision: "old_grant",
					},
				})({ ...receipt, outcome: "completed" }),
			);
			const rec = (
				await reconstructDecisionProvenance({
					scope: row.scope,
					decisionReceipts: [row],
				})
			).records[0];
			expect(rec.approval.status).toBe("unknown");
			expect(rec.unknowns).toContain("approver_unverified");
			expect(rec.proofStatus).toBe("conflict");
		}
		for (const effect of [
			{
				brokerOutcome: "completed",
				adapterInvoked: true,
				deliveryOutcome: "denied",
			},
			{ brokerOutcome: "denied", adapterInvoked: true },
			{ brokerOutcome: "completed", adapterInvoked: false },
			{ brokerOutcome: "denied", deliveryOutcome: "accepted" },
			{ brokerOutcome: "failed", deliveryOutcome: "accepted" },
		] as const) {
			const claim = sanitizeDecisionReceipt({
				...rows[0],
				outcome: "allow",
				effect: { ...effect, brokerReceiptId: "br_1" },
			});
			const rec = (
				await reconstructDecisionProvenance({
					scope: claim.scope,
					decisionReceipts: [claim],
				})
			).records[0];
			expect(rec.proofStatus).toBe("conflict");
			expect(rec.effect.status).toBe("unknown");
			expect(rec.effect.sideEffectOccurred).toBeNull();
			expect(rec.unknowns).toContain("effect_receipt_missing");
		}
		for (const brokerOutcome of ["revoked", "expired"] as const) {
			for (const deliveryOutcome of ["denied", "stale"] as const) {
				for (const adapterInvoked of [null, false]) {
					const claim = sanitizeDecisionReceipt({
						...rows[0],
						effect: { brokerOutcome, deliveryOutcome, adapterInvoked },
					});
					const rec = (
						await reconstructDecisionProvenance({
							scope: claim.scope,
							decisionReceipts: [claim],
						})
					).records[0];
					expect(rec.effect.sideEffectOccurred).toBeNull();
					expect(rec.effect.status).toBe("unknown");
					expect(rec.unknowns).toContain("effect_receipt_missing");
				}
			}
		}
		for (const outcome of ["deny", "pending_approval", "refusal"] as const) {
			const claim = sanitizeDecisionReceipt({
				...rows[1],
				outcome,
				effect: { brokerOutcome: "completed" },
			});
			const rec = (
				await reconstructDecisionProvenance({
					scope: claim.scope,
					decisionReceipts: [claim],
				})
			).records[0];
			expect(rec.proofStatus).toBe("conflict");
			expect(rec.effect.sideEffectOccurred).toBeNull();
			expect(rec.unknowns).toContain("effect_receipt_missing");
		}
		const unsupported = must(
			await hook.bind({ operationId: "unsupported_broker", execution })({
				...receipt,
				outcome: "unsupported" as never,
			}),
		);
		expect(unsupported.outcome).toBe("unknown");
		expect(unsupported.effect.brokerOutcome).toBeNull();
		expect(unsupported.effect.adapterInvoked).toBeNull();
		const malformed = sanitizeDecisionReceipt({
			...rows[1],
			effect: { brokerOutcome: "unsupported" as never },
		});
		expect(malformed.effect.brokerOutcome).toBeNull();
		const malformedReport = await reconstructDecisionProvenance({
			scope: malformed.scope,
			decisionReceipts: [malformed],
		});
		expect(malformedReport.records[0].proofStatus).toBe("pending");
		const unbound = await createWorkerDecisionHook(sink, {
			execution: { ...execution, agentId: "worker_one" },
			role: "unknown",
			narrowerThanRoot: null,
		}).recordPolicyDecision({
			operationId: "op_unbound",
			capability: "publish",
			verdict: "deny",
		});
		expect(unbound?.actor.rootAgentId).toBeNull();
		expect(unbound?.actor.narrowerThanRoot).toBeNull();
		const peerDecision = await createWorkerDecisionHook(sink, {
			execution,
			role: "peer",
		}).recordPolicyDecision({
			operationId: "op_peer",
			capability: "publish",
			verdict: "deny",
		});
		expect(peerDecision?.surface).toBe("peer_delegation");
		expect(peerDecision?.reasonCode).toBe("narrower_peer_scope_denied");
		expect(rows[0].effect.adapterInvoked).toBeNull();
		expect(
			(
				await reconstructDecisionProvenance({
					scope: execution,
					decisionReceipts: rows,
				})
			).records[0].proofStatus,
		).toBe("pending");
		for (const verdict of ["unknown", "error"] as const) {
			const receipt = must(
				await worker.recordPolicyDecision({
					operationId: `op_${verdict}_verdict`,
					capability: "publish",
					verdict,
				}),
			);
			const replay = await reconstructDecisionProvenance({
				scope: receipt.scope,
				decisionReceipts: [receipt],
			});
			for (const row of [
				receipt,
				sanitizeDecisionReceipt(receipt),
				replay.records[0],
			]) {
				expect(row.outcome).toBe("unknown");
				expect(row.reasonCode).toBe("unknown_reason");
				expect(row.approval.required).toBe(false);
				expect(row.approval.status).toBe("unknown");
			}
			expect(receipt.cost.reportedSpent).toBeNull();
			expect(replay.records[0].cost.spent).toBeNull();
			expect(replay.records[0].unknowns).toContain("cost_unverified");
			for (const metered of [undefined, true, false]) {
				const partial = must(
					await worker.recordPolicyDecision({
						operationId: "partial_owner",
						capability: "publish",
						verdict,
						approval: {
							approvalId: "batch_1",
							approverId: "owner_1",
							approverKind: "owner",
						},
						reportedSpent: 3,
						metered,
					}),
				);
				expect(partial.cost.reportedSpent).toBe(3);
				const report = await reconstructDecisionProvenance({
					scope: partial.scope,
					decisionReceipts: [partial],
				});
				const observed = report.records[0];
				expect(report.summary.totalSettledCost).toBe(0);
				expect(observed.cost.spent).toBe(metered === false ? 3 : null);
				expect(observed.approval.status).toBe("unknown");
				expect(observed.approval.approverId).toBeNull();
				expect(observed.unknowns).toContain("approver_unverified");
			}
			expect(replay.records[0].proofStatus).toBe("pending");
		}
		for (const verdict of ["unknown", "error"] as const) {
			for (const status of ["pending", "unknown", "refused"] as const) {
				const row = must(
					await worker.recordPolicyDecision({
						operationId: "uncertain_policy",
						capability: "publish",
						verdict,
						approval: { required: true, status },
					}),
				);
				const replay = await reconstructDecisionProvenance({
					scope: row.scope,
					decisionReceipts: [row],
				});
				for (const record of [row, replay.records[0]]) {
					expect(record.outcome).toBe("unknown");
					expect(record.approval.required).toBe(true);
					expect(record.approval.status).toBe(status);
				}
				expect(replay.records[0].proofStatus).toBe("pending");
			}
		}
		for (const verdict of ["allow", "deny", "error", "unknown"] as const) {
			for (const approval of [
				{
					approvalId: "batch_1",
					approverId: "owner_1",
					approverKind: "owner" as const,
				},
				{ approverId: "owner_1", approvedGrantRevision: "rev1" },
			]) {
				const row = must(
					await worker.recordPolicyDecision({
						operationId: null,
						capability: "publish",
						verdict,
						approval,
					}),
				);
				for (const receipt of [
					row,
					sanitizeDecisionReceipt({
						...row,
						outcome: verdict === "error" ? "unknown" : verdict,
						approval,
					}),
				]) {
					const report = await reconstructDecisionProvenance({
						scope: row.scope,
						decisionReceipts: [receipt],
					});
					const rec = report.records[0];
					expect(rec.approval.status).toBe("unknown");
					expect(rec.approval.approverId).toBeNull();
					expect(rec.unknowns).toContain("approver_unverified");
					expect(rec.proofStatus).not.toBe("verified");
				}
			}
		}
		const optionalUnknown = await worker.recordPolicyDecision({
			operationId: "op_unknown_optional",
			capability: "publish",
			verdict: "allow",
			approval: { required: false, status: "unknown" },
		});
		expect(optionalUnknown?.outcome).toBe("pending_approval");
		const unresolved = await worker.recordPolicyDecision({
			operationId: "op_unknown",
			capability: "publish",
			verdict: "allow",
			approval: { required: true, status: "unknown" },
		});
		expect(unresolved?.scope.goalId).toBe("goal_1");
		expect(unresolved?.outcome).toBe("pending_approval");
		expect(await sink.read({ operationId: "" })).toEqual([]);
		expect(
			await sink.record({ ...rows[0], scope: { ...execution, goalId: "" } }),
		).toBeNull();
		expect(() =>
			createDecisionReceiptSink({
				enabled: true,
				sink: { kind: "memory", maxEvents: -1 },
			}),
		).toThrow();
	});
	test("approval uncertainty and attempted effects survive reconstruction", async () => {
		const scope = {
			personId: "person_1",
			workspaceId: "space_1",
			goalId: "goal_1",
		};
		const sink = createDecisionReceiptSink({
			enabled: true,
			sink: { kind: "memory" },
		});
		const hook = createWorkerDecisionHook(sink, {
			execution: {
				...scope,
				executionId: "exec_1",
				sourceId: null,
				grantRevision: "rev1",
			},
			policyRevision: "pol1",
		});
		const base = {
			operationId: "operation_1",
			capability: "publish",
			approval: { required: true, status: "pending" as const },
		};
		const denied = must(
			await hook.recordPolicyDecision({
				...base,
				verdict: "deny",
				adapterInvoked: false,
			}),
		);
		expect(denied.outcome).toBe("deny");
		expect(denied.approval.required).toBe(true);
		const inspect = async (row: typeof denied) =>
			(await reconstructDecisionProvenance({ scope, decisionReceipts: [row] }))
				.records[0];
		for (const verdict of ["error", "unknown"] as const) {
			for (const adapterInvoked of [true, false]) {
				const row = must(
					await hook.recordPolicyDecision({ ...base, verdict, adapterInvoked }),
				);
				const replay = await inspect(row);
				expect(replay.outcome).toBe("unknown");
				expect(replay.proofStatus).toBe(
					adapterInvoked ? "conflict" : "pending",
				);
				expect(replay.effect.sideEffectOccurred).toBe(
					adapterInvoked ? null : false,
				);
			}
		}
		expect((await inspect(denied)).proofStatus).toBe("pending");
		for (const verdict of ["deny", "approval"] as const) {
			const row = must(
				await hook.recordPolicyDecision({
					...base,
					verdict,
					adapterInvoked: true,
				}),
			);
			const conflict = await inspect(row);
			expect(conflict.proofStatus).toBe("conflict");
			expect(conflict.effect.sideEffectOccurred).toBeNull();
		}
		const uncertain = must(
			await hook.recordPolicyDecision({ ...base, verdict: "approval" }),
		);
		expect((await inspect(uncertain)).effect.sideEffectOccurred).toBeNull();
		const approved = {
			required: true,
			status: "approved" as const,
			approverId: "owner_1",
			approverKind: "owner" as const,
			approvalId: "approval_1",
			approvedPolicyRevision: "pol1",
			approvedGrantRevision: "rev1",
		};
		for (const verdict of ["approval", "unknown", "error"] as const) {
			const row = must(
				await hook.recordPolicyDecision({
					...base,
					verdict,
					approval: approved,
				}),
			);
			for (const record of [row, await inspect(row)]) {
				expect(record.outcome).toBe(
					verdict === "approval" ? "pending_approval" : "unknown",
				);
				expect(record.approval.status).toBe("approved");
				expect(record.approval.approverId).toBe(approved.approverId);
				expect(record.approval.approvalId).toBe(approved.approvalId);
			}
		}
		for (const verdict of ["allow", "deny"] as const) {
			for (const approval of [
				{ ...approved, inferred: true },
				{ ...approved, approverId: null },
			]) {
				const row = must(
					await hook.recordPolicyDecision({ ...base, verdict, approval }),
				);
				const replay = await inspect(row);
				expect(replay.unknowns).toContain("approval_binding_missing");
				expect(replay.unknowns).toContain("approver_unverified");
				expect(replay.approval.approverId).toBeNull();
				expect(replay.outcome).toBe(
					verdict === "deny" ? "deny" : "pending_approval",
				);
			}
		}
		for (const approverKind of [null, "unknown"] as const) {
			const row = must(
				await hook.recordPolicyDecision({
					...base,
					verdict: "allow",
					approval: { ...approved, status: "refused", approverKind },
				}),
			);
			expect((await inspect(row)).unknowns).toContain("approver_unverified");
		}
		for (const required of [undefined, false]) {
			const claim = { ...approved, required };
			for (const verdict of ["approval", "allow"] as const) {
				const refused = must(
					await hook.recordPolicyDecision({
						...base,
						verdict,
						approval: { ...claim, status: "refused" },
					}),
				);
				expect(refused.outcome).toBe("refusal");
				expect(refused.approval.status).toBe("refused");
			}
			for (const approval of [
				{ required, status: "pending" as const },
				{ ...claim, inferred: true },
			]) {
				const pending = must(
					await hook.recordPolicyDecision({
						...base,
						verdict: "allow",
						approval,
					}),
				);
				expect(pending.outcome).toBe("pending_approval");
			}
			const stale = must(
				await hook.recordPolicyDecision({
					...base,
					verdict: "deny",
					approval: { ...claim, approvedGrantRevision: "old_grant" },
				}),
			);
			expect(stale.outcome).toBe("stale_approval_after_revocation");
			const revoked = must(
				await createBrokerDecisionHook(sink).bind({
					execution: {
						...scope,
						executionId: "exec_1",
						sourceId: null,
						grantRevision: "rev1",
					},
					operationId: "revoked_call",
					policyRevision: "pol1",
					approval: claim,
				})({ id: "revoked_receipt", operation: null, outcome: "revoked" }),
			);
			expect(revoked.approval.revokedAfterApproval).toBe(true);
			expect(revoked.outcome).toBe("stale_approval_after_revocation");
		}
		for (const required of [false, undefined]) {
			for (const status of [undefined, "not_required", "pending"] as const) {
				const input = {
					scope,
					outcome: "allow" as const,
					reasonCode: "policy_allowed" as const,
					versions: { grantRevision: "rev1", policyRevision: "pol1" },
				};
				const inferred = must(
					await sink.record({
						...input,
						approval: { required, status, inferred: true },
					}),
				);
				expect(inferred.outcome).toBe("pending_approval");
				const approval = {
					...approved,
					status,
					required,
					reportedApproved: true as const,
				};
				const row = sanitizeDecisionReceipt({ ...input, approval });
				expect(row.outcome).toBe("pending_approval");
				expect(row.approval.reportedApproved).toBe(true);
				expect(
					sanitizeDecisionReceipt({
						...row,
						versions: { ...row.versions, grantRevision: "rev2" },
					}).outcome,
				).toBe("stale_approval_after_revocation");
				const broker = must(
					await createBrokerDecisionHook(sink).bind({
						execution: {
							...scope,
							executionId: "exec_1",
							sourceId: null,
							grantRevision: "rev1",
						},
						operationId: "deferred_broker",
						policyRevision: "pol1",
						approval,
					})({ id: "deferred_revoked", operation: null, outcome: "revoked" }),
				);
				expect(broker.outcome).toBe("stale_approval_after_revocation");
				expect(broker.reasonCode).toBe("approval_stale_revoked");
			}
		}
		for (const inferred of [false, true]) {
			const approval = {
				...approved,
				status: "not_required" as const,
				revokedAfterApproval: true,
				inferred,
			};
			const row = must(
				await hook.recordPolicyDecision({
					...base,
					verdict: "allow",
					approval,
				}),
			);
			expect(row.outcome).toBe(
				inferred ? "pending_approval" : "stale_approval_after_revocation",
			);
		}
		expect(
			verifyApprovalBinding({ required: false, inferred: true })
				.outcomeOverride,
		).toBe("pending_approval");
		// A saved approval's own current revision cannot hide an execution rotation.
		const saved = { ...approved, currentGrantRevision: "rev1" };
		for (const grantRevision of ["rev1", "rev2"]) {
			const execution = {
				...scope,
				executionId: "exec_1",
				sourceId: null,
				grantRevision,
			};
			const expected =
				grantRevision === "rev1" ? "allow" : "stale_approval_after_revocation";
			const worker = must(
				await createWorkerDecisionHook(sink, {
					execution,
					policyRevision: "pol1",
				}).recordPolicyDecision({ ...base, verdict: "allow", approval: saved }),
			);
			const broker = must(
				await createBrokerDecisionHook(sink).bind({
					execution,
					operationId: "broker_saved",
					policyRevision: "pol1",
					approval: saved,
				})({ id: "saved_receipt", operation: null, outcome: "completed" }),
			);
			const replay = {
				...worker,
				outcome: "allow" as const,
				approval: { ...worker.approval, ...saved, revokedAfterApproval: false },
			};
			for (const row of [
				worker,
				broker,
				sanitizeDecisionReceipt(replay),
				await inspect(replay),
			]) {
				expect(row.outcome).toBe(expected);
				expect(row.approval.currentGrantRevision).toBe(grantRevision);
				expect(row.approval.status).toBe(
					grantRevision === "rev1" ? "approved" : "stale_after_revocation",
				);
			}
		}
		const complete = createBrokerDecisionHook(sink).bind({
			execution: {
				...scope,
				executionId: "exec_1",
				sourceId: null,
				grantRevision: "rev1",
			},
			operationId: "policy_rotation",
			policyRevision: "pol2",
			approval: approved,
		});
		const rotatedBroker = must(
			await complete({
				id: "broker_rotation",
				operation: null,
				outcome: "denied",
			}),
		);
		expect(rotatedBroker.outcome).toBe("stale_approval_after_revocation");
		expect(rotatedBroker.reasonCode).toBe("approval_stale_policy_rotated");
		for (const rotated of ["policy", "grant"]) {
			const row = must(
				await hook.recordPolicyDecision({
					...base,
					verdict: "allow",
					policyRevision: rotated === "policy" ? "pol2" : "pol1",
					approval: {
						...approved,
						currentGrantRevision: rotated === "grant" ? "rev2" : "rev1",
					},
				}),
			);
			expect(row.reasonCode).toBe(
				rotated === "grant"
					? "approval_stale_grant_rotated"
					: "approval_stale_policy_rotated",
			);
			expect(row.versions.grantRevision).toBe("rev1");
			expect(row.approval.currentGrantRevision).toBe(
				rotated === "grant" ? "rev2" : "rev1",
			);
			expect(sanitizeDecisionReceipt(row)).toEqual(row);
			expect((await inspect(row)).reasonCode).toBe(row.reasonCode);
		}
		for (const value of [
			"sk-live-secret-token-12345678",
			"sk_test_synthetic_only",
		]) {
			expect(sanitizeDecisionOpaqueId(value)).toBeNull();
			expect(assertDecisionProvenanceRedacted({ id: value }).ok).toBe(false);
		}
	});
	test("revocation alone cannot establish prior approval", async () => {
		const sink = createDecisionReceiptSink({
			enabled: true,
			sink: { kind: "memory" },
		});
		const execution = {
			executionId: "exec_1",
			personId: "person_1",
			workspaceId: "space_1",
			goalId: "goal_1",
			grantRevision: "grant_1",
			sourceId: null,
		};
		for (const status of ["pending", "refused"] as const) {
			const finish = createBrokerDecisionHook(sink).bind({
				execution,
				operationId: `op_${status}`,
				approval: { required: true, status },
			});
			const row = must(
				await finish({
					id: `receipt_${status}`,
					operation: null,
					outcome: "revoked",
				}),
			);
			expect(row.approval.status).toBe(status);
			expect(row.approval.revokedAfterApproval).toBe(false);
			expect(row.outcome).toBe(
				status === "pending" ? "pending_approval" : "refusal",
			);
			expect(row.reasonCode).toBe(
				status === "pending" ? "approval_required" : "approval_refused",
			);
		}
		const refused = must(
			await createWorkerDecisionHook(sink, {
				execution,
				policyRevision: "policy_1",
			}).recordPolicyDecision({
				operationId: "refused_allow",
				capability: "publish",
				verdict: "allow",
				reasonCode: "narrower_peer_capability_allowed",
				approval: { required: true, status: "refused" },
			}),
		);
		expect(refused.reasonCode).toBe("approval_refused");
		for (const reasonCode of [
			"approval_dismissed",
			"narrower_peer_delegation_declined",
		] as const) {
			const result = must(
				await createWorkerDecisionHook(sink, {
					execution,
					policyRevision: "policy_1",
				}).recordPolicyDecision({
					operationId: reasonCode,
					capability: "publish",
					verdict: "allow",
					reasonCode,
					approval: { required: true, status: "refused" },
				}),
			);
			expect(result.reasonCode).toBe(reasonCode);
		}
		const deny = must(
			await createWorkerDecisionHook(sink, {
				execution,
				policyRevision: "policy_1",
			}).recordPolicyDecision({
				operationId: "op_deny",
				capability: "publish",
				verdict: "deny",
				approval: {
					required: true,
					status: "approved",
					approverKind: "owner",
					approverId: "owner_1",
					approvalId: "approval_1",
					approvedPolicyRevision: "policy_1",
					approvedGrantRevision: "grant_1",
				},
			}),
		);
		expect(deny.outcome).toBe("deny");
		expect(deny.approval.status).toBe("approved");
	});
	test("unbound stale assertions cannot establish an approval", () => {
		for (const inferred of [true, false]) {
			const result = verifyApprovalBinding({
				required: true,
				status: "stale_after_revocation",
				inferred,
				revokedAfterApproval: true,
			});
			expect(result.approval.status).toBe("pending");
			expect(result.unknowns).toContain("approval_binding_missing");
		}
	});
	test("binding overrides replace allow reasons", () => {
		for (const reasonCode of [
			"policy_allowed",
			"approval_granted",
			"delivery_accepted",
		] as const) {
			expect(
				sanitizeDecisionReceipt({
					scope: { personId: "p1", workspaceId: "w1", goalId: "g1" },
					outcome: "pending_approval",
					reasonCode,
					approval: { required: true, status: "pending" },
				}).reasonCode,
			).toBe("approval_required");
		}
		for (const reasonCode of [
			"broker_completed",
			"narrower_peer_capability_allowed",
			"delivery_accepted",
		] as const) {
			for (const status of ["pending", "refused"] as const) {
				const receipt = sanitizeDecisionReceipt({
					scope: { personId: "p1", workspaceId: "w1", goalId: "g1" },
					outcome: "allow",
					reasonCode,
					approval: { required: true, status },
				});
				expect(receipt.reasonCode).toBe(
					status === "pending" ? "approval_required" : "approval_refused",
				);
			}
		}
	});
	test("redaction checks opaque credential prefixes without explicit canaries", () => {
		for (const scheme of ["postgres", "postgresql"]) {
			expect(
				assertDecisionProvenanceRedacted({
					value: `database=${scheme}://user:pass@localhost:5432/db`,
				}).ok,
			).toBe(false);
		}
		for (const prefix of [
			"pk_",
			"rk_",
			"github_pat_",
			"AIza",
			"ASIA",
			"xoxb-",
			"npm_",
		]) {
			expect(
				assertDecisionProvenanceRedacted({
					value: `key=${prefix}synthetic_marker`,
				}).ok,
			).toBe(false);
			expect(
				sanitizeDecisionOpaqueId(`op_${prefix}synthetic_marker`),
			).toBeNull();
			expect(
				assertDecisionProvenanceRedacted({
					value: `key ${prefix}synthetic_marker`,
				}).ok,
			).toBe(false);
			expect(
				assertDecisionProvenanceRedacted({ id: `${prefix}synthetic_marker` })
					.ok,
			).toBe(false);
		}
	});
	test("redaction strips chain of thought, secrets, URLs and raw inputs", () => {
		const canaries = [
			"CHAIN_OF_THOUGHT_SECRET",
			"sk-live-secret-token-12345678",
			"RAW_USER_PROMPT_PAYLOAD",
			"https://internal.example.test/private?token=abc",
			"Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
			"postgres://user:pass@localhost:5432/db",
		];

		const hostileInput = {
			decisionId: "dec_redaction_01",
			operationId: "sk-live-secret-token-12345678",
			parentOperationId: "https://internal.example.test/private?token=abc",
			surface: "worker_policy",
			outcome: "allow",
			reasonCode: "policy_allowed",
			scope: {
				personId: "person_safe_1",
				workspaceId: "space_safe_1",
				goalId: "goal_safe_1",
			},
			trigger: {
				mode: "request",
				turnTrigger: "request",
				claimReason: "request",
				triggerId: "RAW_USER_PROMPT_PAYLOAD with spaces",
			},
			actor: {
				executionId: "exec_safe_1",
				agentId: "agent_safe_1",
				role: "primary",
			},
			versions: {
				policyId: "policy_v1",
				policyRevision: "prev_1",
				grantRevision: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
			},
			effect: {
				capability: "connector.read",
				destinationRef: "postgres://user:pass@localhost:5432/db",
			},
			// Hostile extra fields that MUST NEVER survive sanitization
			reasoning: "CHAIN_OF_THOUGHT_SECRET",
			chainOfThought: "CHAIN_OF_THOUGHT_SECRET",
			prompt: "RAW_USER_PROMPT_PAYLOAD",
			rawInput: { secret: "sk-live-secret-token-12345678" },
			token: "sk-live-secret-token-12345678",
		} as unknown as DecisionReceiptInput;

		// Red control: the raw hostile input MUST fail the redaction assertion.
		for (const key of [
			"brokerHandleId",
			"brokerHandle",
			"broker_handle",
			"broker_handle_id",
		]) {
			expect(
				assertDecisionProvenanceRedacted({
					versions: { [key]: "hdl_live_123" },
				}).ok,
			).toBe(false);
		}
		const redCheck = assertDecisionProvenanceRedacted(hostileInput, canaries);
		expect(redCheck.ok).toBe(false);
		expect(redCheck.violations.length).toBeGreaterThan(0);

		// Green control: sanitized receipt strips every hostile key and value.
		const sanitized = sanitizeDecisionReceipt(hostileInput);
		expect(sanitized.schema).toBe(DECISION_RECEIPT_SCHEMA);
		expect(sanitized.operationId).toBeNull();
		expect(sanitized.parentOperationId).toBeNull();
		expect(sanitized.trigger.triggerId).toBeNull();
		expect(sanitized.versions.grantRevision).toBeNull();
		expect(sanitized.effect.destinationRef).toBeNull();
		expect(assertDecisionProvenanceRedacted(sanitized, canaries)).toEqual({
			ok: true,
			violations: [],
		});
		const serialized = JSON.stringify(sanitized);
		for (const canary of canaries) {
			expect(serialized).not.toContain(canary);
		}
	});

	test("multi-segment Mirla grant revision chains survive while hostile strings fail", () => {
		const validChain =
			"11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444/55555555-5555-4555-8555-555555555555";
		expect(sanitizeGrantRevision(validChain)).toBe(validChain);
		expect(sanitizeGrantRevision("rev1/../../etc/passwd")).toBeNull();
		expect(sanitizeGrantRevision("rev1/sk-live-secret-123456789")).toBeNull();
		expect(sanitizeGrantRevision("https://example.test/rev")).toBeNull();
		expect(sanitizeDecisionOpaqueId("exec_123")).toBe("exec_123");
		expect(sanitizeDecisionOpaqueId("whsec_secretvalue123")).toBeNull();
	});

	test("approvals are never inferred and stale approvals after revocation are rejected", () => {
		const grantV1 = "revA/revB/revC/revD";
		const grantV2 = "revA/revB/revC/revE";

		// Red control 1: inferred approval flag is rejected.
		const inferred = verifyApprovalBinding({
			required: true,
			status: "approved",
			approvalId: "appr_1",
			approverId: "owner_1",
			approverKind: "owner",
			approvedGrantRevision: grantV1,
			currentGrantRevision: grantV1,
			inferred: true,
		});
		expect(inferred.approval.inferred).toBe(false);
		expect(inferred.approval.status).toBe("pending");
		expect(inferred.outcomeOverride).toBe("pending_approval");
		expect(inferred.reasonOverride).toBe("approval_missing_binding");

		for (const status of [
			"refused",
			"pending",
			"not_required",
			"unknown",
			undefined,
		] as const) {
			const claim = verifyApprovalBinding({
				required: false,
				status,
				inferred: true,
				approvalId: "appr_1",
				approverId: "owner_1",
				approverKind: "owner",
			});
			expect(claim.outcomeOverride).toBe("pending_approval");
			expect(claim.approval.approverId).toBeNull();
			expect(claim.approval.approverKind).toBeNull();
			expect(claim.reasonOverride).toBe("approval_missing_binding");
			expect(claim.unknowns).toContain("approval_binding_missing");
		}
		// Red control 2: missing approverId or grant binding is rejected.
		const missingApprover = verifyApprovalBinding({
			required: true,
			status: "approved",
			approvalId: "appr_2",
			approverId: null,
			approverKind: "owner",
			approvedGrantRevision: grantV1,
			currentGrantRevision: grantV1,
		});
		expect(missingApprover.approval.status).toBe("pending");
		expect(missingApprover.unknowns).toContain("approver_unverified");
		expect(missingApprover.unknowns).toContain("approval_binding_missing");

		// Red control 3: grant rotation after approval produces stale_approval_after_revocation.
		const rotated = verifyApprovalBinding({
			required: true,
			status: "approved",
			approvalId: "appr_3",
			approverId: "owner_1",
			approverKind: "owner",
			approvedGrantRevision: grantV1,
			currentGrantRevision: grantV2,
		});
		expect(rotated.approval.status).toBe("stale_after_revocation");
		expect(rotated.approval.revokedAfterApproval).toBe(true);
		expect(rotated.outcomeOverride).toBe("stale_approval_after_revocation");
		expect(rotated.reasonOverride).toBe("approval_stale_grant_rotated");

		// Red control 4: policy revision rotation after approval also triggers stale_approval_after_revocation.
		const policyRotated = verifyApprovalBinding({
			required: true,
			status: "approved",
			approvalId: "appr_4",
			approverId: "owner_1",
			approverKind: "owner",
			approvedGrantRevision: grantV1,
			approvedPolicyRevision: "prev_1",
			currentGrantRevision: grantV1,
			currentPolicyRevision: "prev_2",
		});
		expect(policyRotated.approval.status).toBe("stale_after_revocation");
		expect(policyRotated.reasonOverride).toBe("approval_stale_policy_rotated");

		for (const missing of [
			"approvedPolicyRevision",
			"currentPolicyRevision",
			"currentGrantRevision",
			"approvedGrantRevision",
		]) {
			const result = verifyApprovalBinding({
				required: true,
				status: "approved",
				approvalId: "approval_5",
				approverId: "owner_1",
				approverKind: "owner",
				approvedGrantRevision: grantV1,
				currentGrantRevision: grantV1,
				approvedPolicyRevision: "rev1",
				currentPolicyRevision: "rev1",
				[missing]: null,
			});
			expect(result.unknowns).toContain("approval_binding_missing");
			expect(result.approval.status).toBe("pending");
		}
		// Green control: explicit non-inferred owner approval matching current grant & policy revisions.
		const valid = verifyApprovalBinding({
			required: true,
			status: "approved",
			approvalId: "appr_5",
			approverId: "owner_1",
			approverKind: "owner",
			approvedGrantRevision: grantV1,
			approvedPolicyRevision: "prev_1",
			currentGrantRevision: grantV1,
			currentPolicyRevision: "prev_1",
		});
		expect(valid.approval.status).toBe("approved");
		expect(valid.approval.inferred).toBe(false);
		expect(valid.outcomeOverride).toBeNull();
		expect(valid.unknowns).toEqual([]);
	});

	test("missing corroborating receipts keep proofStatus pending with explicit unknowns", async () => {
		const scope = {
			personId: "person_pending",
			workspaceId: "space_pending",
			goalId: "goal_pending",
		};
		const sink = createDecisionReceiptSink({
			enabled: true,
			sink: { kind: "memory" },
		});
		await sink.record({
			decisionId: "dec_allow_no_proof",
			operationId: "op_no_proof",
			surface: "worker_policy",
			outcome: "allow",
			reasonCode: "policy_allowed",
			scope,
			actor: { executionId: "exec_1", role: "primary" },
			versions: { grantRevision: "rev1/rev2" },
			cost: { resource: "tokens", metered: true },
			effect: { capability: "publish" },
		});

		// Without DB or broker corroboration, proof MUST stay pending and unknowns MUST be explicit.
		const report = await reconstructDecisionProvenance({
			scope,
			decisionReceipts: await sink.read({ scope }),
		});
		expect(report.records).toHaveLength(1);
		const [rec] = report.records;
		expect(rec.proofStatus).toBe("pending");
		expect(rec.cost.status).toBe("unknown");
		expect(rec.cost.spent).toBeNull();
		expect(rec.effect.status).toBe("unknown");
		expect(rec.effect.sideEffectOccurred).toBeNull();
		expect(rec.unknowns).toContain("database_unconnected");
		expect(rec.unknowns).toContain("cost_unverified");
		expect(rec.unknowns).toContain("effect_receipt_missing");
		expect(rec.unknowns).toContain("trigger_unknown");
		expect(rec.unknowns).toContain("policy_revision_unknown");
	});

	test("disk receipts enforce strict scope isolation across persons, workspaces and goals", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mirla-decision-scope-"));
		try {
			const sink = createDecisionReceiptSink({
				enabled: true,
				sink: { kind: "fs", dir, maxFiles: 7 },
			});
			const scopeA = {
				personId: "person_a",
				workspaceId: "space_a",
				goalId: "goal_a",
			};
			const scopeB = {
				personId: "person_b",
				workspaceId: "space_b",
				goalId: "goal_b",
			};
			await sink.record({
				decisionId: "dec_a",
				operationId: "op_a",
				surface: "worker_policy",
				outcome: "deny",
				reasonCode: "policy_denied",
				scope: scopeA,
				effect: { capability: "notify", adapterInvoked: false },
			});
			await sink.record({
				decisionId: "dec_b",
				operationId: "op_b",
				surface: "worker_policy",
				outcome: "allow",
				reasonCode: "policy_allowed",
				scope: scopeB,
				effect: { capability: "connector.read" },
			});

			const readA = await readDecisionReceipts({ dir, scope: scopeA });
			expect(readA.map((r) => r.decisionId)).toEqual(["dec_a"]);

			// Cross-scope lookup by another scope's operationId MUST return empty.
			const cross = await reconstructDecisionProvenance({
				scope: scopeA,
				decisionDir: dir,
				filter: { operationId: "op_b" },
			});
			expect(cross.records).toEqual([]);
			expect(cross.summary.total).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("versioned audit-lane example matches builder, covers all scenarios and passes redaction", () => {
		const examplePath = resolve(
			import.meta.dir,
			"decision-provenance.example.json",
		);
		const onDisk = JSON.parse(readFileSync(examplePath, "utf8"));
		const built = buildDecisionProvenanceAuditExample();

		expect(onDisk).toEqual(built);
		expect(onDisk.schema).toBe(DECISION_PROVENANCE_SCHEMA);
		expect(onDisk.exampleVersion).toBe(DECISION_AUDIT_EXAMPLE_VERSION);
		expect(onDisk.synthetic).toBe(true);

		const grants = new Map<string, string | null>();
		const batches = new Map<string, string | null>();
		for (const row of [...built.solo.records, ...built.team.records]) {
			const execution = must(row.actor.executionId);
			if (grants.has(execution))
				expect(row.versions.grantRevision).toBe(grants.get(execution) ?? null);
			grants.set(execution, row.versions.grantRevision);
			const batch = row.evidenceRefs.ownerDecisionBatchId;
			if (batch) {
				if (row.outcome === "refusal" && row.unknowns.length === 0)
					expect(row.proofStatus).toBe("verified");
				expect(row.evidenceRefs.billingOperationId).toBe(row.operationId);
				expect(row.cost.ledgerState).toBe("settled");
				if (batches.has(batch))
					expect(row.operationId).toBe(batches.get(batch) ?? null);
				batches.set(batch, row.operationId);
			}
			expect(row.parentOperationId).not.toBe(row.operationId);
			expect(row.cost.operationId).toBe(row.operationId);
			expect(row.effect.operationId).toBe(row.operationId);
			if (row.actor.fence && !row.evidenceRefs.workerTraceOperation) {
				expect(row.proofStatus).toBe("pending");
				expect(row.unknowns).toContain("actor_unknown");
				expect(row.unknowns).toContain("worker_trace_missing");
			}
		}
		const soloOutcomes = new Set(
			built.solo.records.map((record) => record.outcome),
		);
		expect(soloOutcomes.has("allow")).toBe(true);
		expect(soloOutcomes.has("deny")).toBe(true);
		expect(soloOutcomes.has("pending_approval")).toBe(true);
		expect(soloOutcomes.has("refusal")).toBe(true);
		expect(soloOutcomes.has("stale_approval_after_revocation")).toBe(true);

		// Team section demonstrates narrower peer allow, narrower peer deny, and missing-proof pending.
		expect(
			built.team.records.every(
				(record) => record.actor.narrowerThanRoot === true,
			),
		).toBe(true);
		expect(
			built.team.records.some(
				(record) =>
					record.outcome === "allow" &&
					record.reasonCode === "narrower_peer_capability_allowed",
			),
		).toBe(true);
		expect(
			built.team.records.some(
				(record) =>
					record.outcome === "deny" &&
					record.reasonCode === "narrower_peer_scope_denied",
			),
		).toBe(true);
		expect(
			built.team.records.some(
				(record) =>
					record.proofStatus === "pending" &&
					record.unknowns.includes("effect_receipt_missing"),
			),
		).toBe(true);

		expect(assertDecisionProvenanceRedacted(onDisk)).toEqual({
			ok: true,
			violations: [],
		});
	});

	test("incomplete host broker receipt with sanitized unsupported outcome stays unknown under deny and quiet delivery", async () => {
		const scope = {
			personId: "person_inc_1",
			workspaceId: "workspace_inc_1",
			goalId: "goal_inc_1",
		};
		const raw: DecisionReceiptInput = JSON.parse(
			JSON.stringify({
				scope,
				operationId: "op_inc_broker_1",
				surface: "capability_broker",
				outcome: "deny",
				reasonCode: "policy_denied",
				effect: {
					adapterInvoked: false,
					brokerReceiptId: "br_1",
					brokerOutcome: "unsupported",
					deliveryOutcome: "quiet",
				},
			}),
		);
		const claim = sanitizeDecisionReceipt(raw);
		expect(claim.effect.brokerReceiptId).toBe("br_1");
		expect(claim.effect.brokerOutcome).toBeNull();
		const rec = (
			await reconstructDecisionProvenance({
				scope,
				decisionReceipts: [claim],
			})
		).records[0];
		expect(rec.effect.status).toBe("unknown");
		expect(rec.effect.sideEffectOccurred).toBeNull();
		expect(rec.unknowns).toContain("effect_receipt_missing");
		expect(rec.proofStatus).toBe("pending");
	});
});

// ---------------------------------------------------------------------------
// 2. Real Local Runtime — Synthetic SOLO (Disposable PostgreSQL)
// ---------------------------------------------------------------------------

describe.skipIf(!socket)(
	"PA-12/16 real local runtime: synthetic SOLO decision provenance",
	() => {
		const database = `prov_solo_${crypto.randomUUID().replaceAll("-", "")}`;
		const sqlOptions = {
			path: socket ?? "",
			username: "synthetic",
			port,
			database,
		};
		let admin: SQL;
		let db: SQL;
		let pool: InstanceType<typeof Pool>;

		beforeAll(async () => {
			admin = new SQL({ ...sqlOptions, database: "postgres" });
			await admin`create database ${admin(database)}`.simple();
			db = new SQL(sqlOptions);
			const scope = {
				personId: "person_1",
				workspaceId: "workspace_1",
				goalId: "goal_1",
			};
			const denial = sanitizeDecisionReceipt({
				scope,
				operationId: "op_1",
				surface: "worker_policy",
				actor: { executionId: "exec_1" },
				outcome: "deny",
				reasonCode: "policy_denied",
				versions: { policyRevision: "pol1", grantRevision: "grant1" },
				cost: { metered: false },
				effect: { adapterInvoked: false },
			});
			const partial = (
				await reconstructDecisionProvenance({
					scope,
					db,
					decisionReceipts: [denial],
				})
			).records[0];
			expect(partial.proofStatus).toBe("pending");
			expect(partial.evidenceRefs.usageTracePresent).toBeNull();
			expect(partial.effect.commitmentEffectObserved).toBeNull();
			for (const path of [
				"identity/migrations/001_identity.sql",
				"billing/migrations/002_billing.sql",
				"commitments/goals/migrations/005_goals.sql",
				"observability/migrations/006_observability.sql",
				"commitments/events/migrations/007_events.sql",
				"commitments/goals/migrations/008_event_order.sql",
				"delivery/migrations/015_delivery.sql",
				"delivery/migrations/025_attention.sql",
			]) {
				await db.file(`${import.meta.dir}/../${path}`);
			}
			for (const path of [
				"migrations/012_worker.sql",
				"migrations/022_discovery.sql",
				"migrations/023_owner_decision.sql",
				"migrations/024_owner_resolution.sql",
			]) {
				await db.file(`${import.meta.dir}/../../apps/worker/${path}`);
			}
			pool = new Pool({
				host: must(socket, "MIRLA_TEST_SOCKET"),
				port,
				user: "synthetic",
				database,
			});

			const billing = new Billing(db);
			await db`insert into identity_workspace(workspace_id,work,initiative,notify) values('space_solo',true,true,true)`;
			await db`insert into identity_workspace(workspace_id,work,initiative,notify) values('space_other',true,true,true)`;
			await billing.setLimit("workspace", "space_solo", "tokens", 5000);
			await billing.setLimit("workspace", "space_other", "tokens", 5000);

			await db`insert into "user"(id,name,email,"emailVerified") values('owner_solo','Owner Solo','solo@example.test',true)`;
			await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('sess_solo','2099-01-01','sess_solo_tok',now(),'owner_solo')`;
			await db`insert into identity_person(person_id,work,initiative,notify) values('owner_solo',true,true,true)`;
			await db`insert into identity_member(person_id,workspace_id,role) values('owner_solo','space_solo','owner')`;
			await billing.setLimit("person", "owner_solo", "tokens", 5000);

			await db`insert into "user"(id,name,email,"emailVerified") values('owner_other','Owner Other','other@example.test',true)`;
			await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('sess_other','2099-01-01','sess_other_tok',now(),'owner_other')`;
			await db`insert into identity_person(person_id,work,initiative,notify) values('owner_other',true,true,true)`;
			await db`insert into identity_member(person_id,workspace_id,role) values('owner_other','space_other','owner')`;
			await billing.setLimit("person", "owner_other", "tokens", 5000);
		});

		afterAll(async () => {
			await pool.end();
			await db.close();
			await admin`drop database ${admin(database)}`.simple();
			await admin.close();
		});

		async function createSoloGoal(opts: {
			personId: string;
			workspaceId: string;
			sessionId: string;
			goalId: string;
			sourceId?: string;
			outcomeText?: string;
			capabilities?: string[];
		}) {
			const sourceId = opts.sourceId ?? "src_calendar";
			await db`insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,notify,expires_at)
				values(${opts.personId},${opts.workspaceId},${opts.goalId},true,true,true,'2099-01-01')`;
			await db`insert into identity_source(person_id,workspace_id,goal_id,source_id,active)
				values(${opts.personId},${opts.workspaceId},${opts.goalId},${sourceId},true)`;
			const [direct] = await db<Execution[]>`
				insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
				select person_id,workspace_id,goal_id,null,revision,${opts.sessionId}
				from identity_authority
				where person_id=${opts.personId} and workspace_id=${opts.workspaceId} and goal_id=${opts.goalId}
				returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"
			`;
			const [source] = await db<Execution[]>`
				insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
				select a.person_id,a.workspace_id,a.goal_id,s.source_id,concat_ws('/',a.revision,s.revision),${opts.sessionId}
				from identity_authority a
				join identity_source s using(person_id,workspace_id,goal_id)
				where a.person_id=${opts.personId} and a.workspace_id=${opts.workspaceId} and a.goal_id=${opts.goalId} and s.source_id=${sourceId}
				returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"
			`;
			const goals = new Goals(db);
			const taskId = await goals.create(
				direct,
				{
					outcome: opts.outcomeText ?? "Solo synthetic provenance goal",
					success: "Verified provenance",
					stop: "Single test",
					audience: "owner",
					inputs: {},
					capabilities: opts.capabilities ?? [
						"compute",
						"publish",
						"notify",
						"external.send",
						"booking.revise",
					],
				},
				new Date("2032-03-06T00:00:00Z"),
				"tokens",
				500,
			);
			return { direct, source, goals, taskId };
		}

		test("solo allow, deny, pending approval, refusal, stale approval after revocation, redaction, scope isolation & fresh-process reopen", async () => {
			const decisionDir = mkdtempSync(join(tmpdir(), "mirla-solo-dec-"));
			const traceDir = mkdtempSync(join(tmpdir(), "mirla-solo-trace-"));
			const secretCanaries = [
				"SOLO_SECRET_PROMPT_CANARY",
				"SOLO_SECRET_TOOL_INPUT_CANARY",
				"SOLO_SECRET_CREDENTIAL_sk-live-99999999",
				"SOLO_SECRET_OWNER_QUESTION_PROSE",
				"SOLO_SECRET_EVIDENCE_BODY",
				"SOLO_SECRET_CHAIN_OF_THOUGHT",
			];

			try {
				const scopeSolo = {
					personId: "owner_solo",
					workspaceId: "space_solo",
					goalId: `goal_solo_${crypto.randomUUID().slice(0, 8)}`,
				};
				const scopeOther = {
					personId: "owner_other",
					workspaceId: "space_other",
					goalId: `goal_other_${crypto.randomUUID().slice(0, 8)}`,
				};

				const solo = await createSoloGoal({
					...scopeSolo,
					sessionId: "sess_solo",
					outcomeText: secretCanaries[0],
				});
				const other = await createSoloGoal({
					...scopeOther,
					sessionId: "sess_other",
					outcomeText: "Other isolated scope goal",
				});

				const decisionSink = createDecisionReceiptSink({
					enabled: true,
					service: "mirla-solo-test",
					sink: { kind: "fs", dir: decisionDir, maxFiles: 7 },
				});
				const traceSink = createLocalTraceSink({
					enabled: true,
					service: "mirla-solo-worker",
					sink: { kind: "fs", dir: traceDir, maxFiles: 7 },
				});

				const auth = createAuth(
					pool as unknown as Parameters<typeof createAuth>[0],
					"http://localhost:3000",
					"synthetic-auth-secret-key-for-local-tests-0123456789",
				);
				const identity = createIdentity(
					pool as unknown as Parameters<typeof createIdentity>[0],
					auth,
					{
						async link() {
							return null;
						},
						async message() {
							return { channel: "chat", subject: "owner_solo", verified: true };
						},
					},
				);
				const brokerHook = createBrokerDecisionHook(decisionSink);
				const recordedIds = new Set<string>();
				const broker = createBroker(identity, async (receipt) => {
					recordedIds.add(receipt.id);
				});

				// 1) ALLOW: Real worker + real capability broker + real billing + usage_traces + worker_receipt + evlog trace
				const usage = new Usage(db);
				let brokerAdapterCalls = 0;
				const brokerController = new AbortController();
				const issuedHandle = await broker.issue(solo.source, {
					sourceId: "src_calendar",
					operation: "connector.read",
					destination: "calendar",
					expiresAt: Date.now() + 600_000,
					signal: brokerController.signal,
					async run() {
						brokerAdapterCalls++;
						// Raw secret stays server-side inside adapter, never logged
						return {
							ok: true,
							secretHeader: secretCanaries[2],
						};
					},
				});
				const handle = must(issuedHandle, "broker handle");
				const brokerOpId = `op_broker_allow_${crypto.randomUUID().slice(0, 8)}`;
				let publishOpId = "";
				let deniedOpId = "";

				const workerHook = createWorkerDecisionHook(decisionSink, {
					execution: solo.direct,

					taskId: solo.taskId,
					role: "primary",
					narrowerThanRoot: false,
					policyId: "policy_solo_runtime",
					policyRevision: "prev_solo_1",
					trigger: {
						mode: "request",
						turnTrigger: "request",
						claimReason: "request",
						triggerId: "trig_solo_allow",
					},
					resource: "tokens",
				});

				let modelStep = 0;
				const worker = createWorker(
					{
						db,
						key: () => key,
						clock: () => new Date("2032-03-05T12:00:00Z"),
						leaseMs: 60_000,
						observability: traceSink,
						start(turn) {
							return {
								profile: "local-synthetic-solo",
								identity: {
									async recheck(exec) {
										return await identity.recheck(exec);
									},
								},
								model: {
									profile: "local-synthetic-solo",
									levels: new Map([["default", 20]]),
									async *stream(_ctx: Context, dispatch) {
										await dispatch.guard();
										modelStep++;
										yield secretCanaries[5];
										if (modelStep === 1) {
											// First request a forbidden tool -> policy DENY
											return {
												actual: 2,
												decision: {
													kind: "call",
													name: "external.send",
													input: JSON.stringify({
														raw: secretCanaries[1],
													}),
												},
											};
										}
										if (modelStep === 2) {
											// Second request an allowed tool -> policy ALLOW -> broker + worker_receipt
											return {
												actual: 3,
												decision: {
													kind: "call",
													name: "publish",
													input: JSON.stringify({
														raw: secretCanaries[1],
													}),
												},
											};
										}
										// Third request an approval-gated tool -> policy APPROVAL (stops turn!)
										return {
											actual: 2,
											decision: {
												kind: "call",
												name: "booking.revise",
												input: JSON.stringify({
													raw: secretCanaries[1],
												}),
											},
										};
									},
								},
								async policy(proposal) {
									if (
										proposal.kind === "call" &&
										proposal.name === "external.send"
									) {
										deniedOpId = `op_deny_${crypto.randomUUID().slice(0, 8)}`;
										await workerHook.recordPolicyDecision({
											operationId: deniedOpId,
											capability: "external.send",
											destinationRef: "dest_blocked_external",
											verdict: "deny",
											reasonCode: "policy_denied",
											adapterInvoked: false,
										});
										return "deny";
									}
									if (
										proposal.kind === "call" &&
										proposal.name === "booking.revise"
									) {
										await workerHook.recordPolicyDecision({
											operationId: `op_pending_${crypto.randomUUID().slice(0, 8)}`,
											capability: "booking.revise",
											destinationRef: "dest_booking_approval",
											verdict: "approval",
											reasonCode: "approval_required",
											approval: {
												required: true,
												status: "pending",
												approvalId: "appr_booking_1",
											},
											adapterInvoked: false,
										});
										return "approval";
									}
									return "allow";
								},
								lookup: async () => null,
								delivery: {
									maximum: 5,
									async run(_text, dispatch) {
										await dispatch.guard();
										return { actual: 1, evidence: "synthetic-delivery" };
									},
								},
								tools: new Map<string, () => EveTool>([
									[
										"external.send",
										() => ({
											maximum: 5,
											async run() {
												throw new Error("Denied tool must never run");
											},
										}),
									],
									[
										"booking.revise",
										() => ({
											maximum: 5,
											async run() {
												throw new Error("Pending-approval tool must never run");
											},
										}),
									],
									[
										"publish",
										() => ({
											maximum: 10,
											async run(_input, dispatch) {
												await dispatch.guard();
												publishOpId = dispatch.id;
												// Exercise real capability broker inside authorized tool
												const recordAllow = brokerHook.bind({
													operationId: brokerOpId,
													// The parent dispatch accounts for this local call.
													metered: false,
													parentOperationId: dispatch.id,
													execution: solo.source,
													taskId: solo.taskId,
													policyId: "policy_solo_runtime",
													policyRevision: "prev_solo_1",

													capability: "connector.read",
													destinationRef: "dest_calendar_ro",
													trigger: {
														mode: "request",
														turnTrigger: "request",
														claimReason: "request",
													},
												});
												const req: BrokerRequest = {
													handle,
													operation: "connector.read",
													destination: "calendar",
												};
												const brokerReceipt = await broker.use(
													solo.source,
													req,
												);
												expect(recordedIds.has(brokerReceipt.id)).toBe(true);
												await recordAllow(brokerReceipt);
												expect(brokerReceipt.outcome).toBe("completed");

												await workerHook.recordPolicyDecision({
													operationId: dispatch.id,
													capability: "publish",
													destinationRef: "dest_local_itinerary",
													verdict: "allow",
													reasonCode: "policy_allowed",
													reportedMaximum: 10,
													reportedSpent: 4,
													adapterInvoked: true,
												});
												await solo.goals.publish(
													solo.direct,
													turn.claim.lease,
													"itinerary",
													null,
													secretCanaries[4],
												);
												await db`insert into worker_receipt(operation_id,evidence) values(${dispatch.id},${secretCanaries[4]})`;
												return {
													actual: 4,
													evidence: secretCanaries[4],
													artifact: secretCanaries[4],
												};
											},
										}),
									],
								]),
							};
						},
					},
					solo.direct,
					solo.source,
				);

				const turnOutcome = await worker.dispatch(
					new AbortController().signal,
					"request",
				);
				// Worker ran deny -> allow (publish + broker) -> stopped cleanly for approval!
				expect(turnOutcome.status).toBe("approval");
				expect(brokerAdapterCalls).toBe(1);
				expect(publishOpId).not.toBe("");

				// Record real PA-12 usage_traces entry for publishOpId
				const soloPrincipal = {
					personId: scopeSolo.personId,
					workspaceId: scopeSolo.workspaceId,
					goalId: scopeSolo.goalId,
					grantRevision: solo.direct.grantRevision,
				};
				await usage.attach(soloPrincipal, publishOpId, {
					workerId: "worker_solo",
					slice: "solo_test",
					triggerId: "trig_solo_allow",
					permissionId: "perm_solo_allow",
					modelVersion: "synthetic/local-v1",
					toolVersion: "publish/v1",
					skillVersion: "none",
					artifactVersion: "itinerary_v1",
					delivery: "none",
					source: "tool",
					evidenceId: publishOpId,
					deadlineMs: 60_000,
				});

				// 4) REFUSAL: Real worker_discovery + worker_owner_decision + worker_owner_resolution (choice: null dismissal)
				const billing = new Billing(db);
				const refusalOpId = `op_owner_refusal_${crypto.randomUUID().slice(0, 8)}`;
				await billing.reserve(soloPrincipal, {
					resource: "tokens",
					operationId: refusalOpId,
					maximum: 5,
				});
				await billing.start(soloPrincipal, refusalOpId);
				await billing.settle(soloPrincipal, refusalOpId, {
					resource: "tokens",
					actual: 1,
				});

				const batchId = crypto.randomUUID();
				const [sub] = await db<{ id: string }[]>`
					insert into personal_commitment(
						person_id,workspace_id,goal_id,source,grant_revision,booking,
						original_booking,task,revision,reason,kind,resource,cursor,expires_at
					)
					values(
						${scopeSolo.personId},${scopeSolo.workspaceId},${scopeSolo.goalId},
						'src_calendar',${solo.source.grantRevision},'disc_booking_1',
						'{}'::jsonb,null,null,'discovery','discovery','calendar',0,'2099-01-01'
					)
					returning id::text as id
				`;
				await db`insert into personal_batch(id,subscription,due_at,claimed) values(${batchId},${sub.id},now(),true)`;
				await db`insert into worker_discovery(batch,revision,version,operation,state)
					values(${batchId},'rev_disc_1',1,${refusalOpId},'pending')`;
				await db`insert into worker_owner_decision(batch,owner_id,revision,question,choices)
					values(${batchId},${scopeSolo.personId},'rev_disc_1',${secretCanaries[3]},'["approve","reject"]'::jsonb)`;
				const publication = must(
					(
						await decisionSink.read({
							scope: scopeSolo,
							operationId: publishOpId,
						})
					)[0],
				);
				const approvalClaim = sanitizeDecisionReceipt({
					...publication,
					approval: {
						required: true,
						status: "approved",
						approvalId: batchId,
						approverId: scopeSolo.personId,
						approverKind: "owner",
						approvedGrantRevision: solo.direct.grantRevision,
						approvedPolicyRevision: publication.versions.policyRevision,
					},
				});
				for (const outcome of [
					"refusal",
					"stale_approval_after_revocation",
				] as const) {
					for (const approval of [
						undefined,
						{ required: false },
						{ required: true, status: "pending" as const },
						...(["pending", "not_required", undefined] as const).map(
							(status) => ({
								required: false,
								status,
								approvalId: batchId,
								approverId: scopeSolo.personId,
								approverKind: "owner" as const,
							}),
						),
					]) {
						const claim = sanitizeDecisionReceipt({
							...publication,
							operationId: "unsupported_claim",
							outcome,
							approval,
							cost: { metered: false },
							effect: { adapterInvoked: false },
						});
						expect(claim.outcome).toBe("pending_approval");
						expect(claim.approval.required).toBe(true);
						const report = await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							decisionReceipts: [claim],
							filter: { operationId: must(claim.operationId) },
						});
						expect(report.records[0].proofStatus).toBe("pending");
					}
				}
				const inspectClaim = async (approvalId: string = batchId) =>
					(
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							decisionReceipts: [
								{
									...approvalClaim,
									approval: { ...approvalClaim.approval, approvalId },
								},
							],
							filter: { decisionId: publication.decisionId },
						})
					).records[0];
				expect((await inspectClaim()).proofStatus).toBe("conflict");
				const inspectRefusal = async (
					approvalId: string | null = batchId,
					operationId = refusalOpId,
				) =>
					(
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							decisionReceipts: [
								sanitizeDecisionReceipt({
									...approvalClaim,
									operationId,
									outcome: "refusal",
									approval: {
										...approvalClaim.approval,
										approvalId,
										status: "refused",
									},
									cost: { metered: false },
									effect: { adapterInvoked: false },
								}),
							],
							filter: { decisionId: approvalClaim.decisionId },
						})
					).records[0];
				for (const id of [batchId, null, "missing_approval"]) {
					expect((await inspectRefusal(id)).proofStatus).toBe("conflict");
				}
				await db`alter table worker_owner_resolution rename to hidden_resolution`;
				const unresolved = await inspectClaim();
				expect(unresolved.proofStatus).toBe("pending");
				expect(unresolved.unknowns).toContain("approval_binding_missing");
				await db`alter table hidden_resolution rename to worker_owner_resolution`;
				await db`insert into worker_owner_resolution(batch,revision,choice)
					values(${batchId},'rev_disc_1',null)`;

				expect((await inspectClaim()).proofStatus).toBe("conflict");
				const deferred = sanitizeDecisionReceipt({
					...approvalClaim,
					operationId: "deferred_claim",
					cost: { metered: false },
					effect: { adapterInvoked: false },
					versions: { ...approvalClaim.versions, policyRevision: null },
				});
				expect(deferred.approval.reportedApproved).toBe(true);
				const disputedClaim = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					decisionReceipts: [deferred],
					filter: { decisionId: deferred.decisionId },
				});
				expect(disputedClaim.records[0].proofStatus).toBe("conflict");
				for (const unsupported of [
					await inspectClaim("missing_approval"),
					await inspectRefusal(null),
				]) {
					expect(unsupported.proofStatus).toBe("pending");
					expect(unsupported.unknowns).toContain("approval_binding_missing");
					expect(unsupported.evidenceRefs.ownerDecisionBatchId).toBeNull();
				}
				expect(
					(await inspectRefusal(batchId, "different_operation")).proofStatus,
				).toBe("conflict");
				expect((await inspectRefusal()).proofStatus).toBe("verified");
				expect((await inspectRefusal("wrong_batch")).proofStatus).toBe(
					"conflict",
				);
				for (const effect of [
					{ adapterInvoked: true },
					{ brokerOutcome: "completed" as const },
					{ deliveryOutcome: "accepted" },
				]) {
					const result = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						decisionReceipts: [
							sanitizeDecisionReceipt({
								...publication,
								operationId: refusalOpId,
								outcome: "unknown",
								effect,
							}),
						],
						filter: { decisionId: publication.decisionId },
					});
					expect(result.records[0].proofStatus).toBe("conflict");
				}
				const staleClaim = sanitizeDecisionReceipt({
					...approvalClaim,
					operationId: refusalOpId,
					approval: {
						...approvalClaim.approval,
						status: "stale_after_revocation",
						approvalId: "other_batch",
					},
				});
				expect(
					(
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							decisionReceipts: [staleClaim],
							filter: { decisionId: staleClaim.decisionId },
						})
					).records[0].proofStatus,
				).toBe("conflict");
				await db`update worker_owner_resolution set choice='approve' where batch=${batchId}`;
				for (const id of [batchId, null, "missing_approval"]) {
					expect((await inspectRefusal(id)).proofStatus).toBe("conflict");
				}
				await db`update worker_owner_resolution set choice=null where batch=${batchId}`;
				const proposal = must(
					await workerHook.recordPolicyDecision({
						operationId: refusalOpId,
						capability: "owner.decision",
						verdict: "approval",
						approval: {
							required: true,
							approvalId: batchId,
							status: "pending",
						},
						adapterInvoked: false,
					}),
				);
				const resolution = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					decisionReceipts: [proposal],
					filter: { operationId: refusalOpId },
				});
				expect(resolution.records.map((r) => r.outcome).sort()).toEqual([
					"pending_approval",
					"refusal",
				]);
				const ownerTrace = must((await readLocalTraces({ dir: traceDir }))[0]);
				const wrongGrantTrace = {
					...ownerTrace,
					lineage: {
						...ownerTrace.lineage,
						operationIds: [refusalOpId],
						grantRevision: "wrong_grant",
					},
				};
				const disputedOwner = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					workerTraces: [wrongGrantTrace],
					filter: { operationId: refusalOpId },
				});
				expect(disputedOwner.records[0].proofStatus).toBe("conflict");
				await db`update worker_owner_resolution set revision='old_rev' where batch=${batchId}`;
				const staleResolution = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					filter: { operationId: refusalOpId },
				});
				expect(staleResolution.records[0].proofStatus).toBe("conflict");
				expect(staleResolution.records[0].actor.narrowerThanRoot).toBeNull();
				expect(staleResolution.records[0].approval.status).not.toBe("refused");
				await db`update worker_owner_resolution set revision='rev_disc_1' where batch=${batchId}`;
				await db`update worker_discovery set agent_id='peer_observed',agent_revision='peer_v1' where batch=${batchId}`;
				try {
					const disputed = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						decisionReceipts: [
							{
								...proposal,
								actor: {
									...proposal.actor,
									agentId: "root_claim",
									agentRevision: "root_v1",
								},
							},
						],
						filter: {
							decisionId: proposal.decisionId,
							agentId: "peer_observed",
						},
					});
					expect(disputed.records[0].proofStatus).toBe("conflict");
					expect(disputed.records[0].actor.agentRevision).toBe("peer_v1");
					const revisionMismatch = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						workerTraces: [
							{
								...ownerTrace,
								lineage: {
									...ownerTrace.lineage,
									operationIds: [refusalOpId],
									agentId: "peer_observed",
									agentRevision: "wrong_revision",
									grantRevision: solo.source.grantRevision,
								},
							},
						],
						filter: { operationId: refusalOpId },
					});
					expect(revisionMismatch.records[0].proofStatus).toBe("conflict");
				} finally {
					await db`update worker_discovery set agent_id=null,agent_revision=null where batch=${batchId}`;
				}
				const sparseTrace = {
					...ownerTrace,
					lineage: {
						...ownerTrace.lineage,
						operationIds: [refusalOpId],
						executionId: "unknown",
						grantRevision: "unknown",
						agentId: "other_actor",
						taskId: solo.taskId,
						parentTaskId: null,
					},
				};
				const withoutDb = await reconstructDecisionProvenance({
					scope: scopeSolo,
					decisionReceipts: [
						{
							...proposal,
							actor: { ...proposal.actor, agentId: "expected_actor" },
						},
					],
					workerTraces: [sparseTrace],
				});
				expect(withoutDb.records[0].proofStatus).toBe("conflict");
				const soloRoot = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					workerTraces: [
						{
							...sparseTrace,
							lineage: { ...sparseTrace.lineage, parentTaskId: "wrong_parent" },
						},
					],
					filter: { operationId: refusalOpId },
				});
				expect(soloRoot.records[0].proofStatus).toBe("conflict");
				// A sparse trace cannot add a parent to a root named by another witness.
				await db.begin(async (tx) => {
					await tx`create temporary table agent_task(task uuid,agent_id text,root_id text) on commit drop`;
					await tx`insert into agent_task values (${solo.taskId},'primary_agent','primary_agent')`;
					const lineage = {
						...ownerTrace.lineage,
						operationIds: [refusalOpId],
						executionId: "unknown",
						grantRevision: "unknown",
						agentId: "primary_agent",
						taskId: solo.taskId,
						parentTaskId: null,
					};
					const disputedActor = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db: tx as SQL,
						workerTraces: [
							{ ...ownerTrace, lineage: { ...lineage, agentId: "unknown" } },
							{
								...sparseTrace,
								lineage: { ...sparseTrace.lineage, taskId: "unknown" },
							},
						],
						filter: { operationId: refusalOpId },
					});
					expect(disputedActor.records[0].proofStatus).toBe("conflict");
					for (const parentTaskId of [null, "wrong_parent"]) {
						const report = await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							workerTraces: [
								{
									...ownerTrace,
									lineage: { ...lineage, taskId: "unknown", parentTaskId },
								},
								{ ...ownerTrace, lineage },
							],
							filter: { operationId: refusalOpId },
						});
						expect(report.records[0].actor.taskId).toBe(solo.taskId);
						expect(report.records[0].proofStatus).toBe(
							parentTaskId ? "conflict" : "pending",
						);
					}
				});
				// Also record an explicit refusal receipt for booking.revise
				await workerHook.recordRefusal({
					operationId: `op_refusal_${crypto.randomUUID().slice(0, 8)}`,
					capability: "booking.revise",
					approvalId: "appr_booking_1",
					approverId: scopeSolo.personId,
					approverKind: "owner",
					reasonCode: "approval_refused",
					destinationRef: "dest_booking_approval",
				});

				// 5) STALE APPROVAL AFTER REVOCATION:
				// Owner approves under R1 (solo.source.grantRevision), then identity_source is revoked in Postgres!
				const approvedGrantRev = solo.source.grantRevision;
				const historical = sanitizeDecisionReceipt({
					operationId: "op_prior_allow",
					scope: scopeSolo,
					surface: "worker_policy",
					outcome: "allow",
					reasonCode: "approval_granted",
					actor: {
						sourceId: solo.source.sourceId,
						executionId: solo.source.executionId,
					},
					versions: { grantRevision: approvedGrantRev, policyRevision: "pol1" },
					approval: {
						required: true,
						status: "approved",
						approvalId: "approval_prior",
						approverId: scopeSolo.personId,
						approverKind: "owner",
						approvedPolicyRevision: "pol1",
						approvedGrantRevision: approvedGrantRev,
					},
					cost: { metered: false },
					effect: { capability: "connector.read" },
				});
				// An omitted operation grant cannot conceal a rotation recorded elsewhere.
				const cached = {
					...historical,
					versions: { ...historical.versions, grantRevision: null },
					approval: {
						...historical.approval,
						approvedGrantRevision: "old_grant",
						currentGrantRevision: "old_grant",
					},
				};
				const priorWitness = {
					...ownerTrace,
					lineage: {
						...ownerTrace.lineage,
						operationIds: ["op_prior_allow"],
						executionId: solo.source.executionId,
						grantRevision: "unknown",
						sourceId: solo.source.sourceId,
					},
				};
				const priorGrant = {
					...priorWitness,
					lineage: {
						...priorWitness.lineage,
						executionId: "unknown",
						grantRevision: approvedGrantRev,
						taskId: "unknown",
						sourceId: null,
					},
				};
				for (const workerTraces of [
					[],
					[priorWitness, priorGrant],
					[priorGrant, priorWitness],
				]) {
					const report = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db: workerTraces.length ? undefined : db,
						decisionReceipts: [cached],
						workerTraces,
						filter: { operationId: "op_prior_allow" },
					});
					expect(report.records[0].outcome).toBe(
						"stale_approval_after_revocation",
					);
					expect(report.records[0].approval.status).toBe(
						"stale_after_revocation",
					);
					expect(report.records[0].approval.currentGrantRevision).toBe(
						approvedGrantRev,
					);
				}
				// A pending receipt can retain a reported approval for disproof only.
				for (const outcome of ["allow", "deny"] as const) {
					for (const status of ["approved", "pending"] as const) {
						for (const approvedGrantRevision of [
							"old_grant",
							approvedGrantRev,
						]) {
							const claimDir = join(
								decisionDir,
								outcome +
									"-" +
									status +
									"-" +
									(approvedGrantRevision === "old_grant" ? "old" : "same"),
							);
							const claimSink = createDecisionReceiptSink({
								enabled: true,
								sink: { kind: "fs", dir: claimDir },
							});
							const saved = must(
								await claimSink.record({
									...cached,
									outcome,
									approval: {
										...cached.approval,
										status,
										approvedGrantRevision,
										currentGrantRevision: null,
									},
								}),
							);
							expect(saved.approval.status).toBe("pending");
							expect(sanitizeDecisionReceipt(saved)).toEqual(saved);
							const report = await reconstructDecisionProvenance({
								scope: scopeSolo,
								db,
								decisionDir: claimDir,
								filter: { decisionId: saved.decisionId },
							});
							const stale =
								status === "approved" && approvedGrantRevision === "old_grant";
							expect(report.records[0].approval.status).toBe(
								stale ? "stale_after_revocation" : "pending",
							);
							expect(report.records[0].outcome).toBe(
								stale
									? "stale_approval_after_revocation"
									: outcome === "deny"
										? "deny"
										: "pending_approval",
							);
						}
					}
				}
				const inspectHistorical = async () =>
					(
						await reconstructDecisionProvenance({
							db,
							scope: scopeSolo,
							decisionReceipts: [historical],
							filter: { operationId: "op_prior_allow" },
						})
					).records[0];
				const prior = await inspectHistorical();
				for (const sourceId of [null, "unrelated_source"]) {
					const result = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						decisionReceipts: [
							{ ...historical, actor: { ...historical.actor, sourceId } },
						],
					});
					const row = must(
						result.records.find(
							(row) => row.decisionId === historical.decisionId,
						),
					);
					expect(row.actor.sourceId).toBe(solo.source.sourceId);
					expect(row.proofStatus).toBe(sourceId ? "conflict" : "pending");
				}
				expect(prior.outcome).toBe("allow");
				expect(prior.proofStatus).toBe("pending");
				await db`update identity_source set active=false
					where person_id=${scopeSolo.personId} and workspace_id=${scopeSolo.workspaceId}
					and goal_id=${scopeSolo.goalId} and source_id='src_calendar'`;

				expect(await inspectHistorical()).toEqual(prior);
				const staleOpId = `op_stale_after_revoke_${crypto.randomUUID().slice(0, 8)}`;
				const adapterCallsBeforeRevoke = brokerAdapterCalls;
				const recordStale = brokerHook.bind({
					operationId: staleOpId,
					execution: solo.source,
					taskId: solo.taskId,
					policyId: "policy_solo_runtime",
					policyRevision: "prev_solo_1",

					capability: "connector.read",
					destinationRef: "dest_calendar_ro",
					trigger: {
						mode: "wake",
						turnTrigger: "change",
						claimReason: "retry",
					},
					approval: {
						required: true,
						status: "approved",
						approvalId: "appr_before_revoke",
						approverId: scopeSolo.personId,
						approverKind: "owner",
						approvedGrantRevision: approvedGrantRev,
						approvedPolicyRevision: "prev_solo_1",
						currentGrantRevision: approvedGrantRev,
						revokedAfterApproval: false,
					},
				});
				const revokedResult = await broker.use(solo.source, {
					handle,
					operation: "connector.read",
					destination: "calendar",
				});
				await recordStale(revokedResult, {
					adapterInvoked: brokerAdapterCalls !== adapterCallsBeforeRevoke,
				});
				expect(JSON.stringify(await decisionSink.read())).not.toContain(handle);
				expect(revokedResult.outcome).toBe("revoked");
				expect(brokerAdapterCalls).toBe(adapterCallsBeforeRevoke);

				// Write an isolated record for OTHER scope into the SAME DB & SAME receipt dir
				const otherOpId = `op_other_isolated_${crypto.randomUUID().slice(0, 8)}`;
				const otherPrincipal = {
					personId: scopeOther.personId,
					workspaceId: scopeOther.workspaceId,
					goalId: scopeOther.goalId,
					grantRevision: other.direct.grantRevision,
				};
				await billing.reserve(otherPrincipal, {
					resource: "tokens",
					operationId: otherOpId,
					maximum: 9,
				});
				await billing.start(otherPrincipal, otherOpId);
				await billing.settle(otherPrincipal, otherOpId, {
					resource: "tokens",
					actual: 5,
				});
				await decisionSink.record({
					decisionId: "dec_other_scope_secret",
					operationId: otherOpId,
					surface: "worker_policy",
					outcome: "allow",
					reasonCode: "policy_allowed",
					scope: scopeOther,
					actor: { executionId: other.direct.executionId, role: "primary" },
					versions: { grantRevision: other.direct.grantRevision },
					effect: { capability: "publish" },
				});

				// Record a missing-proof allow receipt (unreconciled op not in DB -> MUST stay pending!)
				const missingProofOpId = `op_missing_proof_${crypto.randomUUID().slice(0, 8)}`;
				await decisionSink.record({
					decisionId: "dec_solo_missing_proof",
					operationId: missingProofOpId,
					surface: "worker_policy",
					outcome: "allow",
					reasonCode: "policy_allowed",
					scope: scopeSolo,
					actor: { executionId: solo.direct.executionId, role: "primary" },
					versions: {
						policyRevision: "prev_solo_1",
						grantRevision: solo.direct.grantRevision,
					},
					cost: { resource: "tokens", metered: true },
					effect: { capability: "publish" },
				});

				// 6) REOPEN IN FRESH PROCESS (zero shared memory!)
				const childCode = `
import { SQL } from "bun";
import {
	assertDecisionProvenanceRedacted,
	reconstructDecisionProvenance,
} from ${JSON.stringify(resolve(import.meta.dir, "decision-provenance.ts"))};

const db = new SQL({
	path: process.env.MIRLA_TEST_SOCKET,
	username: "synthetic",
	port: ${port},
	database: ${JSON.stringify(database)},
});
try {
	const soloReport = await reconstructDecisionProvenance({
		scope: ${JSON.stringify(scopeSolo)},
		db,
		decisionDir: ${JSON.stringify(decisionDir)},
		traceDir: ${JSON.stringify(traceDir)},
	});
	const crossCheck = await reconstructDecisionProvenance({
		scope: ${JSON.stringify(scopeSolo)},
		db,
		decisionDir: ${JSON.stringify(decisionDir)},
		traceDir: ${JSON.stringify(traceDir)},
		filter: { operationId: ${JSON.stringify(otherOpId)} },
	});
	const otherReport = await reconstructDecisionProvenance({
		scope: ${JSON.stringify(scopeOther)},
		db,
		decisionDir: ${JSON.stringify(decisionDir)},
		traceDir: ${JSON.stringify(traceDir)},
	});
	const redaction = assertDecisionProvenanceRedacted(
		{ soloReport, otherReport },
		${JSON.stringify(secretCanaries)},
	);
	console.log(JSON.stringify({ soloReport, crossCheck, otherReport, redaction }));
} finally {
	await db.close();
}
`;
				const proc = Bun.spawn(
					[process.execPath, "--no-env-file", "-e", childCode],
					{
						env: {
							PATH: process.env.PATH ?? "",
							MIRLA_TEST_SOCKET: must(socket, "MIRLA_TEST_SOCKET"),
						},
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				expect(exitCode, stderr).toBe(0);
				const reopened = JSON.parse(stdout) as {
					soloReport: Awaited<ReturnType<typeof reconstructDecisionProvenance>>;
					crossCheck: Awaited<ReturnType<typeof reconstructDecisionProvenance>>;
					otherReport: Awaited<
						ReturnType<typeof reconstructDecisionProvenance>
					>;
					redaction: { ok: boolean; violations: string[] };
				};

				// Verify zero redaction violations across reopened report
				expect(reopened.redaction).toEqual({ ok: true, violations: [] });
				expect(stdout).not.toContain(secretCanaries[0]);
				expect(stdout).not.toContain(secretCanaries[1]);
				expect(stdout).not.toContain(secretCanaries[2]);
				expect(stdout).not.toContain(secretCanaries[3]);
				expect(stdout).not.toContain(secretCanaries[4]);
				expect(stdout).not.toContain(secretCanaries[5]);

				// Verify strict scope isolation in fresh process
				expect(reopened.crossCheck.records).toEqual([]);
				expect(
					reopened.soloReport.records.every(
						(r) =>
							r.scope.personId === scopeSolo.personId &&
							r.scope.workspaceId === scopeSolo.workspaceId &&
							r.scope.goalId === scopeSolo.goalId,
					),
				).toBe(true);
				expect(
					reopened.soloReport.records.some((r) => r.operationId === otherOpId),
				).toBe(false);
				expect(
					reopened.otherReport.records.some(
						(r) => r.operationId === publishOpId,
					),
				).toBe(false);

				const byOp = new Map(
					reopened.soloReport.records.flatMap((r) =>
						r.operationId ? ([[r.operationId, r]] as const) : [],
					),
				);

				// Check ALLOW (worker tool + billing + usage_traces + worker_receipt + evlog trace)
				const pubRec = must(byOp.get(publishOpId), "publish provenance record");
				expect(pubRec.outcome).toBe("allow");
				expect(pubRec.reasonCode).toBe("policy_allowed");
				expect(pubRec.proofStatus).toBe("verified");
				for (const status of [
					"not_required",
					"refused",
					"pending",
					"stale_after_revocation",
				] as const) {
					const receipt = sanitizeDecisionReceipt({
						...publication,
						outcome: "unknown",
						reasonCode: "unknown_reason",
						approval:
							status === "not_required"
								? undefined
								: { ...approvalClaim.approval, status },
					});
					const report = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						decisionReceipts: [receipt],
						filter: { decisionId: receipt.decisionId },
					});
					const observed = report.records[0];
					expect(observed.outcome).toBe("unknown");
					expect(observed.effect.status).toBe("verified");
					expect(observed.effect.sideEffectOccurred).toBe(true);
					expect(observed.unknowns).not.toContain("effect_receipt_missing");
					expect(observed.proofStatus).toBe(
						status === "not_required" ? "pending" : "conflict",
					);
				}
				expect(pubRec.actor.sourceId).toBeNull();
				expect(ownerTrace.lineage.sourceId).toBe(solo.source.sourceId);
				const companion = {
					...ownerTrace,
					lineage: { ...ownerTrace.lineage, sourceId: "other_calendar" },
				};
				const sparseCompanions = [ownerTrace, companion].map((t) => ({
					...t,
					lineage: { ...t.lineage, executionId: "unknown" },
				}));
				for (const hasGrant of [true, false]) {
					const operationId = "unmetered_source_test";
					const workerTraces = sparseCompanions.map((t) => ({
						...t,
						lineage: {
							...t.lineage,
							operationIds: [operationId],
							grantRevision: hasGrant ? solo.direct.grantRevision : "unknown",
						},
					}));
					const receipt = sanitizeDecisionReceipt({
						...publication,
						operationId,
						outcome: "deny",
						reasonCode: "policy_denied",
						actor: {
							...publication.actor,
							executionId: hasGrant ? null : solo.direct.executionId,
						},
						cost: { metered: false },
						effect: { adapterInvoked: false },
					});
					const report = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						workerTraces,
						decisionReceipts: [receipt],
						filter: { operationId },
					});
					expect(report.records[0].actor.sourceId).toBeNull();
					expect(report.records[0].proofStatus).toBe(
						hasGrant ? "pending" : "conflict",
					);
				}
				for (const workerTraces of [
					[ownerTrace, companion],
					sparseCompanions,
					[...sparseCompanions, ownerTrace],
					[companion, ownerTrace],
				]) {
					const report = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						workerTraces,
						decisionReceipts: [publication],
						filter: { decisionId: publication.decisionId },
					});
					expect(report.records[0].actor.sourceId).toBeNull();
					expect(report.records[0].proofStatus).toBe("verified");
				}
				await db.begin(async (tx) => {
					const [other] =
						await tx`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id) select person_id,workspace_id,goal_id,grant_revision,session_id from identity_execution where execution_id=${solo.direct.executionId} returning execution_id`;
					for (const workerTraces of [
						sparseCompanions.slice(0, 1),
						sparseCompanions,
					]) {
						const report = await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							workerTraces,
							filter: { operationId: publishOpId },
						});
						expect(report.records[0].actor.sourceId).toBeNull();
						expect(report.records[0].proofStatus).toBe("pending");
					}
					await tx`delete from identity_execution where execution_id=${other.execution_id}`;
				});
				for (const sourceId of [null, solo.source.sourceId]) {
					const report = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						workerTraces: sparseCompanions,
						decisionReceipts: [
							{
								...publication,
								actor: { ...publication.actor, executionId: null, sourceId },
							},
						],
						filter: { decisionId: publication.decisionId },
					});
					expect(report.records[0].actor.sourceId).toBeNull();
					expect(report.records[0].proofStatus).toBe(
						sourceId ? "conflict" : "pending",
					);
				}
				for (const operationId of [publishOpId, refusalOpId]) {
					const workerTraces = sparseCompanions.map((t) => ({
						...t,
						lineage: {
							...t.lineage,
							operationIds: [operationId],
							grantRevision: "unknown",
						},
					}));
					const dbOnly = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						workerTraces,
						filter: { operationId },
					});
					expect(dbOnly.records[0].proofStatus).toBe("pending");
					expect(dbOnly.records[0].actor.sourceId).toBeNull();
					expect(dbOnly.records[0].actor.executionId).toBeNull();
				}
				for (const sourceId of [null, "invented_source"]) {
					const result = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						decisionReceipts: [
							{ ...publication, actor: { ...publication.actor, sourceId } },
						],
						workerTraces: sourceId
							? []
							: [
									{
										...ownerTrace,
										lineage: {
											...ownerTrace.lineage,
											executionId: solo.direct.executionId,
											operationIds: [publishOpId],
											sourceId: "invented_source",
										},
									},
								],
						filter: { decisionId: publication.decisionId },
					});
					expect(result.records[0].proofStatus).toBe(
						sourceId ? "conflict" : "verified",
					);
					expect(result.records[0].actor.sourceId).toBeNull();
				}
				for (const outcome of ["allow", "unknown"] as const) {
					const report = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						traceDir,
						decisionReceipts: [
							{
								...publication,
								outcome,
								effect: { ...publication.effect, adapterInvoked: false },
							},
						],
						filter: { decisionId: publication.decisionId },
					});
					expect(report.records[0].effect.sideEffectOccurred).toBe(true);
					expect(report.records[0].proofStatus).toBe("conflict");
				}
				const unlinked = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					decisionReceipts: [{ ...publication, operationId: null }],
					filter: { decisionId: publication.decisionId },
				});
				expect(unlinked.records[0].effect.commitmentEffectObserved).toBeNull();
				const falseParent = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					traceDir,
					decisionReceipts: [
						{
							...publication,
							actor: { ...publication.actor, parentTaskId: "not_a_parent" },
						},
					],
					filter: { decisionId: publication.decisionId },
				});
				expect(falseParent.records[0].proofStatus).toBe("conflict");
				expect(falseParent.records[0].actor.parentTaskId).toBeNull();
				for (const decisionReceipts of [[], [publication]]) {
					const result = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						decisionReceipts,
						workerTraces: [
							{
								...ownerTrace,
								lineage: {
									...ownerTrace.lineage,
									operationIds: [publishOpId],
									parentTaskId: "not_a_parent",
								},
							},
						],
						filter: { operationId: publishOpId },
					});
					expect(result.records[0].proofStatus).toBe("conflict");
				}
				expect(pubRec.versions.grantRevision).toBe(solo.direct.grantRevision);
				expect(pubRec.versions.policyRevision).toBe("prev_solo_1");
				expect(pubRec.cost.status).toBe("known");
				expect(pubRec.cost.spent).toBe(4);
				const settlement = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					decisionReceipts: [publication],
					filter: { operationId: publishOpId },
				});
				expect(settlement.summary.totalSettledCost).toBe(4);
				expect(pubRec.cost.ledgerState).toBe("settled");
				expect(pubRec.effect.status).toBe("verified");
				expect(pubRec.effect.commitmentEffectObserved).toBe(true);
				expect(pubRec.evidenceRefs.usageTracePresent).toBe(true);
				expect(pubRec.evidenceRefs.workerReceiptId).toBe(publishOpId);
				expect(pubRec.evidenceRefs.workerTraceOperation).not.toBeNull();

				// Check ALLOW (capability broker completed)
				const brokerRec = must(
					byOp.get(brokerOpId),
					"broker provenance record",
				);
				expect(brokerRec.surface).toBe("capability_broker");
				expect(brokerRec.versions.grantRevision).toBe(
					solo.source.grantRevision,
				);
				expect(brokerRec.outcome).toBe("allow");
				expect(brokerRec.reasonCode).toBe("broker_completed");
				expect(brokerRec.effect.brokerOutcome).toBe("completed");
				expect(brokerRec.effect.brokerReceiptId).not.toBeNull();
				expect(brokerRec.effect.status).toBe("verified");
				expect(brokerRec.proofStatus).toBe("pending");
				expect(brokerRec.unknowns).toContain("actor_unknown");
				const brokerWitness = {
					...ownerTrace,
					lineage: {
						...ownerTrace.lineage,
						operationIds: [brokerOpId],
						executionId: solo.source.executionId,
						grantRevision: solo.source.grantRevision,
						sourceId: solo.source.sourceId,
					},
				};
				const corroborated = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					decisionDir,
					workerTraces: [brokerWitness],
					filter: { operationId: brokerOpId },
				});
				expect(corroborated.records[0].proofStatus).toBe("verified");

				// Check DENY
				const denyRec = must(byOp.get(deniedOpId), "deny provenance record");
				expect(denyRec.outcome).toBe("deny");
				expect(denyRec.reasonCode).toBe("policy_denied");
				expect(denyRec.effect.status).toBe("none");
				expect(denyRec.effect.sideEffectOccurred).toBe(false);
				expect(denyRec.cost.spent).toBe(0);
				expect(denyRec.proofStatus).toBe("pending");
				expect(denyRec.unknowns).toContain("actor_unknown");

				// The more detailed witness lacks the task ID. The other binds a stored root.
				const denial = must(
					(await decisionSink.read()).find(
						(row) => row.operationId === deniedOpId,
					),
				);
				for (const adapterInvoked of [null, false]) {
					const invalid = sanitizeDecisionReceipt({
						...denial,
						effect: {
							brokerReceiptId: "unknown",
							brokerOutcome: "denied",
							adapterInvoked,
						},
					});
					const [record] = (
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							decisionReceipts: [invalid],
							filter: { decisionId: invalid.decisionId },
						})
					).records;
					expect(record.effect.status).toBe("unknown");
					expect(record.effect.sideEffectOccurred).toBeNull();
					expect(record.proofStatus).not.toBe("verified");
					expect(record.unknowns).toContain("broker_receipt_missing");
				}
				// A single registered execution is still not a witness to an operation.

				await db.begin(async (tx) => {
					for (const [operationId, excluded] of [
						[deniedOpId, solo.source.executionId],
						[brokerOpId, solo.direct.executionId],
					] as const) {
						await tx`savepoint before_exclusion`;
						await tx`delete from identity_execution where execution_id=${excluded}`;
						const result = await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							decisionDir,
							filter: { operationId },
						});
						expect(result.records[0].proofStatus).toBe("pending");
						expect(result.records[0].unknowns).toContain("actor_unknown");
						await tx`rollback to savepoint before_exclusion`;
					}
				});
				const swappedSolo = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					decisionReceipts: [
						{
							...denial,
							actor: {
								...denial.actor,
								executionId: solo.source.executionId,
								sourceId: solo.source.sourceId,
							},
							versions: {
								...denial.versions,
								grantRevision: solo.source.grantRevision,
							},
						},
					],
					filter: { decisionId: denial.decisionId },
				});
				expect(swappedSolo.records[0].proofStatus).toBe("pending");
				expect(swappedSolo.records[0].unknowns).toContain("actor_unknown");
				const rootWitness = {
					...ownerTrace,
					lineage: {
						...ownerTrace.lineage,
						operationIds: [deniedOpId],
						executionId: solo.direct.executionId,
						grantRevision: solo.direct.grantRevision,
						sourceId: null,
						taskId: solo.taskId,
						parentTaskId: null,
						fence: null,
					},
				};
				for (const partial of [false, true]) {
					const claim = partial
						? sanitizeDecisionReceipt({
								...denial,
								approval: {
									approvalId: "batch_1",
									approverId: "owner_1",
									approverKind: "owner",
								},
							})
						: denial;
					const report = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						decisionReceipts: [claim],
						workerTraces: [rootWitness],
						filter: { decisionId: denial.decisionId },
					});
					expect(report.records[0].proofStatus).toBe(
						partial ? "pending" : "verified",
					);
					if (partial)
						expect(report.records[0].unknowns).toContain("approver_unverified");
				}
				const executionWitness = {
					...rootWitness,
					lineage: {
						...rootWitness.lineage,
						grantRevision: "unknown",
						fence: "lease_1",
					},
				};
				for (const grantRevision of [
					solo.direct.grantRevision,
					"wrong_grant",
				]) {
					const grantWitness = {
						...rootWitness,
						lineage: {
							...rootWitness.lineage,
							executionId: "unknown",
							taskId: "unknown",
							grantRevision,
						},
					};
					for (const workerTraces of [
						[executionWitness, grantWitness],
						[grantWitness, executionWitness],
					]) {
						const report = await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							decisionReceipts: [
								{
									...denial,
									versions: { ...denial.versions, grantRevision: null },
								},
							],
							workerTraces,
							filter: { decisionId: denial.decisionId },
						});
						expect(report.records[0].versions.grantRevision).toBe(
							grantRevision,
						);
						expect(report.records[0].proofStatus).toBe(
							grantRevision === "wrong_grant" ? "conflict" : "verified",
						);
					}
				}
				const inconsistent = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					decisionReceipts: [
						{
							...denial,
							versions: { ...denial.versions, grantRevision: null },
						},
					],
					workerTraces: [
						rootWitness,
						{
							...rootWitness,
							lineage: { ...rootWitness.lineage, grantRevision: "wrong_grant" },
						},
					],
					filter: { decisionId: denial.decisionId },
				});
				expect(inconsistent.records[0].versions.grantRevision).toBeNull();
				expect(inconsistent.records[0].proofStatus).toBe("conflict");
				for (const parentTaskId of [null, "wrong_parent"]) {
					const detailed = {
						...rootWitness,
						lineage: {
							...rootWitness.lineage,
							taskId: "unknown",
							parentTaskId,
							fence: "lease_1",
						},
					};
					for (const workerTraces of [
						[rootWitness, detailed],
						[detailed, rootWitness],
					]) {
						const report = await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							decisionReceipts: [
								{ ...denial, actor: { ...denial.actor, taskId: null } },
							],
							workerTraces,
							filter: { decisionId: denial.decisionId },
						});
						expect(report.records[0].proofStatus).toBe(
							parentTaskId ? "conflict" : "verified",
						);
						expect(report.records[0].actor.taskId).toBe(solo.taskId);
						expect(report.records[0].actor.parentTaskId).toBeNull();
					}
				}
				// Check PENDING APPROVAL (no inferred approval!)
				const pendingRec = must(
					reopened.soloReport.records.find(
						(r) => r.outcome === "pending_approval",
					),
					"pending approval record",
				);
				expect(pendingRec.approval.required).toBe(true);
				expect(pendingRec.approval.status).toBe("pending");
				expect(pendingRec.approval.approverId).toBeNull();
				expect(pendingRec.approval.inferred).toBe(false);
				expect(pendingRec.effect.sideEffectOccurred).toBe(false);
				expect(pendingRec.proofStatus).toBe("pending");

				// Check REFUSAL (both explicit hook refusal AND DB worker_owner_resolution dismissal)
				const refusals = reopened.soloReport.records.filter(
					(r) => r.outcome === "refusal",
				);
				expect(refusals.length).toBeGreaterThanOrEqual(2);
				const dbDismissal = must(
					refusals.find((r) => r.evidenceRefs.ownerDecisionBatchId === batchId),
					"db dismissal refusal record",
				);
				expect(dbDismissal.reasonCode).toBe("approval_dismissed");
				expect(dbDismissal.approval.approverId).toBe(scopeSolo.personId);
				expect(dbDismissal.approval.status).toBe("refused");
				expect(dbDismissal.effect.commitmentEffectObserved).toBe(false);
				expect(dbDismissal.effect.sideEffectOccurred).toBe(false);
				expect(dbDismissal.unknowns).toContain("actor_unknown");
				const sourcePrincipal = {
					...soloPrincipal,
					grantRevision: solo.source.grantRevision,
				};
				const op = "op_sparse_source";
				await billing.reserve(sourcePrincipal, {
					operationId: op,
					resource: "tokens",
					maximum: 1,
				});
				await billing.start(sourcePrincipal, op);
				await db.begin(async (tx) => {
					await tx`update billing_receipts set invalid=true where operation_id=${op}`;
					const [ledger] =
						await tx`select held from billing_usage where operation_id=${op}`;
					const frozen = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db: tx as SQL,
						decisionReceipts: [{ ...publication, operationId: op }],
						filter: { operationId: op },
					});
					expect(frozen.records[0].cost.status).toBe("unknown");
					expect(frozen.summary.totalSettledCost).toBe(0);
					expect(Number(ledger.held)).toBe(1);
					expect(frozen.summary.totalHeldCost).toBe(Number(ledger.held));
					await tx`update billing_receipts set invalid=false where operation_id=${op}`;
				});
				await billing.settle(sourcePrincipal, op, {
					resource: "tokens",
					actual: 0,
				});
				await db.begin(async (tx) => {
					await tx`insert into commitment_effect(operation_id,task,revision,capability,evidence) values(${op},${solo.taskId},1,'publish','observed')`;
					const bound = {
						...rootWitness,
						lineage: {
							...rootWitness.lineage,
							operationIds: [op],
							executionId: solo.source.executionId,
							grantRevision: "unknown",
							sourceId: null,
						},
					};
					for (const sourceId of [solo.source.sourceId, "wrong_source"]) {
						const sparse = {
							...bound,
							lineage: {
								...bound.lineage,
								taskId: "unknown",
								executionId: "unknown",
								sourceId,
							},
						};
						const report = await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							workerTraces: [bound, sparse],
							filter: { operationId: op },
						});
						expect(report.records[0].proofStatus).toBe(
							sourceId === "wrong_source" ? "conflict" : "pending",
						);
					}
					await tx`delete from commitment_effect where operation_id=${op}`;
				});
				await db`insert into commitment_effect(operation_id,task,revision,capability,evidence) values(${refusalOpId},${solo.taskId},1,'publish','observed')`;
				try {
					const dismissed = must(
						(
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db,
								filter: { operationId: refusalOpId },
							})
						).records.find((row) => row.surface === "owner_decision"),
					);
					expect(dismissed.proofStatus).toBe("conflict");
					expect(dismissed.effect.commitmentEffectObserved).toBe(true);
					expect(dismissed.effect.sideEffectOccurred).toBeNull();
					const filtered = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						filter: { operationId: refusalOpId, outcome: "allow" },
					});
					expect(filtered.records).toHaveLength(1);
					expect(filtered.records[0].proofStatus).toBe("conflict");
					expect(filtered.records[0].evidenceRefs.ownerDecisionBatchId).toBe(
						batchId,
					);
					for (const approvalId of [null, "wrong_batch", batchId]) {
						const claim = sanitizeDecisionReceipt({
							...publication,
							operationId: refusalOpId,
							approval: { required: false, status: "not_required", approvalId },
							effect: { capability: "publish" },
						});
						const result = await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							decisionReceipts: [claim],
							filter: { decisionId: claim.decisionId },
						});
						expect(result.records[0].proofStatus).toBe("conflict");
						expect(result.records[0].evidenceRefs.ownerDecisionBatchId).toBe(
							batchId,
						);
					}
					for (const outcome of [
						null,
						"",
						"failed",
						"revoked",
						"expired",
						"completed",
						"denied",
						"mismatch",
					] as const) {
						const brokerOutcome =
							outcome === "mismatch" ? "denied" : outcome || null;
						const evidence = outcome
							? JSON.stringify({
									id: "brk_1",
									operation:
										outcome === "mismatch" ? "connector.write" : "publish",
									outcome: brokerOutcome,
								})
							: outcome;
						await db`update commitment_effect set evidence=${evidence} where operation_id=${refusalOpId}`;
						const audit = await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							filter: { operationId: refusalOpId },
						});
						if (!outcome || outcome === "revoked" || outcome === "expired") {
							const refusal = await inspectRefusal();
							expect(refusal.effect.sideEffectOccurred).toBeNull();
							expect(refusal.effect.status).toBe("unknown");
							expect(refusal.proofStatus).not.toBe("verified");
							expect(refusal.unknowns).toContain("effect_receipt_missing");
							if (!outcome) {
								expect(refusal.effect.commitmentEffectObserved).toBeNull();
								for (const row of audit.records)
									expect(row.effect.commitmentEffectObserved).toBeNull();
							}
						}
						if (outcome === "failed" || outcome === null) {
							const claim = sanitizeDecisionReceipt({
								...publication,
								operationId: refusalOpId,
								outcome: "unknown",
								approval: undefined,
								effect: {
									capability: "publish",
									adapterInvoked: null,
									brokerOutcome: outcome === null ? "failed" : null,
								},
							});
							const result = await reconstructDecisionProvenance({
								scope: scopeSolo,
								db,
								decisionReceipts: [claim],
								filter: { decisionId: claim.decisionId },
							});
							expect(result.records[0].proofStatus).toBe("conflict");
							expect(result.records[0].evidenceRefs.ownerDecisionBatchId).toBe(
								batchId,
							);
						}
						const owner = must(
							audit.records.find((row) => row.surface === "owner_decision"),
						);
						expect(owner.approval.status).toBe(
							outcome === "denied" ? "refused" : "unknown",
						);
						if (outcome === "failed") {
							const failed = must(
								audit.records.find((row) => row.surface !== "owner_decision"),
							);
							expect(failed.effect.status).toBe("failed");
							expect(failed.effect.sideEffectOccurred).toBeNull();
							expect(failed.unknowns).toContain("effect_receipt_missing");
						}
						expect(owner.effect.brokerOutcome).toBe(brokerOutcome);
						expect(owner.effect.brokerReceiptId).toBe(outcome ? "brk_1" : null);
						expect(owner.evidenceRefs.brokerReceiptId).toBe(
							owner.effect.brokerReceiptId,
						);
						expect(owner.effect.sideEffectOccurred).toBe(
							outcome === "denied" ? false : null,
						);
						expect(owner.effect.status).toBe(
							outcome === "denied" ? "none" : "unknown",
						);
						if (outcome !== "denied")
							expect(owner.unknowns).toContain("effect_receipt_missing");
						if (
							outcome === "failed" ||
							outcome === "completed" ||
							outcome === "mismatch"
						) {
							expect(owner.proofStatus).toBe("conflict");
							expect(
								must(
									audit.records.find((row) => row.surface !== "owner_decision"),
								).proofStatus,
							).toBe("conflict");
						}
					}
					await db.begin(async (tx) => {
						await tx`update commitment_effect set evidence=${JSON.stringify({ operation: refusalOpId, outcome: "quiet" })} where operation_id=${refusalOpId}`;
						await tx`insert into delivery_receipt(operation_id,goal,outcome) select ${refusalOpId},goal,'denied' from commitment_task where id=${solo.taskId}`;
						const owner = must(
							(
								await reconstructDecisionProvenance({
									scope: scopeSolo,
									db: tx as SQL,
									filter: { operationId: refusalOpId },
								})
							).records.find((row) => row.surface === "owner_decision"),
						);
						expect(owner.proofStatus).toBe("conflict");
						expect(owner.effect.status).toBe("unknown");
						expect(owner.effect.sideEffectOccurred).toBeNull();
						await tx`delete from delivery_receipt where operation_id=${refusalOpId}`;
					});
					await db`update commitment_effect set evidence='{"operation":"wrong_op","outcome":"quiet"}' where operation_id=${refusalOpId}`;
					const mismatched = await inspectRefusal();
					expect(mismatched.proofStatus).toBe("conflict");
					expect(mismatched.effect.sideEffectOccurred).toBeNull();
					await db`update commitment_effect set evidence='{"undispatched":true}' where operation_id=${refusalOpId}`;
					await db.begin(async (tx) => {
						await tx`create temporary table agent_assignment on commit drop as select execution_id,person_id,'peer_a'::text as agent_id,'rev_a'::text as agent_revision from identity_execution where execution_id=${solo.direct.executionId}`;
						const assigned = {
							...ownerTrace,
							lineage: {
								...ownerTrace.lineage,
								operationIds: [refusalOpId],
								executionId: solo.direct.executionId,
								taskId: "unknown",
								agentId: "unknown",
								agentRevision: "unknown",
								grantRevision: "unknown",
								sourceId: null,
								fence: null,
							},
						};
						for (const [agentId, agentRevision, expected] of [
							["peer_a", "rev_a", "pending"],
							["peer_b", "rev_a", "conflict"],
							["peer_a", "rev_b", "conflict"],
						] as const) {
							const actor = {
								...assigned,
								lineage: {
									...assigned.lineage,
									executionId: "unknown",
									agentId,
									agentRevision,
									fence: "lease_1",
								},
							};
							const report = await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								workerTraces: [actor, assigned],
								filter: { operationId: refusalOpId, agentId: "peer_a" },
							});
							expect(report.records).toHaveLength(2);
							for (const row of report.records) {
								expect(row.actor.agentRevision).toBe("rev_a");
								expect(row.proofStatus).toBe(expected);
							}
						}
					});
					for (const taskId of [solo.taskId, "other_task"]) {
						const ownerReport = await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							workerTraces: [
								{
									...ownerTrace,
									lineage: {
										...ownerTrace.lineage,
										operationIds: [refusalOpId],
										executionId: "unknown",
										grantRevision: "unknown",
										taskId,
									},
								},
							],
							filter: { operationId: refusalOpId },
						});
						const row = must(
							ownerReport.records.find(
								(row) => row.surface === "owner_decision",
							),
						);
						expect(row.proofStatus).toBe(
							taskId === solo.taskId ? "pending" : "conflict",
						);
						expect(row.actor.taskId).toBe(solo.taskId);
					}
					await db`update worker_discovery set agent_id='peer_observed',agent_revision='peer_v1' where batch=${batchId}`;
					try {
						for (const [agentId, agentRevision, status] of [
							["peer_observed", "peer_v1", "pending"],
							["other_agent", "peer_v1", "conflict"],
							["peer_observed", "other_revision", "conflict"],
						] as const) {
							const report = await reconstructDecisionProvenance({
								scope: scopeSolo,
								db,
								workerTraces: [
									{
										...ownerTrace,
										lineage: {
											...ownerTrace.lineage,
											operationIds: [refusalOpId],
											taskId: solo.taskId,
											executionId: "unknown",
											grantRevision: "unknown",
											agentId,
											agentRevision,
										},
									},
								],
								filter: { operationId: refusalOpId, agentId: "peer_observed" },
							});
							expect(
								report.records.map((row) => [
									row.actor.agentRevision,
									row.proofStatus,
								]),
							).toEqual([
								["peer_v1", status],
								["peer_v1", status],
							]);
						}
					} finally {
						await db`update worker_discovery set agent_id=null,agent_revision=null where batch=${batchId}`;
					}
				} finally {
					await db`delete from commitment_effect where operation_id=${refusalOpId}`;
				}

				await db.begin(async (tx) => {
					await tx`insert into commitment_effect(operation_id,task,revision,capability,evidence) values(${refusalOpId},${solo.taskId},1,'publish',${JSON.stringify({ operation: refusalOpId, outcome: "silent" })})`;
					await tx`insert into delivery_receipt(operation_id,goal,outcome) select ${refusalOpId},goal,'silent' from commitment_task where id=${solo.taskId}`;
					for (const brokerOutcome of ["revoked", "expired"] as const) {
						for (const outcome of ["deny", "unknown"] as const) {
							const claim = sanitizeDecisionReceipt({
								...publication,
								operationId: refusalOpId,
								outcome,
								approval: undefined,
								effect: { brokerOutcome, adapterInvoked: null },
							});
							const rec = (
								await reconstructDecisionProvenance({
									scope: scopeSolo,
									db: tx as SQL,
									decisionReceipts: [claim],
									filter: { decisionId: claim.decisionId },
								})
							).records[0];
							expect(rec.effect.deliveryOutcome).toBe("silent");
							expect(rec.effect.sideEffectOccurred).toBeNull();
							expect(rec.effect.status).toBe("unknown");
							expect(rec.unknowns).toContain("effect_receipt_missing");
							expect(rec.proofStatus).not.toBe("verified");
						}
					}
					await tx`delete from delivery_receipt where operation_id=${refusalOpId}`;
					await tx`delete from commitment_effect where operation_id=${refusalOpId}`;
				});
				// Check STALE APPROVAL AFTER REVOCATION
				const staleRec = must(byOp.get(staleOpId), "stale approval record");
				expect(staleRec.outcome).toBe("stale_approval_after_revocation");
				expect(staleRec.approval.status).toBe("stale_after_revocation");
				expect(staleRec.approval.approvedGrantRevision).toBe(approvedGrantRev);
				expect(staleRec.approval.revokedAfterApproval).toBe(true);
				expect(staleRec.approval.inferred).toBe(false);
				expect(staleRec.effect.brokerOutcome).toBe("revoked");
				expect(staleRec.effect.status).toBe("unknown");
				expect(staleRec.effect.sideEffectOccurred).toBeNull();
				expect(staleRec.proofStatus).toBe("pending");
				expect(staleRec.unknowns).toContain("approval_binding_missing");
				expect(staleRec.unknowns).toContain("effect_receipt_missing");

				// Check MISSING PROOF STAYS PENDING
				const missingRec = must(
					byOp.get(missingProofOpId),
					"missing proof record",
				);
				expect(missingRec.outcome).toBe("allow");
				expect(missingRec.proofStatus).toBe("pending");
				expect(missingRec.unknowns).toContain("cost_unverified");
				expect(missingRec.unknowns).toContain("effect_receipt_missing");
				const staleDenial = must(
					await workerHook.recordPolicyDecision({
						operationId: "op_denied_stale",
						capability: "notify",
						verdict: "deny",
						adapterInvoked: false,
						approval: {
							required: true,
							status: "approved",
							approvalId: "approval_rotated",
							approverId: scopeSolo.personId,
							approverKind: "owner",
							approvedGrantRevision: "old_grant",
							approvedPolicyRevision: "prev_solo_1",
						},
					}),
				);
				expect(staleDenial.outcome).toBe("stale_approval_after_revocation");
				expect(staleDenial.reasonCode).toBe("approval_stale_grant_rotated");
				for (const claim of [
					{ brokerOutcome: "denied" as const },
					{ deliveryOutcome: "denied" as const },
				]) {
					const report = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						decisionReceipts: [
							{ ...publication, effect: { ...publication.effect, ...claim } },
						],
						filter: { decisionId: publication.decisionId },
					});
					expect(report.records[0].proofStatus).toBe("conflict");
					expect(report.records[0].effect.status).toBe("verified");
					expect(report.records[0].effect.sideEffectOccurred).toBe(true);
					expect(report.records[0].evidenceRefs.workerReceiptId).toBe(
						publishOpId,
					);
				}
				const fromLedger = async () =>
					(
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							filter: { operationId: publishOpId },
						})
					).records[0];
				expect((await fromLedger()).proofStatus).toBe("pending");
				// A receipt with no saved result has no historical delivery policy.
				await db`insert into delivery_policy(goal,evidence,preferences,interruption_cost,opens_at,closes_at,fresh_until,zone)
select goal,'event_1','private','low',now(),now()+interval '1 hour',now()+interval '1 hour','UTC' from commitment_task where id=${solo.taskId}`;

				const inspectPolicy = async () =>
					(
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							decisionReceipts: [publication],
							filter: { decisionId: publication.decisionId },
						})
					).records[0];
				expect((await inspectPolicy()).proofStatus).toBe("verified");
				await db`update delivery_policy set preferences='changed'`;
				expect((await inspectPolicy()).proofStatus).toBe("verified");
				const withoutGrant = {
					...publication,
					versions: { ...publication.versions, grantRevision: null },
				};
				const checkGrant = async () =>
					(
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							decisionReceipts: [withoutGrant],
							filter: { decisionId: publication.decisionId },
						})
					).records[0];
				expect((await checkGrant()).proofStatus).toBe("verified");
				const [saved] =
					await db`select evidence from commitment_effect where operation_id=${publishOpId}`;
				try {
					for (const [invalid, expectedProof] of [
						[
							{ id: "bad//opaque", operation: "publish", outcome: "denied" },
							"conflict",
						],
						[
							{ operation: publishOpId, outcome: "deferred_unknown" },
							"pending",
						],
					] as const) {
						await db`update commitment_effect set evidence=${JSON.stringify(invalid)} where operation_id=${publishOpId}`;
						const observed = await inspectPolicy();
						expect(observed.effect.sideEffectOccurred).toBe(true);
						expect(observed.effect.status).toBe("verified");
						expect(observed.effect.commitmentEffectObserved).toBeNull();
						expect(observed.proofStatus).toBe(expectedProof);
						expect(observed.unknowns).toContain("effect_receipt_missing");
					}
				} finally {
					await db`update commitment_effect set evidence=${saved.evidence} where operation_id=${publishOpId}`;
				}
				await db`delete from worker_receipt where operation_id=${publishOpId}`;
				await db`update commitment_effect set evidence=${JSON.stringify({ operation: publishOpId, outcome: "accepted" })} where operation_id=${publishOpId}`;
				try {
					for (const outcome of [
						"deny",
						"pending_approval",
						"refusal",
					] as const) {
						const claim = sanitizeDecisionReceipt({
							...publication,
							outcome,
							approval: {
								required: outcome !== "deny",
								status: outcome === "refusal" ? "refused" : "pending",
							},
							effect: { adapterInvoked: false },
						});
						const result = await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							decisionReceipts: [claim],
							filter: { decisionId: claim.decisionId },
						});
						expect(result.records[0].proofStatus).toBe("conflict");
						expect(result.records[0].effect.sideEffectOccurred).toBeNull();
						expect(result.records[0].unknowns).toContain(
							"effect_receipt_missing",
						);
					}
					const gateOnly = await fromLedger();
					expect(gateOnly.effect.deliveryOutcome).toBe("accepted");
					expect(gateOnly.effect.sideEffectOccurred).toBeNull();
					expect(gateOnly.effect.commitmentEffectObserved).toBeNull();
					expect(
						(await inspectPolicy()).effect.commitmentEffectObserved,
					).toBeNull();
					expect(gateOnly.evidenceRefs.deliveryReceiptId).toBeNull();
					await db.begin(async (tx) => {
						await tx`create temporary table delivery_receipt on commit drop as select * from delivery_receipt`;
						await tx`insert into delivery_receipt(operation_id,goal,outcome) select ${publishOpId},goal,'unsupported_marker' from commitment_task where id=${solo.taskId}`;
						await tx`insert into delivery_receipt(operation_id,goal,outcome) select ${refusalOpId},goal,'unsupported_marker' from commitment_task where id=${solo.taskId}`;
						const dismissed = must(
							(
								await reconstructDecisionProvenance({
									scope: scopeSolo,
									db: tx as SQL,
									filter: { operationId: refusalOpId },
								})
							).records.find((row) => row.surface === "owner_decision"),
						);
						expect(dismissed.approval.status).toBe("unknown");
						expect(dismissed.effect.sideEffectOccurred).toBeNull();
						const result = await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							decisionReceipts: [publication],
							filter: { decisionId: publication.decisionId },
						});
						const dbOnly = await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							filter: { operationId: publishOpId },
						});
						expect(dbOnly.records[0].proofStatus).toBe("conflict");
						expect(dbOnly.records[0].effect.sideEffectOccurred).toBeNull();
						expect(JSON.stringify(result)).not.toContain("unsupported_marker");
						expect(result.records[0].effect.deliveryOutcome).toBeNull();
						expect(result.records[0].evidenceRefs.deliveryReceiptId).toBe(
							publishOpId,
						);
						expect(result.records[0].proofStatus).toBe("conflict");
						expect(result.records[0].effect.sideEffectOccurred).toBeNull();
						expect(result.records[0].proofStatus).not.toBe("verified");
						const hostOnly = sanitizeDecisionReceipt({
							...publication,
							surface: "capability_broker",
							outcome: "allow",
							effect: {
								brokerReceiptId: "br_host",
								brokerOutcome: "completed",
								deliveryOutcome: "accepted",
								adapterInvoked: true,
							},
						});
						const [unconfirmed] = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								decisionReceipts: [hostOnly],
								filter: { decisionId: hostOnly.decisionId },
							})
						).records;
						expect(unconfirmed.proofStatus).toBe("conflict");
						expect(unconfirmed.effect.status).toBe("unknown");
						expect(unconfirmed.effect.sideEffectOccurred).toBeNull();
					});
					for (const brokerOutcome of ["failed", "completed"] as const) {
						if (brokerOutcome === "completed")
							await db`update commitment_effect set evidence=${JSON.stringify({ id: "brk_1", operation: "publish", outcome: "failed" })} where operation_id=${publishOpId}`;
						const claim = sanitizeDecisionReceipt({
							...publication,
							effect: { brokerOutcome, brokerReceiptId: "brk_1" },
						});
						const result = await reconstructDecisionProvenance({
							scope: scopeSolo,
							db,
							decisionReceipts: [claim],
							filter: { decisionId: claim.decisionId },
						});
						expect(result.records[0].proofStatus).toBe("conflict");
						expect(result.records[0].effect.status).toBe("unknown");
						expect(result.records[0].effect.sideEffectOccurred).toBeNull();
					}
					// Never splice a host ID into a database outcome. Check both directions.
					const outcomes = [
						"denied",
						"revoked",
						"expired",
						"failed",
						"completed",
					] as const;
					for (const stored of outcomes) {
						await db`update commitment_effect set evidence=${JSON.stringify({ id: "br_db", operation: "publish", outcome: stored })} where operation_id=${publishOpId}`;
						for (const reported of outcomes) {
							const claim = sanitizeDecisionReceipt({
								...publication,
								surface: "capability_broker",
								outcome: "deny",
								effect: {
									capability: "publish",
									brokerReceiptId: "br_host",
									brokerOutcome: reported,
									adapterInvoked: null,
								},
							});
							const [record] = (
								await reconstructDecisionProvenance({
									scope: scopeSolo,
									db,
									decisionReceipts: [claim],
									filter: { decisionId: claim.decisionId },
								})
							).records;
							expect(record.proofStatus).toBe("conflict");
							expect(record.effect.brokerReceiptId).toBe("br_db");
							expect(record.effect.sideEffectOccurred).toBeNull();
							expect(record.evidenceRefs.brokerReceiptId).toBe("br_db");
							expect(record.effect.brokerOutcome).toBe(stored);
							if (
								[stored, reported].some(
									(v) => v === "expired" || v === "revoked",
								)
							) {
								expect(record.effect.status).toBe("unknown");
								expect(record.effect.sideEffectOccurred).toBeNull();
								expect(record.unknowns).toContain("effect_receipt_missing");
							}
						}
					}
					for (const corrupt of [
						"  ",
						'{"id":"br_1","outcome":"denied',
						'{"undispatched":true,"outcome":"completed"}',
						'{"id":"br_db","outcome":"completed","denied":true}',
						JSON.stringify({
							operation: publishOpId,
							outcome: "silent",
							denied: true,
						}),
					]) {
						await db`update commitment_effect set evidence=${corrupt} where operation_id=${publishOpId}`;
						for (const rec of [await fromLedger(), await inspectPolicy()]) {
							expect(rec.effect.sideEffectOccurred).toBeNull();
							expect(rec.proofStatus).not.toBe("verified");
						}
					}
					for (const invalid of [
						{},
						{ id: "br_db" },
						{ denied: true },
						{ id: "", operation: "publish", outcome: "completed" },
						{ id: "unknown", operation: "publish", outcome: "denied" },
						{ id: "bad//opaque", operation: "publish", outcome: "completed" },
						{ id: null, operation: publishOpId, outcome: "denied" },
						{ id: "brk_1", operation: "publish", outcome: "unsupported" },
						{ operation: publishOpId, outcome: "deferred_unknown" },
						{ operation: publishOpId, outcome: null },
					]) {
						await db`update commitment_effect set evidence=${JSON.stringify(invalid)} where operation_id=${publishOpId}`;
						for (const rec of [await fromLedger(), await inspectPolicy()]) {
							expect(rec.proofStatus).not.toBe("verified");
							expect(rec.effect.commitmentEffectObserved).toBeNull();
							expect(rec.effect.sideEffectOccurred).toBeNull();
							expect(rec.unknowns).toContain("effect_receipt_missing");
						}
					}
					await db`update commitment_effect set evidence=${JSON.stringify({ operation: publishOpId, outcome: "quiet" })} where operation_id=${publishOpId}`;
					const blocked = await fromLedger();
					expect(blocked.effect.deliveryOutcome).toBe("quiet");
					expect(blocked.effect.sideEffectOccurred).toBe(false);
					expect(blocked.evidenceRefs.deliveryReceiptId).toBeNull();
				} finally {
					await db`update commitment_effect set evidence=${saved.evidence} where operation_id=${publishOpId}`;
					await db`insert into worker_receipt(operation_id,evidence) values(${publishOpId},${secretCanaries[4]})`;
				}
				await db`insert into delivery_receipt(operation_id,goal,outcome) select ${publishOpId},goal,'silent' from commitment_task where id=${solo.taskId}`;
				for (const outcome of [
					"silent",
					"attention_pending",
					"limited",
					"rejected",
					"window",
					"quiet",
					"duplicate",
					"abandoned",
					"denied",
					"stale",
				]) {
					await db`update delivery_receipt set outcome=${outcome} where operation_id=${publishOpId}`;
					for (const row of [await inspectPolicy(), await fromLedger()]) {
						expect(row.proofStatus).toBe("conflict");
						expect(row.effect.sideEffectOccurred).toBeNull();
					}
				}
				await db`update delivery_receipt set outcome='silent' where operation_id=${publishOpId}`;

				await db`with saved as (insert into delivery_result(goal,goal_revision,fence,grant_revision,policy,evidence,artifact,judgment)
 select goal,1,gen_random_uuid(),'other_grant',revision,evidence,'synthetic','{}'::jsonb from delivery_policy returning id)
 update delivery_receipt set result=saved.id from saved where operation_id=${publishOpId}`;
				expect((await checkGrant()).proofStatus).toBe("conflict");
				expect((await fromLedger()).proofStatus).toBe("conflict");
				await db`update delivery_receipt set result=null where operation_id=${publishOpId}`;
				await db`update delivery_receipt set outcome='denied' where operation_id=${publishOpId}`;
				expect((await inspectPolicy()).proofStatus).toBe("conflict");
				expect((await fromLedger()).proofStatus).toBe("conflict");
				expect((await fromLedger()).effect.sideEffectOccurred).toBeNull();
				await db`alter table delivery_result rename to hidden_result`;
				try {
					const disputed = await inspectPolicy();
					expect(disputed.proofStatus).toBe("conflict");
					expect(disputed.effect.deliveryOutcome).toBe("denied");
				} finally {
					await db`alter table hidden_result rename to delivery_result`;
				}
				await db`update delivery_receipt set outcome='silent' where operation_id=${publishOpId}`;
				for (const outcome of ["expired", "revoked"]) {
					const evidence = JSON.stringify({ id: "broker_blocked", outcome });
					await db`update commitment_effect set evidence=${evidence} where operation_id=${publishOpId}`;
					const blocked = await inspectPolicy();
					expect((await fromLedger()).proofStatus).toBe("conflict");
					expect((await fromLedger()).effect.sideEffectOccurred).toBeNull();
					expect(blocked.proofStatus).toBe("conflict");
					expect(blocked.effect.sideEffectOccurred).toBeNull();
					expect(blocked.effect.status).toBe("unknown");
				}
				await db`update commitment_effect set evidence='{"undispatched":true,"denied":true}' where operation_id=${publishOpId}`;
				const disputed = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					decisionReceipts: [
						{
							...publication,
							surface: "capability_broker",
							effect: {
								...publication.effect,
								brokerOutcome: "completed",
								brokerReceiptId: "claimed_done",
							},
						},
					],
					filter: { decisionId: publication.decisionId },
				});
				expect(disputed.records[0].proofStatus).toBe("conflict");
				expect(disputed.records[0].effect.sideEffectOccurred).not.toBe(true);
				const fallback = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					filter: { operationId: publishOpId },
				});
				expect(fallback.records[0].versions.policyRevision).toBeNull();
				expect(fallback.records[0].unknowns).toContain(
					"policy_revision_unknown",
				);
				// Isolate a contradictory destination receipt from worker and grant conflicts.
				await db`delete from worker_receipt where operation_id=${publishOpId}`;
				expect((await fromLedger()).proofStatus).toBe("pending");
				await db`update commitment_effect set evidence=${JSON.stringify({ operation: publishOpId, outcome: "silent" })} where operation_id=${publishOpId}`;
				const quiet = await fromLedger();
				expect(quiet.proofStatus).toBe("pending");
				expect(quiet.effect.sideEffectOccurred).toBe(false);
				for (const brokerOutcome of ["expired", "revoked"] as const) {
					const claim = sanitizeDecisionReceipt({
						...publication,
						outcome: "unknown",
						approval: undefined,
						effect: { brokerOutcome, adapterInvoked: true },
					});
					const report = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						decisionReceipts: [claim],
						filter: { decisionId: claim.decisionId },
					});
					expect(report.records[0].proofStatus).toBe("conflict");
					expect(report.records[0].effect.sideEffectOccurred).toBeNull();
				}
				// A quiet destination cannot establish that a separate adapter never ran.
				for (const outcome of [null, "revoked", "expired", "failed"]) {
					const evidence = outcome
						? JSON.stringify({ id: "brk_1", operation: "publish", outcome })
						: null;
					await db`update commitment_effect set evidence=${evidence} where operation_id=${publishOpId}`;
					const uncertain = await fromLedger();
					if (outcome === "failed") {
						expect(uncertain.proofStatus).toBe("conflict");
						expect((await inspectPolicy()).proofStatus).toBe("conflict");
					}
					expect(uncertain.effect.sideEffectOccurred).toBeNull();
					expect(uncertain.effect.commitmentEffectObserved).toBeNull();
					expect(uncertain.unknowns).toContain("effect_receipt_missing");
				}

				for (const outcome of [
					"silent",
					"quiet",
					"denied",
					"window",
					"limited",
					"attention_pending",
					"abandoned",
					"stale",
					"rejected",
					"duplicate",
				]) {
					await db`update delivery_receipt set outcome=${outcome} where operation_id=${publishOpId}`;
					await db`update commitment_effect set evidence=${JSON.stringify({ operation: publishOpId, outcome })} where operation_id=${publishOpId}`;
					const gate = sanitizeDecisionReceipt({
						...publication,
						surface: "delivery_gate",
						outcome: "deny",
						reasonCode: "delivery_denied",
						effect: { adapterInvoked: null },
					});
					const result = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db,
						decisionReceipts: [gate],
						filter: { decisionId: gate.decisionId },
					});
					expect(result.records[0].effect.sideEffectOccurred).toBe(false);
					expect(result.records[0].effect.status).toBe("none");
				}
				await db`update commitment_effect set evidence='{"undispatched":true,"denied":true}' where operation_id=${publishOpId}`;
				await db`update delivery_result set grant_revision=${solo.direct.grantRevision} where evidence='event_1'`;
				await db`update delivery_receipt dr set outcome='accepted', result=res.id,
 evidence=res.evidence,link=gen_random_uuid(),channel='local'
 from delivery_result res where dr.goal=res.goal and res.evidence='event_1' and dr.operation_id=${publishOpId}`;
				// Even without billing, Delivery independently identifies the direct grant.
				await db.begin(async (tx) => {
					await tx`alter table billing_receipts rename to hidden_billing_receipts`;
					const report = await reconstructDecisionProvenance({
						scope: scopeSolo,
						db: tx as SQL,
						workerTraces: sparseCompanions.slice(0, 1),
						filter: { operationId: publishOpId },
					});
					expect(report.records[0].actor.sourceId).toBeNull();
					expect(report.records[0].actor.executionId).toBeNull();
					expect(report.records[0].approval.currentGrantRevision).toBe(
						solo.direct.grantRevision,
					);
					await tx`alter table hidden_billing_receipts rename to billing_receipts`;
				});
				const sparseGate = sanitizeDecisionReceipt({
					...publication,
					surface: "delivery_gate",
					versions: { ...publication.versions, policyRevision: null },
					approval: {
						...historical.approval,
						approvedGrantRevision: solo.direct.grantRevision,
						currentGrantRevision: solo.direct.grantRevision,
						approvedPolicyRevision: "old_policy",
					},
				});
				expect(sparseGate.approval.status).toBe("pending");
				expect(sanitizeDecisionReceipt(sparseGate)).toEqual(sparseGate);
				const gateReplay = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					decisionReceipts: [sparseGate],
					filter: { decisionId: sparseGate.decisionId },
				});
				expect(gateReplay.records[0].reasonCode).toBe(
					"approval_stale_policy_rotated",
				);
				expect(gateReplay.records[0].approval.status).toBe(
					"stale_after_revocation",
				);
				const contradictory = await fromLedger();
				expect(contradictory.outcome).toBe("deny");
				expect(contradictory.effect.deliveryOutcome).toBe("accepted");
				expect(contradictory.proofStatus).toBe("conflict");
				expect(contradictory.effect.sideEffectOccurred).toBeNull();
				await db`update commitment_effect set evidence='{"id":"brk_1","operation":"publish","outcome":"failed"}' where operation_id=${publishOpId}`;
				const failedClaim = sanitizeDecisionReceipt({
					...publication,
					surface: "capability_broker",
					outcome: "allow",
					reasonCode: "broker_failed",
					effect: {
						capability: "publish",
						brokerOutcome: "failed",
						brokerReceiptId: "brk_1",
					},
				});
				const failedReport = await reconstructDecisionProvenance({
					scope: scopeSolo,
					db,
					decisionReceipts: [failedClaim],
					filter: { decisionId: failedClaim.decisionId },
				});
				for (const rec of [
					failedReport.records[0],
					await fromLedger(),
					await inspectPolicy(),
				]) {
					expect(rec.effect.sideEffectOccurred).toBe(true);
					expect(rec.effect.deliveryOutcome).toBe("accepted");
					expect(rec.effect.status).toBe("verified");
					expect(rec.proofStatus).toBe("conflict");
				}
				await db`update commitment_effect set evidence='{"operation":"other_op","outcome":"quiet"}' where operation_id=${publishOpId}`;
				for (const rec of [await fromLedger(), await inspectPolicy()]) {
					expect(rec.proofStatus).toBe("conflict");
					expect(rec.effect.sideEffectOccurred).toBeNull();
					expect(rec.unknowns).toContain("effect_receipt_missing");
				}

				await db`update commitment_effect set evidence=${JSON.stringify({ operation: publishOpId, outcome: "accepted" })} where operation_id=${publishOpId}`;
				const accepted = await fromLedger();
				expect(accepted.outcome).toBe("allow");
				expect(accepted.reasonCode).toBe("delivery_accepted");
				expect(accepted.effect.sideEffectOccurred).toBe(true);
				expect(accepted.effect.commitmentEffectObserved).toBe(true);
				expect((await inspectPolicy()).effect.commitmentEffectObserved).toBe(
					true,
				);

				// 1. Conflicting broker receipt pairs cannot independently prove an effect,
				// while preserving sideEffectOccurred=true when an independent worker_receipt exists.
				await db.begin(async (tx) => {
					await tx`create temporary table commitment_effect on commit drop as select * from commitment_effect`;
					await tx`create temporary table worker_receipt on commit drop as select * from worker_receipt where operation_id <> ${publishOpId}`;
					await tx`create temporary table delivery_receipt on commit drop as select * from delivery_receipt where operation_id <> ${publishOpId}`;
					await tx`update commitment_effect set evidence=${JSON.stringify({ id: "br_db", operation: "publish", outcome: "completed" })} where operation_id=${publishOpId}`;
					for (const hostClaim of [
						{ brokerReceiptId: "br_host", brokerOutcome: "completed" as const },
						{ brokerReceiptId: "br_host", brokerOutcome: null },
						{ brokerReceiptId: "br_db", brokerOutcome: "failed" as const },
					]) {
						for (const outcome of ["allow", "deny"] as const) {
							const claim = sanitizeDecisionReceipt({
								...publication,
								surface: "capability_broker",
								outcome,
								effect: {
									capability: "publish",
									adapterInvoked: null,
									...hostClaim,
								},
							});
							const withoutWorker = (
								await reconstructDecisionProvenance({
									scope: scopeSolo,
									db: tx as SQL,
									decisionReceipts: [claim],
									filter: { decisionId: claim.decisionId },
								})
							).records[0];
							expect(withoutWorker.proofStatus).toBe("conflict");
							expect(withoutWorker.effect.status).toBe("unknown");
							expect(withoutWorker.effect.sideEffectOccurred).toBeNull();
						}
					}
					await tx`insert into worker_receipt(operation_id,evidence) values(${publishOpId},'worker_observed')`;
					for (const hostClaim of [
						{ brokerReceiptId: "br_host", brokerOutcome: "completed" as const },
						{ brokerReceiptId: "br_host", brokerOutcome: null },
						{ brokerReceiptId: "br_db", brokerOutcome: "failed" as const },
					]) {
						const claim = sanitizeDecisionReceipt({
							...publication,
							surface: "capability_broker",
							outcome: "allow",
							effect: {
								capability: "publish",
								adapterInvoked: null,
								...hostClaim,
							},
						});
						const withWorker = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								decisionReceipts: [claim],
								filter: { decisionId: claim.decisionId },
							})
						).records[0];
						expect(withWorker.proofStatus).toBe("conflict");
						expect(withWorker.effect.status).toBe("verified");
						expect(withWorker.effect.sideEffectOccurred).toBe(true);
						expect(withWorker.evidenceRefs.workerReceiptId).toBe(publishOpId);
					}
				});

				// 2. Monotonic deletion of uncertain commitment_effect rows across cases (a), (b), (c).
				await db.begin(async (tx) => {
					await tx`create temporary table commitment_effect on commit drop as select * from commitment_effect`;
					await tx`create temporary table worker_receipt on commit drop as select * from worker_receipt where operation_id <> ${publishOpId}`;
					await tx`create temporary table delivery_receipt on commit drop as select * from delivery_receipt where operation_id <> ${publishOpId}`;

					// (a) stale_approval_after_revocation + capability_broker + adapterInvoked=false + revoked
					const staleRevoked = sanitizeDecisionReceipt({
						...publication,
						surface: "capability_broker",
						outcome: "stale_approval_after_revocation",
						approval: { required: true, status: "stale_after_revocation" },
						effect: {
							capability: "publish",
							adapterInvoked: false,
							brokerReceiptId: "br_1",
							brokerOutcome: "revoked",
						},
					});
					await tx`update commitment_effect set evidence=${JSON.stringify({ id: "br_1", operation: "publish", outcome: "revoked" })} where operation_id=${publishOpId}`;
					const beforeA = (
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							decisionReceipts: [staleRevoked],
							filter: { decisionId: staleRevoked.decisionId },
						})
					).records[0];
					await tx`delete from commitment_effect where operation_id=${publishOpId}`;
					const afterA = (
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							decisionReceipts: [staleRevoked],
							filter: { decisionId: staleRevoked.decisionId },
						})
					).records[0];
					for (const rec of [beforeA, afterA]) {
						expect(rec.effect.status).toBe("unknown");
						expect(rec.effect.sideEffectOccurred).toBeNull();
						expect(rec.unknowns).toContain("effect_receipt_missing");
					}

					// (b) deny + adapterInvoked=false + silent delivery_receipt + host ('br_1', 'expired'|'revoked')
					await tx`insert into delivery_receipt(operation_id,goal,outcome) select ${publishOpId},goal,'silent' from commitment_task where id=${solo.taskId}`;
					for (const brokerOutcome of ["expired", "revoked"] as const) {
						await tx`insert into commitment_effect(operation_id,task,revision,capability,evidence) values(${publishOpId},${solo.taskId},1,'publish',${JSON.stringify({ id: "br_1", operation: "publish", outcome: brokerOutcome })})`;
						const denyUncertain = sanitizeDecisionReceipt({
							...publication,
							surface: "capability_broker",
							outcome: "deny",
							approval: undefined,
							effect: {
								capability: "publish",
								adapterInvoked: false,
								brokerReceiptId: "br_1",
								brokerOutcome,
							},
						});
						const beforeB = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								decisionReceipts: [denyUncertain],
								filter: { decisionId: denyUncertain.decisionId },
							})
						).records[0];
						await tx`delete from commitment_effect where operation_id=${publishOpId}`;
						const afterB = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								decisionReceipts: [denyUncertain],
								filter: { decisionId: denyUncertain.decisionId },
							})
						).records[0];
						for (const rec of [beforeB, afterB]) {
							expect(rec.effect.status).toBe("unknown");
							expect(rec.effect.sideEffectOccurred).toBeNull();
							expect(rec.unknowns).toContain("effect_receipt_missing");
						}
					}

					// (c) deny + adapterInvoked=false + silent/quiet deliveryOutcome + host ('br_1', null)
					await tx`insert into commitment_effect(operation_id,task,revision,capability,evidence) values(${publishOpId},${solo.taskId},1,'publish',${JSON.stringify({ id: "br_1" })})`;
					const rawPartial: DecisionReceiptInput = JSON.parse(
						JSON.stringify({
							...publication,
							surface: "capability_broker",
							outcome: "deny",
							approval: undefined,
							effect: {
								capability: "publish",
								adapterInvoked: false,
								brokerReceiptId: "br_1",
								brokerOutcome: "unsupported",
								deliveryOutcome: "quiet",
							},
						}),
					);
					const denyPartial = sanitizeDecisionReceipt(rawPartial);
					const beforeC = (
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							decisionReceipts: [denyPartial],
							filter: { decisionId: denyPartial.decisionId },
						})
					).records[0];
					await tx`delete from commitment_effect where operation_id=${publishOpId}`;
					const afterC = (
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							decisionReceipts: [denyPartial],
							filter: { decisionId: denyPartial.decisionId },
						})
					).records[0];
					for (const rec of [beforeC, afterC]) {
						expect(rec.effect.status).toBe("unknown");
						expect(rec.effect.sideEffectOccurred).toBeNull();
						expect(rec.unknowns).toContain("effect_receipt_missing");
					}
				});

				// 4. Partial commitment broker outcomes raise conflicts across policy,
				// delivery_receipt, and owner_decision dismissal while preserving worker_receipt.
				await db.begin(async (tx) => {
					await tx`create temporary table commitment_effect on commit drop as select * from commitment_effect`;
					await tx`create temporary table worker_receipt on commit drop as select * from worker_receipt where operation_id <> ${publishOpId}`;
					await tx`create temporary table delivery_receipt on commit drop as select * from delivery_receipt where operation_id <> ${publishOpId}`;
					await tx`insert into delivery_receipt(operation_id,goal,outcome) select ${publishOpId},goal,'denied' from commitment_task where id=${solo.taskId}`;

					for (const evidence of [
						JSON.stringify({ id: "bad//opaque", outcome: "completed" }),
						JSON.stringify({ outcome: "failed" }),
					]) {
						await tx`update commitment_effect set evidence=${evidence} where operation_id=${publishOpId}`;
						for (const outcome of [
							"deny",
							"refusal",
							"pending_approval",
						] as const) {
							const claim = sanitizeDecisionReceipt({
								...publication,
								outcome,
								approval:
									outcome === "deny"
										? undefined
										: {
												required: true,
												status: outcome === "refusal" ? "refused" : "pending",
											},
								effect: { capability: "publish", adapterInvoked: false },
							});
							const rec = (
								await reconstructDecisionProvenance({
									scope: scopeSolo,
									db: tx as SQL,
									decisionReceipts: [claim],
									filter: { decisionId: claim.decisionId },
								})
							).records[0];
							expect(rec.proofStatus).toBe("conflict");
							expect(rec.effect.status).toBe("unknown");
							expect(rec.effect.sideEffectOccurred).toBeNull();
						}
						const dbOnly = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								filter: { operationId: publishOpId },
							})
						).records[0];
						expect(dbOnly.proofStatus).toBe("conflict");
						expect(dbOnly.effect.status).toBe("unknown");
						expect(dbOnly.effect.sideEffectOccurred).toBeNull();
						expect(dbOnly.unknowns).toContain("broker_receipt_missing");

						await tx`delete from commitment_effect where operation_id=${refusalOpId}`;
						await tx`insert into commitment_effect(operation_id,task,revision,capability,evidence) values(${refusalOpId},${solo.taskId},1,'publish',${evidence})`;
						const refusalRecords = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								filter: { operationId: refusalOpId },
							})
						).records;
						const owner = must(
							refusalRecords.find((row) => row.surface === "owner_decision"),
						);
						const siblingEffect = must(
							refusalRecords.find((row) => row.surface !== "owner_decision"),
						);
						for (const rec of [owner, siblingEffect]) {
							expect(rec.proofStatus).toBe("conflict");
							expect(rec.effect.status).toBe("unknown");
							expect(rec.effect.sideEffectOccurred).toBeNull();
							expect(rec.unknowns).toContain("broker_receipt_missing");
						}
						const unknownDiscoveryClaim = sanitizeDecisionReceipt({
							...publication,
							operationId: refusalOpId,
							outcome: "unknown",
							approval: { required: false, status: "unknown" },
							effect: { capability: "publish", adapterInvoked: null },
						});
						const discoveryRec = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								decisionReceipts: [unknownDiscoveryClaim],
								filter: { decisionId: unknownDiscoveryClaim.decisionId },
							})
						).records[0];
						expect(discoveryRec.proofStatus).toBe("conflict");
						expect(discoveryRec.effect.status).toBe("unknown");
						expect(discoveryRec.effect.sideEffectOccurred).toBeNull();
						expect(discoveryRec.unknowns).toContain("broker_receipt_missing");
					}
					await tx`delete from delivery_receipt where operation_id=${publishOpId}`;
					// Partial broker 'failed' contradicts host-claimed delivery acceptance even
					// without corroborated DB execution, and partial broker attempts conflict
					// with an unmet approval requirement under outcome='unknown'.
					for (const evidence of [
						JSON.stringify({ id: "bad//opaque", outcome: "completed" }),
						JSON.stringify({ outcome: "failed" }),
					]) {
						await tx`update commitment_effect set evidence=${evidence} where operation_id=${publishOpId}`;
						const unmetApprovalClaim = sanitizeDecisionReceipt({
							...publication,
							outcome: "unknown",
							approval: { required: true, status: "pending" },
							effect: { capability: "publish", adapterInvoked: null },
						});
						const unmetRec = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								decisionReceipts: [unmetApprovalClaim],
								filter: { decisionId: unmetApprovalClaim.decisionId },
							})
						).records[0];
						expect(unmetRec.proofStatus).toBe("conflict");
						expect(unmetRec.effect.status).toBe("unknown");
						expect(unmetRec.effect.sideEffectOccurred).toBeNull();
						expect(unmetRec.unknowns).toContain("broker_receipt_missing");
					}
					await tx`update commitment_effect set evidence=${JSON.stringify({ outcome: "failed" })} where operation_id=${publishOpId}`;
					for (const outcome of ["allow", "unknown"] as const) {
						const claimedAcceptance = sanitizeDecisionReceipt({
							...publication,
							outcome,
							approval: undefined,
							effect: {
								capability: "publish",
								deliveryOutcome: "accepted",
								adapterInvoked: null,
							},
						});
						const acceptedRec = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								decisionReceipts: [claimedAcceptance],
								filter: { decisionId: claimedAcceptance.decisionId },
							})
						).records[0];
						expect(acceptedRec.proofStatus).toBe("conflict");
						expect(acceptedRec.effect.status).toBe("unknown");
						expect(acceptedRec.effect.sideEffectOccurred).toBeNull();
						expect(acceptedRec.unknowns).toContain("broker_receipt_missing");
					}
					await tx`insert into worker_receipt(operation_id,evidence) values(${publishOpId},'worker_observed')`;
					await tx`update commitment_effect set evidence=${JSON.stringify({ id: "bad//opaque", outcome: "completed" })} where operation_id=${publishOpId}`;
					const preserved = (
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							decisionReceipts: [publication],
							filter: { decisionId: publication.decisionId },
						})
					).records[0];
					expect(preserved.effect.status).toBe("verified");
					expect(preserved.effect.sideEffectOccurred).toBe(true);
					expect(preserved.evidenceRefs.workerReceiptId).toBe(publishOpId);
					expect(preserved.unknowns).toContain("broker_receipt_missing");

					await tx`update commitment_effect set evidence=${JSON.stringify({ outcome: "failed" })} where operation_id=${publishOpId}`;
					const partialFailedReceipt = (
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							decisionReceipts: [publication],
							filter: { decisionId: publication.decisionId },
						})
					).records[0];
					const partialFailedDbOnly = (
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							filter: { operationId: publishOpId },
						})
					).records[0];
					for (const rec of [partialFailedReceipt, partialFailedDbOnly]) {
						expect(rec.proofStatus).toBe("conflict");
						expect(rec.effect.status).toBe("verified");
						expect(rec.effect.sideEffectOccurred).toBe(true);
						expect(rec.evidenceRefs.workerReceiptId).toBe(publishOpId);
						expect(rec.unknowns).toContain("broker_receipt_missing");
					}
				});

				// 5. Destination receipt inconsistencies agree across receipt-backed,
				// DB-only effectsByOp, and DB-only owner_decision paths.
				await db.begin(async (tx) => {
					await tx`create temporary table commitment_effect on commit drop as select * from commitment_effect`;
					await tx`create temporary table worker_receipt on commit drop as select * from worker_receipt where operation_id <> ${publishOpId}`;
					await tx`create temporary table delivery_receipt on commit drop as select * from delivery_receipt where operation_id not in (${publishOpId}, ${refusalOpId})`;

					// (a) owner_decision with commitment_effect delivery 'quiet' + unsupported delivery_receipt
					await tx`delete from commitment_effect where operation_id=${refusalOpId}`;
					await tx`insert into commitment_effect(operation_id,task,revision,capability,evidence) values(${refusalOpId},${solo.taskId},1,'notify',${JSON.stringify({ operation: refusalOpId, outcome: "quiet" })})`;
					await tx`insert into delivery_receipt(operation_id,goal,outcome) select ${refusalOpId},goal,'unsupported_marker' from commitment_task where id=${solo.taskId}`;
					const ownerUnsupported = must(
						(
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								filter: { operationId: refusalOpId },
							})
						).records.find((row) => row.surface === "owner_decision"),
					);
					expect(ownerUnsupported.proofStatus).toBe("conflict");
					expect(ownerUnsupported.effect.status).toBe("unknown");
					expect(ownerUnsupported.effect.sideEffectOccurred).toBeNull();

					// (b) worker_receipt + commitment_effect delivery 'accepted' + unsupported delivery_receipt
					await tx`insert into worker_receipt(operation_id,evidence) values(${publishOpId},'worker_observed')`;
					await tx`update commitment_effect set evidence=${JSON.stringify({ operation: publishOpId, outcome: "accepted" })} where operation_id=${publishOpId}`;
					await tx`insert into delivery_receipt(operation_id,goal,outcome) select ${publishOpId},goal,'unsupported_marker' from commitment_task where id=${solo.taskId}`;
					const receiptBacked = (
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							decisionReceipts: [publication],
							filter: { decisionId: publication.decisionId },
						})
					).records[0];
					const dbOnlyEffects = (
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							filter: { operationId: publishOpId },
						})
					).records[0];
					for (const rec of [receiptBacked, dbOnlyEffects]) {
						expect(rec.proofStatus).toBe("conflict");
						expect(rec.effect.status).toBe("verified");
						expect(rec.effect.sideEffectOccurred).toBe(true);
						expect(rec.evidenceRefs.workerReceiptId).toBe(publishOpId);
					}

					// (c) commitment_effect delivery 'accepted' + absent delivery_receipt + capability_broker host 'completed'
					await tx`delete from worker_receipt where operation_id=${publishOpId}`;
					await tx`delete from delivery_receipt where operation_id=${publishOpId}`;
					const brokerClaim = sanitizeDecisionReceipt({
						...publication,
						surface: "capability_broker",
						outcome: "allow",
						effect: {
							capability: "publish",
							brokerReceiptId: "br_gate_unconfirmed",
							brokerOutcome: "completed",
						},
					});
					const unconfirmedGate = (
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							decisionReceipts: [brokerClaim],
							filter: { decisionId: brokerClaim.decisionId },
						})
					).records[0];
					expect(unconfirmedGate.effect.status).toBe("unknown");
					expect(unconfirmedGate.effect.sideEffectOccurred).toBeNull();
					expect(unconfirmedGate.unknowns).toContain("effect_receipt_missing");
				});

				// 6. Independent worker_receipt observations survive deleted commitment_effect,
				// uncorroborated host denials, and DB-only owner_decision reconstruction.
				await db.begin(async (tx) => {
					await tx`create temporary table commitment_effect on commit drop as select * from commitment_effect where operation_id not in (${publishOpId}, ${refusalOpId})`;
					await tx`create temporary table worker_receipt on commit drop as select * from worker_receipt where false`;
					await tx`create temporary table delivery_receipt on commit drop as select * from delivery_receipt where operation_id not in (${publishOpId}, ${refusalOpId})`;
					await tx`insert into worker_receipt(operation_id,evidence) values(${publishOpId},'worker_without_commitment'),(${refusalOpId},'worker_on_owner_decision')`;

					// (a) commitment_effect deleted, billing_receipts + worker_receipt present, deny host receipt
					const denyHost = sanitizeDecisionReceipt({
						...publication,
						outcome: "deny",
						approval: undefined,
						effect: {
							capability: "publish",
							adapterInvoked: false,
							deliveryOutcome: "quiet",
						},
					});
					const withDeletedEffect = (
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							decisionReceipts: [denyHost],
							filter: { decisionId: denyHost.decisionId },
						})
					).records[0];
					expect(withDeletedEffect.evidenceRefs.workerReceiptId).toBe(
						publishOpId,
					);
					expect(withDeletedEffect.effect.status).toBe("verified");
					expect(withDeletedEffect.effect.sideEffectOccurred).toBe(true);
					expect(withDeletedEffect.proofStatus).toBe("conflict");

					// (b) uncorroborated host brokerOutcome='denied'/'revoked' cannot erase worker_receipt
					for (const brokerOutcome of ["denied", "revoked"] as const) {
						const hostBrokerDeny = sanitizeDecisionReceipt({
							...publication,
							outcome: "deny",
							approval: undefined,
							effect: {
								capability: "publish",
								adapterInvoked: false,
								brokerOutcome,
							},
						});
						const preserved = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								decisionReceipts: [hostBrokerDeny],
								filter: { decisionId: hostBrokerDeny.decisionId },
							})
						).records[0];
						expect(preserved.evidenceRefs.workerReceiptId).toBe(publishOpId);
						expect(preserved.effect.status).toBe("verified");
						expect(preserved.effect.sideEffectOccurred).toBe(true);
						expect(preserved.proofStatus).toBe("conflict");
					}

					// (c) DB-only owner_decision surfaces workerReceiptId and sideEffectOccurred=true
					const ownerWithWorker = must(
						(
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								filter: { operationId: refusalOpId },
							})
						).records.find((row) => row.surface === "owner_decision"),
					);
					expect(ownerWithWorker.evidenceRefs.workerReceiptId).toBe(
						refusalOpId,
					);
					expect(ownerWithWorker.effect.status).toBe("verified");
					expect(ownerWithWorker.effect.sideEffectOccurred).toBe(true);
					expect(ownerWithWorker.proofStatus).toBe("conflict");

					// (d) DB-only owner_decision preserves worker_receipt and accepted delivery_receipt
					// even when commitment_effect carries a broker 'failed' outcome, matching effectsByOp.
					await tx`insert into commitment_effect(operation_id,task,revision,capability,evidence) values(${refusalOpId},${solo.taskId},1,'publish',${JSON.stringify({ id: "br_failed_owner", operation: "publish", outcome: "failed" })})`;
					const failedWithWorker = (
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							filter: { operationId: refusalOpId },
						})
					).records;
					const ownerFailedWorker = must(
						failedWithWorker.find((row) => row.surface === "owner_decision"),
					);
					const effectFailedWorker = must(
						failedWithWorker.find((row) => row.surface !== "owner_decision"),
					);
					for (const rec of [ownerFailedWorker, effectFailedWorker]) {
						expect(rec.proofStatus).toBe("conflict");
						expect(rec.effect.status).toBe("verified");
						expect(rec.effect.sideEffectOccurred).toBe(true);
						expect(rec.evidenceRefs.workerReceiptId).toBe(refusalOpId);
					}
					await tx`delete from worker_receipt where operation_id=${refusalOpId}`;
					await tx`insert into delivery_receipt(operation_id,goal,outcome) select ${refusalOpId},goal,'accepted' from commitment_task where id=${solo.taskId}`;
					const failedWithDelivery = (
						await reconstructDecisionProvenance({
							scope: scopeSolo,
							db: tx as SQL,
							filter: { operationId: refusalOpId },
						})
					).records;
					const ownerFailedDelivery = must(
						failedWithDelivery.find((row) => row.surface === "owner_decision"),
					);
					const effectFailedDelivery = must(
						failedWithDelivery.find((row) => row.surface !== "owner_decision"),
					);
					for (const rec of [ownerFailedDelivery, effectFailedDelivery]) {
						expect(rec.proofStatus).toBe("conflict");
						expect(rec.effect.status).toBe("verified");
						expect(rec.effect.sideEffectOccurred).toBe(true);
						expect(rec.evidenceRefs.deliveryReceiptId).toBe(refusalOpId);
					}
				});

				// 7. parseEvidenceClassification fails closed on whitespace, corrupt JSON,
				// and contradictory/extra-field JSON, and does not misclassify partial
				// broker objects omitting id as delivery invalidBinding discarding worker_receipt.
				await db.begin(async (tx) => {
					await tx`create temporary table commitment_effect on commit drop as select * from commitment_effect`;
					await tx`create temporary table worker_receipt on commit drop as select * from worker_receipt where operation_id <> ${publishOpId}`;
					await tx`create temporary table delivery_receipt on commit drop as select * from delivery_receipt where operation_id <> ${publishOpId}`;

					for (const malformed of [
						"   ",
						'{"id":"br_1","outcome":"denied',
						'{"undispatched":true',
						'{"undispatched":true,"id":"br_1","outcome":"completed"}',
						'{"id":"br_1","outcome":"completed","operation":123}',
						'["observed"]',
					]) {
						await tx`update commitment_effect set evidence=${malformed} where operation_id=${publishOpId}`;
						const dbOnly = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								filter: { operationId: publishOpId },
							})
						).records[0];
						expect(dbOnly.effect.commitmentEffectObserved).toBeNull();
						expect(dbOnly.effect.status).toBe("unknown");
						expect(dbOnly.effect.sideEffectOccurred).toBeNull();
						expect(dbOnly.effect.brokerReceiptId).toBeNull();
						expect(dbOnly.effect.brokerOutcome).toBeNull();
						expect(dbOnly.unknowns).toContain("effect_receipt_missing");

						const hostRec = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								decisionReceipts: [publication],
								filter: { decisionId: publication.decisionId },
							})
						).records[0];
						expect(hostRec.effect.commitmentEffectObserved).toBeNull();
						expect(hostRec.effect.sideEffectOccurred).toBeNull();
						expect(hostRec.effect.brokerReceiptId).toBeNull();
						expect(hostRec.unknowns).toContain("effect_receipt_missing");
					}

					// Partial broker objects omitting id ('denied', 'revoked', 'expired') must not
					// misclassify as delivery invalidBinding discarding worker_receipt, and must
					// raise proofStatus='conflict' against execution/allow across both receipt-backed
					// and DB-only effectsByOp paths.
					await tx`insert into worker_receipt(operation_id,evidence) values(${publishOpId},'worker_observed')`;
					for (const partialEvidence of [
						JSON.stringify({ operation: "publish", outcome: "denied" }),
						JSON.stringify({ outcome: "revoked" }),
						JSON.stringify({ outcome: "expired" }),
					]) {
						await tx`update commitment_effect set evidence=${partialEvidence} where operation_id=${publishOpId}`;
						const receiptRec = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								decisionReceipts: [publication],
								filter: { decisionId: publication.decisionId },
							})
						).records[0];
						const dbOnlyRec = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								filter: { operationId: publishOpId },
							})
						).records[0];
						for (const rec of [receiptRec, dbOnlyRec]) {
							expect(rec.effect.sideEffectOccurred).toBe(true);
							expect(rec.effect.status).toBe("verified");
							expect(rec.effect.commitmentEffectObserved).toBeNull();
							expect(rec.proofStatus).toBe("conflict");
							expect(rec.unknowns).toContain("effect_receipt_missing");
							expect(rec.unknowns).toContain("broker_receipt_missing");
						}
					}
					await tx`delete from worker_receipt where operation_id=${publishOpId}`;
					await tx`insert into delivery_receipt(operation_id,goal,outcome) select ${publishOpId},goal,'accepted' from commitment_task where id=${solo.taskId}`;
					for (const partialEvidence of [
						JSON.stringify({ operation: "publish", outcome: "denied" }),
						JSON.stringify({ outcome: "revoked" }),
						JSON.stringify({ outcome: "expired" }),
					]) {
						await tx`update commitment_effect set evidence=${partialEvidence} where operation_id=${publishOpId}`;
						const dbOnlyDelivery = (
							await reconstructDecisionProvenance({
								scope: scopeSolo,
								db: tx as SQL,
								filter: { operationId: publishOpId },
							})
						).records[0];
						expect(dbOnlyDelivery.effect.sideEffectOccurred).toBe(true);
						expect(dbOnlyDelivery.effect.status).toBe("verified");
						expect(dbOnlyDelivery.proofStatus).toBe("conflict");
						expect(dbOnlyDelivery.unknowns).toContain("broker_receipt_missing");
					}
				});
			} finally {
				rmSync(decisionDir, { recursive: true, force: true });
				rmSync(traceDir, { recursive: true, force: true });
			}
		});
	},
);

// ---------------------------------------------------------------------------
// 3. Real Local Runtime — Synthetic TEAM & Narrower Peer (Disposable Postgres)
// ---------------------------------------------------------------------------

describe.skipIf(!socket)(
	"PA-12/16 real local runtime: synthetic TEAM & narrower peer decision provenance",
	() => {
		const database = `prov_team_${crypto.randomUUID().replaceAll("-", "")}`;
		const sqlOptions = {
			path: socket ?? "",
			username: "synthetic",
			port,
			database,
		};
		let admin: SQL;
		let db: SQL;

		beforeAll(async () => {
			admin = new SQL({ ...sqlOptions, database: "postgres" });
			await admin`create database ${admin(database)}`.simple();
			db = new SQL(sqlOptions);
			for (const path of [
				"identity/migrations/001_identity.sql",
				"billing/migrations/002_billing.sql",
				"commitments/goals/migrations/005_goals.sql",
				"observability/migrations/006_observability.sql",
				"commitments/events/migrations/007_events.sql",
				"commitments/goals/migrations/008_event_order.sql",
				"agents/migrations/011_agents.sql",
				"agents/migrations/014_agent_limits.sql",
				"delivery/migrations/015_delivery.sql",
				"agents/migrations/016_handoffs.sql",
			]) {
				await db.file(`${import.meta.dir}/../${path}`);
			}
			await db.file(
				`${import.meta.dir}/../../apps/worker/migrations/012_worker.sql`,
			);

			await db
				.unsafe(`
					insert into "user"(id,name,email,"emailVerified") values('owner_team','Owner Team','team@example.test',true);
					insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('sess_team',now()+interval '1 day','team_tok',now(),'owner_team');
					insert into identity_person(person_id,work,initiative,notify) values('owner_team',true,true,true);
					insert into identity_workspace(workspace_id,work,initiative,notify) values('space_team',true,true,true);
					insert into identity_member(person_id,workspace_id,role) values('owner_team','space_team','owner');
					insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,notify,expires_at)
						values('owner_team','space_team','goal_team',true,true,true,now()+interval '1 day');
					insert into agent_identity(person_id,name,responsibility,initiative)
						values('owner_team','Scout','Narrow research',true);
				`)
				.simple();
		});

		afterAll(async () => {
			await db.close();
			await admin`drop database ${admin(database)}`.simple();
			await admin.close();
		});

		test("narrower peer allow, narrower peer deny, peer refusal (work.declined), agent scope isolation & fresh-process reopen", async () => {
			const decisionDir = mkdtempSync(join(tmpdir(), "mirla-team-dec-"));
			const traceDir = mkdtempSync(join(tmpdir(), "mirla-team-trace-"));
			const teamCanaries = [
				"TEAM_SECRET_ROOT_PRIVATE_CONTEXT",
				"TEAM_SECRET_PEER_INPUT_PAYLOAD",
				"TEAM_SECRET_PEER_THOUGHTS",
			];

			try {
				async function actor(name: string): Promise<Execution> {
					const [e] = await db<Execution[]>`
						insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
						select person_id,workspace_id,goal_id,revision,'sess_team' from identity_authority
						where person_id='owner_team' and workspace_id='space_team' and goal_id='goal_team'
						returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"
					`;
					const [a] = await db<{ agentId: string; agentRevision: string }[]>`
						insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
						select ${e.executionId},person_id,agent_id,revision from agent_identity
						where person_id='owner_team' and name=${name}
						returning agent_id as "agentId",agent_revision as "agentRevision"
					`;
					return { ...a, ...e };
				}

				const root = await actor("Mirla");
				const peer = await actor("Scout");
				const billing = new Billing(db);
				await billing.setLimit("workspace", "space_team", "tokens", 200);
				await billing.setLimit("person", "owner_team", "tokens", 200);

				const goals = new Goals(db);
				const artifactVersion = crypto.randomUUID();
				const rootTaskId = await goals.create(
					root,
					{
						outcome: teamCanaries[0],
						success: "Verified peer delegation provenance",
						stop: "Two peer branches",
						audience: "owner",
						inputs: { report: artifactVersion },
						capabilities: [
							"compute",
							"initiative",
							"notify",
							...handoffOperations,
						],
					},
					new Date(Date.now() + 300_000),
					"tokens",
					100,
				);
				await db`insert into commitment_artifact(version,goal,resource,artifact,current,conflict)
					select ${artifactVersion},goal,'report','Synthetic peer report',true,false
					from commitment_task where id=${rootTaskId}`;

				const decisionSink = createDecisionReceiptSink({
					enabled: true,
					service: "mirla-team-test",
					sink: { kind: "fs", dir: decisionDir, maxFiles: 7 },
				});
				const traceSink = createLocalTraceSink({
					enabled: true,
					service: "mirla-team-worker",
					sink: { kind: "fs", dir: traceDir, maxFiles: 7 },
				});

				// Root delegates TWO narrower branches to Scout via real createWorker + agents.delegate!
				let rootStep = 0;
				const rootHost = {
					db,
					clock: () => new Date(),
					key: () => key,
					targets: [peer],
					leaseMs: 60_000,
					observability: traceSink,
					start() {
						return {
							profile: "local-synthetic-root",
							identity: {
								async recheck(scope: Execution) {
									const a = await db.begin((tx) => pin(tx, scope, true));
									return {
										...a,
										work: true,
										paused: false,
										state: "active" as const,
										role: "owner" as const,
										expiresAt: a.mandateExpiresAt,
									};
								},
							},
							model: {
								profile: "local-synthetic-root",
								levels: new Map([["default", 10]]),
								async *stream(
									_ctx: Context,
									dispatch: { guard: () => Promise<void> },
								) {
									await dispatch.guard();
									rootStep++;
									yield teamCanaries[0];
									if (rootStep === 1) {
										return {
											actual: 2,
											decision: {
												kind: "call" as const,
												name: "agents.delegate",
												input: JSON.stringify({
													requestId: "branch_allow",
													outcome: "Narrow research slice",
													stop: "One completion",
													share: 40,
													inputs: { report: artifactVersion },
													recipient: peer.agentId,
												}),
											},
										};
									}
									if (rootStep === 2) {
										return {
											actual: 2,
											decision: {
												kind: "call" as const,
												name: "agents.delegate",
												input: JSON.stringify({
													requestId: "branch_decline",
													outcome: "Narrow declined slice",
													stop: "One decline",
													share: 30,
													inputs: {},
													recipient: peer.agentId,
												}),
											},
										};
									}
									return {
										actual: 1,
										decision: {
											kind: "yield" as const,
											question: "Waiting for peer",
										},
									};
								},
							},
							policy: async () => "allow" as const,
							lookup: async () => null,
							delivery: {
								maximum: 5,
								async run(
									_text: string,
									dispatch: { guard: () => Promise<void> },
								) {
									await dispatch.guard();
									return { actual: 1, evidence: "synthetic-root-delivery" };
								},
							},
							tools: new Map<string, () => EveTool>(),
						};
					},
				};
				const rootDispatch = await createWorker(rootHost, root).dispatch(
					new AbortController().signal,
					"request",
				);
				expect(rootDispatch.status).toBe("waiting");

				const delegatedEvents = await db<
					{ id: string; branch: string; revision: number; request_id: string }[]
				>`
					select id::text as id, branch::text as branch, revision, request_id
					from agent_event
					where cause is null
					order by request_id
				`;
				expect(delegatedEvents).toHaveLength(2);
				const allowBranch = must(
					delegatedEvents.find((e) => e.request_id === "branch_allow"),
					"allow branch event",
				);
				const declineBranch = must(
					delegatedEvents.find((e) => e.request_id === "branch_decline"),
					"decline branch event",
				);

				// Root records a private root-only decision (MUST NOT leak when querying peer's scope!)
				const rootHook = createWorkerDecisionHook(decisionSink, {
					execution: root,
					rootAgentId: root.agentId,
					role: "primary",
					narrowerThanRoot: false,
					taskId: rootTaskId,
					policyId: "policy_team_root",
					policyRevision: "prev_team_root_1",
					trigger: {
						mode: "request",
						turnTrigger: "request",
						claimReason: "request",
					},
				});
				const rootPrivateOpId = `op_root_private_${crypto.randomUUID().slice(0, 8)}`;
				await rootHook.recordPolicyDecision({
					operationId: rootPrivateOpId,
					capability: "notify",
					destinationRef: "dest_root_private_channel",
					verdict: "deny",
					reasonCode: "policy_denied",
					adapterInvoked: false,
				});

				const [roster] = await db<
					{ revision: string }[]
				>`select revision::text from agent_roster where person_id=${peer.personId}`;
				const peerHook = createWorkerDecisionHook(decisionSink, {
					rosterRevision: roster.revision,
					execution: peer,
					rootAgentId: root.agentId,
					role: "peer",
					taskId: allowBranch.branch,
					parentTaskId: rootTaskId,
					policyId: "policy_team_narrower_peer",
					policyRevision: "prev_team_peer_1",
					trigger: {
						mode: "branch",
						turnTrigger: "request",
						claimReason: "branch",
					},
					resource: "tokens",
				});

				const peerDeniedOpId = `op_peer_notify_denied_${crypto.randomUUID().slice(0, 8)}`;
				let peerDeliveries = 0;
				let peerStep = 0;

				// 1) Run real narrower peer branch 1: attempts host notify (DENIED by real runtime!)
				//    then calls narrow allowed capability agents.message(work.completed)!
				const branchOutcome = await runBranch(
					{
						db,
						clock: () => new Date(),
						key: () => key,
						leaseMs: 60_000,
						observability: traceSink,
						start() {
							return {
								profile: "local-synthetic-peer",
								identity: {
									async recheck(scope) {
										const a = await db.begin((tx) => pin(tx, scope, true));
										return {
											...a,
											work: true,
											paused: false,
											state: "active",
											role: "owner",
											expiresAt: a.mandateExpiresAt,
										};
									},
								},
								model: {
									profile: "local-synthetic-peer",
									levels: new Map([["default", 4]]),
									async *stream(ctx: Context, dispatch) {
										await dispatch.guard();
										peerStep++;
										yield teamCanaries[2];
										if (peerStep === 1) {
											// Prove narrower peer only received narrow capabilities (never notify)
											expect(ctx.capabilities).toEqual(["agents.message"]);
											// Attempt host delivery answer -> real runtime MUST deny notify!
											return {
												actual: 2,
												decision: {
													kind: "answer",
													text: teamCanaries[1],
												},
											};
										}
										if (peerStep === 2) {
											// Record the real runtime's denial of host delivery for the narrower peer
											expect(ctx.recent.join(" ")).toContain("Denied: notify");
											await peerHook.recordPolicyDecision({
												operationId: peerDeniedOpId,
												capability: "notify",
												destinationRef: "dest_owner_channel",
												verdict: "deny",
												reasonCode: "narrower_peer_scope_denied",
												adapterInvoked: false,
											});
											return {
												actual: 2,
												decision: {
													kind: "call",
													name: "agents.message",
													input: JSON.stringify({
														kind: "work.completed",
														cause: allowBranch.id,
														requestId: "done_allow",
														resource: "report",
														version: artifactVersion,
													}),
												},
											};
										}
										return {
											actual: 1,
											decision: { kind: "yield", question: "Completed" },
										};
									},
								},
								policy: async () => "allow",
								lookup: async () => null,
								delivery: {
									maximum: 5,
									async run(_text, dispatch) {
										await dispatch.guard();
										peerDeliveries++;
										return { actual: 1, evidence: "must-never-deliver" };
									},
								},
								tools: new Map<string, () => EveTool>(),
							};
						},
					},
					peer,
					allowBranch.branch,
					allowBranch.revision,
					new AbortController().signal,
				);
				expect(branchOutcome).toBe("complete");
				expect(peerDeliveries).toBe(0);

				// Locate the real commitment_effect operation_id created by peer's agents.message!
				const [peerEffect] = await db<{ operation_id: string }[]>`
					select operation_id
					from commitment_effect
					where task = ${allowBranch.branch}
					  and capability = 'agents.message'
				`;
				const peerAllowedOpId = must(
					peerEffect?.operation_id,
					"peer allowed operation_id",
				);
				await peerHook.recordPolicyDecision({
					operationId: peerAllowedOpId,
					capability: "agents.message",
					verdict: "allow",
					reasonCode: "narrower_peer_capability_allowed",
					adapterInvoked: true,
				});

				// 2) Run real narrower peer branch 2: peer explicitly declines via real agents.message(work.declined)!
				const declineOutcome = await runBranch(
					{
						db,
						clock: () => new Date(),
						key: () => key,
						leaseMs: 60_000,
						observability: traceSink,
						start() {
							return {
								profile: "local-synthetic-peer",
								identity: {
									async recheck(scope) {
										const a = await db.begin((tx) => pin(tx, scope, true));
										return {
											...a,
											work: true,
											paused: false,
											state: "active",
											role: "owner",
											expiresAt: a.mandateExpiresAt,
										};
									},
								},
								model: {
									profile: "local-synthetic-peer",
									levels: new Map([["default", 10]]),
									async *stream(_ctx: Context, dispatch) {
										await dispatch.guard();
										yield teamCanaries[2];
										return {
											actual: 2,
											decision: {
												kind: "call",
												name: "agents.message",
												input: JSON.stringify({
													kind: "work.declined",
													cause: declineBranch.id,
													requestId: "declined_by_peer",
													gap: "Out of narrower mandate",
												}),
											},
										};
									},
								},
								policy: async () => "allow",
								lookup: async () => null,
								delivery: {
									maximum: 5,
									async run(_text, dispatch) {
										await dispatch.guard();
										return { actual: 1, evidence: "must-never-deliver" };
									},
								},
								tools: new Map<string, () => EveTool>(),
							};
						},
					},
					peer,
					declineBranch.branch,
					declineBranch.revision,
					new AbortController().signal,
				);
				expect(declineOutcome).toBe("declined");

				// Reopen TEAM receipts + Postgres cold in a fresh Bun process!
				const teamScope = {
					personId: "owner_team",
					workspaceId: "space_team",
					goalId: "goal_team",
				};
				const childCode = `
import { SQL } from "bun";
import {
	assertDecisionProvenanceRedacted,
	reconstructDecisionProvenance,
} from ${JSON.stringify(resolve(import.meta.dir, "decision-provenance.ts"))};

const db = new SQL({
	path: process.env.MIRLA_TEST_SOCKET,
	username: "synthetic",
	port: ${port},
	database: ${JSON.stringify(database)},
});
try {
	const fullTeamReport = await reconstructDecisionProvenance({
		scope: ${JSON.stringify(teamScope)},
		db,
		decisionDir: ${JSON.stringify(decisionDir)},
		traceDir: ${JSON.stringify(traceDir)},
	});
	const peerOnlyReport = await reconstructDecisionProvenance({
		scope: ${JSON.stringify(teamScope)},
		db,
		decisionDir: ${JSON.stringify(decisionDir)},
		traceDir: ${JSON.stringify(traceDir)},
		filter: { agentId: ${JSON.stringify(peer.agentId)} },
	});
	const redaction = assertDecisionProvenanceRedacted(
		{ fullTeamReport, peerOnlyReport },
		${JSON.stringify(teamCanaries)},
	);
	console.log(JSON.stringify({ fullTeamReport, peerOnlyReport, redaction }));
} finally {
	await db.close();
}
`;
				const proc = Bun.spawn(
					[process.execPath, "--no-env-file", "-e", childCode],
					{
						env: {
							PATH: process.env.PATH ?? "",
							MIRLA_TEST_SOCKET: must(socket, "MIRLA_TEST_SOCKET"),
						},
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				expect(exitCode, stderr).toBe(0);
				const reopened = JSON.parse(stdout) as {
					fullTeamReport: Awaited<
						ReturnType<typeof reconstructDecisionProvenance>
					>;
					peerOnlyReport: Awaited<
						ReturnType<typeof reconstructDecisionProvenance>
					>;
					redaction: { ok: boolean; violations: string[] };
				};

				expect(reopened.redaction).toEqual({ ok: true, violations: [] });
				for (const canary of teamCanaries) {
					expect(stdout).not.toContain(canary);
				}

				// Verify narrower peer ALLOW record reconstructed with full team attribution
				const peerAllow = must(
					reopened.peerOnlyReport.records.find(
						(r) => r.operationId === peerAllowedOpId,
					),
					"peer allow provenance record",
				);
				expect(peerAllow.outcome).toBe("allow");
				expect(peerAllow.reasonCode).toBe("narrower_peer_capability_allowed");
				expect(peerAllow.actor.agentId).toBe(
					must(peer.agentId, "peer.agentId"),
				);
				expect(peerAllow.actor.rootAgentId).toBe(
					must(root.agentId, "root.agentId"),
				);
				expect(peerAllow.actor.narrowerThanRoot).toBe(true);
				expect(peerAllow.actor.role).toBe("peer");
				expect(peerAllow.actor.parentTaskId).toBe(rootTaskId);
				expect(peerAllow.versions.rosterRevision).toBe(roster.revision);
				expect(peerAllow.cost.status).toBe("known");
				expect(peerAllow.cost.spent).toBe(0);
				expect(peerAllow.cost.ledgerState).toBe("settled");
				expect(peerAllow.effect.status).toBe("verified");
				expect(peerAllow.proofStatus).toBe("verified");
				const original = must(
					(await decisionSink.read({ scope: teamScope })).find(
						(row) => row.operationId === peerAllowedOpId,
					),
				);
				for (const patch of [
					{ agentId: root.agentId ?? null },
					{ taskId: rootTaskId },
				]) {
					const altered = {
						...original,
						actor: { ...original.actor, ...patch },
					};
					const filtered = await reconstructDecisionProvenance({
						scope: teamScope,
						db,
						decisionReceipts: [altered],
						filter: {
							agentId: peer.agentId,
							taskId: allowBranch.branch,
							operationId: peerAllowedOpId,
						},
					});
					expect(filtered.summary.conflictCount).toBe(1);
					expect(filtered.records[0].actor.agentId).toBe(must(peer.agentId));
					expect(filtered.records[0].actor.taskId).toBe(allowBranch.branch);
				}
				const lineageChanges = [
					{ role: "primary" as const },
					{ narrowerThanRoot: false },
					{ executionId: root.executionId },
					{ agentRevision: "other_revision" },
					{ executionId: "other_execution" },
					{ fence: "other_fence" },
				];
				for (const patch of lineageChanges) {
					const altered = {
						...original,
						actor: { ...original.actor, ...patch },
					};
					const inspect = async (withTrace: boolean) =>
						(
							await reconstructDecisionProvenance({
								scope: teamScope,
								db,
								decisionReceipts: [altered],
								traceDir: withTrace ? traceDir : undefined,
								filter: { decisionId: original.decisionId },
							})
						).records[0];
					const unsupported =
						patch.executionId === "other_execution" ||
						patch.fence !== undefined;
					const dbOnly = await inspect(false);
					expect(dbOnly.proofStatus).toBe(unsupported ? "pending" : "conflict");
					if (unsupported) expect(dbOnly.unknowns).toContain("actor_unknown");
					expect((await inspect(true)).proofStatus).toBe("conflict");
				}
				const claims = [
					{
						...original,
						actor: { ...original.actor, agentId: root.agentId ?? null },
					},
					{
						...original,
						effect: { ...original.effect, capability: "delivery.send" },
					},
					{
						...original,
						versions: {
							...original.versions,
							grantRevision: "different_grant",
						},
					},
				];
				const replay = (
					decisionReceipts: (typeof original)[],
					includeDisk = false,
				) =>
					reconstructDecisionProvenance({
						scope: teamScope,
						db,
						decisionReceipts,
						decisionDir: includeDisk ? decisionDir : undefined,
						filter: { decisionId: original.decisionId },
					});
				for (const rows of [[original], [original, original]]) {
					const report = await replay(rows);
					expect(report.records.map((r) => r.proofStatus)).toEqual([
						"verified",
					]);
				}
				for (const claim of claims) {
					expect(
						(await replay([claim])).records.map((r) => r.proofStatus),
					).toEqual(["conflict"]);
				}
				const missing = await replay([
					{ ...original, operationId: "op_without_matching_evidence" },
				]);
				expect(missing.records[0].proofStatus).toBe("pending");
				expect(missing.records[0].cost.spent).toBeNull();
				expect(missing.records[0].effect.sideEffectOccurred).toBeNull();
				const missingMeteredDeny = await replay([
					{
						...original,
						operationId: "op_missing_metered",
						outcome: "deny",
						effect: { ...original.effect, adapterInvoked: false },
					},
				]);
				expect(missingMeteredDeny.records[0].cost.status).toBe("unknown");
				expect(missingMeteredDeny.records[0].proofStatus).toBe("pending");
				const changedReason = {
					...original,
					reasonCode: "policy_allowed" as const,
				};
				for (const report of [
					await replay([original, changedReason]),
					await replay([changedReason, original]),
					await replay([changedReason, changedReason], true),
				]) {
					expect(report.records.map((r) => r.proofStatus)).toEqual([
						"conflict",
						"conflict",
					]);
				}

				// Red control: a forged "deny" receipt pointing at the real executed operation MUST surface proofStatus "conflict"
				const conflictReport = await reconstructDecisionProvenance({
					scope: teamScope,
					db,
					decisionReceipts: [
						sanitizeDecisionReceipt({
							decisionId: "dec_red_control_conflict",
							operationId: peerAllowedOpId,
							surface: "peer_delegation",
							outcome: "deny",
							reasonCode: "narrower_peer_scope_denied",
							scope: teamScope,
							actor: {
								agentId: peer.agentId,
								rootAgentId: root.agentId,
								role: "peer",
								narrowerThanRoot: true,
							},
							effect: { capability: "agents.message", adapterInvoked: false },
						}),
					],
					filter: { decisionId: "dec_red_control_conflict" },
				});
				expect(conflictReport.records).toHaveLength(1);
				expect(conflictReport.records[0].proofStatus).toBe("conflict");
				expect(conflictReport.records[0].effect.sideEffectOccurred).toBe(true);

				// Verify narrower peer DENY record
				const peerDeny = must(
					reopened.peerOnlyReport.records.find(
						(r) => r.operationId === peerDeniedOpId,
					),
					"peer deny provenance record",
				);
				expect(peerDeny.outcome).toBe("deny");
				expect(peerDeny.reasonCode).toBe("narrower_peer_scope_denied");
				expect(peerDeny.actor.narrowerThanRoot).toBe(true);
				expect(peerDeny.effect.status).toBe("none");
				expect(peerDeny.effect.sideEffectOccurred).toBe(false);
				// The host recorded the denial, but no operation trace binds it to this peer.
				expect(peerDeny.proofStatus).toBe("pending");
				expect(peerDeny.unknowns).toContain("actor_unknown");

				// Verify DB agent_event work.declined refusal reconstructed
				const peerDecline = must(
					reopened.peerOnlyReport.records.find(
						(r) =>
							r.outcome === "refusal" &&
							r.reasonCode === "narrower_peer_delegation_declined",
					),
					"peer decline refusal record",
				);
				expect(peerDecline.actor.agentId).toBe(
					must(peer.agentId, "peer.agentId"),
				);
				expect(peerDecline.evidenceRefs.agentEventId).not.toBeNull();

				expect(peerDecline.recordedAt).toBeNull();
				expect(peerDecline.versions.goalRevision).toBeNull();
				expect(peerDecline.unknowns).toContain("grant_revision_unknown");
				expect(peerDecline.unknowns).toContain("approver_unverified");
				expect(peerDecline.effect.sideEffectOccurred).toBeNull();
				expect(peerDecline.effect.commitmentEffectObserved).toBeNull();
				expect(peerDecline.cost.spent).toBeNull();
				expect(peerDecline.unknowns).toContain("cost_unverified");
				await db.begin(async (tx) => {
					const branch = must(peerDecline.actor.taskId);
					const [foreign] =
						await tx`insert into commitment_goal(person_id,workspace_id,goal_id,mandate,deadline,resource,ceiling) select person_id,workspace_id,'foreign_goal',mandate,deadline,resource,ceiling from commitment_goal where id=(select goal from commitment_task where id=${rootTaskId}) returning id`;
					await tx`update commitment_task set goal=${foreign.id} where id=${branch}`;
					const report = await reconstructDecisionProvenance({
						scope: teamScope,
						db: tx as SQL,
					});
					const outside = must(
						report.records.find(
							(row) =>
								row.evidenceRefs.agentEventId ===
								peerDecline.evidenceRefs.agentEventId,
						),
					);
					expect(outside.proofStatus).toBe("conflict");
					expect(outside.actor.taskId).toBeNull();
					expect(outside.effect.sideEffectOccurred).toBeNull();
					expect(outside.effect.commitmentEffectObserved).toBeNull();
					await tx`update commitment_task set goal=(select goal from commitment_task where id=${rootTaskId}) where id=${branch}`;
					await tx`delete from commitment_goal where id=${foreign.id}`;
				});
				const joint = await reconstructDecisionProvenance({
					scope: teamScope,
					db,
					decisionReceipts: [
						sanitizeDecisionReceipt({
							...peerDecline,
							decisionId: "decline_from_host",
							actor: {
								...peerDecline.actor,
								executionId: peer.executionId,
								agentRevision: peer.agentRevision,
							},
							approval: peerDecline.approval,
							recordedAt: "2032-03-05T12:00:00.000Z",
						}),
					],
				});
				expect(
					joint.records
						.filter(
							(r) =>
								r.evidenceRefs.agentEventId ===
								peerDecline.evidenceRefs.agentEventId,
						)
						.map((r) => r.decisionId),
				).toEqual(["decline_from_host"]);
				const eventOnly = must(
					joint.records.find((row) => row.decisionId === "decline_from_host"),
				);
				expect(eventOnly.actor.agentId).toBe(peerDecline.actor.agentId);
				expect(eventOnly.actor.executionId).toBeNull();
				expect(eventOnly.actor.agentRevision).toBeNull();
				expect(eventOnly.unknowns).toContain("actor_unknown");
				const denied = must(
					(await decisionSink.read({ scope: teamScope })).find(
						(row) => row.operationId === peerDeniedOpId,
					),
				);
				const contradictory = await reconstructDecisionProvenance({
					scope: teamScope,
					db,
					decisionReceipts: [
						{
							...denied,
							effect: { ...denied.effect, deliveryOutcome: "accepted" },
						},
					],
					filter: { decisionId: denied.decisionId },
				});
				expect(contradictory.records[0].proofStatus).toBe("conflict");
				expect(contradictory.records[0].effect.sideEffectOccurred).toBeNull();
				const disputedEvent = await reconstructDecisionProvenance({
					filter: {
						agentId: must(peerDecline.actor.agentId),
						taskId: must(peerDecline.actor.taskId),
					},
					scope: teamScope,
					db,
					decisionReceipts: [
						sanitizeDecisionReceipt({
							...peerDecline,
							decisionId: "disputed_event",
							actor: { ...peerDecline.actor, taskId: rootTaskId },
							recordedAt: "2032-03-05T12:00:00.000Z",
						}),
					],
				});
				expect(
					disputedEvent.records
						.filter(
							(row) =>
								row.evidenceRefs.agentEventId ===
								peerDecline.evidenceRefs.agentEventId,
						)
						.map((row) => [row.decisionId, row.proofStatus]),
				).toEqual([["disputed_event", "conflict"]]);
				const omittedActor = await reconstructDecisionProvenance({
					scope: teamScope,
					db,
					decisionReceipts: [
						sanitizeDecisionReceipt({
							...peerDecline,
							decisionId: "omitted_actor",
							actor: {},
							recordedAt: "2032-03-05T12:00:00.000Z",
						}),
					],
					filter: {
						agentId: must(peerDecline.actor.agentId),
						taskId: must(peerDecline.actor.taskId),
						decisionId: "omitted_actor",
					},
				});
				expect(omittedActor.records[0].actor.parentTaskId).toBe(
					peerDecline.actor.parentTaskId,
				);
				expect(omittedActor.records[0].proofStatus).toBe("pending");
				await db.begin(async (tx) => {
					await tx`update commitment_task set parent=${allowBranch.branch} where id=${must(peerDecline.actor.taskId)}`;
					const mismatch = await reconstructDecisionProvenance({
						scope: teamScope,
						db: tx as SQL,
						decisionReceipts: [
							sanitizeDecisionReceipt({
								...peerDecline,
								decisionId: "sparse_event",
								actor: {},
								recordedAt: "2032-03-05T12:00:00.000Z",
							}),
						],
						filter: { decisionId: "sparse_event" },
					});
					expect(mismatch.records[0].proofStatus).toBe("conflict");
					await tx`update commitment_task set parent=${rootTaskId} where id=${must(peerDecline.actor.taskId)}`;
				});
				const inspectDenied = (actor: typeof denied.actor, agentId?: string) =>
					reconstructDecisionProvenance({
						scope: teamScope,
						db,
						decisionReceipts: [{ ...denied, actor }],
						filter: { decisionId: denied.decisionId, agentId },
					});
				for (const actor of [
					denied.actor,
					{
						...denied.actor,
						executionId: root.executionId,
						agentId: must(root.agentId),
						agentRevision: null,
						taskId: rootTaskId,
						parentTaskId: null,
						role: "primary" as const,
						narrowerThanRoot: false,
					},
				]) {
					const unbound = (await inspectDenied(actor)).records[0];
					expect(unbound.proofStatus).toBe("pending");
					expect(unbound.unknowns).toContain("actor_unknown");
				}
				const swapped = { ...denied.actor, agentId: root.agentId ?? null };
				for (const change of [
					{ role: "primary" as const },
					{ narrowerThanRoot: false },
					{ taskId: rootTaskId },
				]) {
					expect(
						(await inspectDenied({ ...denied.actor, ...change })).records[0]
							.proofStatus,
					).toBe("conflict");
				}
				const peerTrace = must(
					(await readLocalTraces({ dir: traceDir })).find(
						(trace) => trace.lineage.taskId === allowBranch.branch,
					),
				);
				for (const parentTaskId of [rootTaskId, "wrong_parent"]) {
					const operationId = "op_linked_decline";
					const linked = sanitizeDecisionReceipt({
						...peerDecline,
						decisionId: "linked_decline",
						operationId,
						actor: {},
						recordedAt: "2032-03-05T12:00:00.000Z",
					});
					const report = await reconstructDecisionProvenance({
						scope: teamScope,
						db,
						decisionReceipts: [linked],
						workerTraces: [
							{
								...peerTrace,
								lineage: {
									...peerTrace.lineage,
									operationIds: [operationId],
									taskId: "unknown",
									parentTaskId,
									executionId: "unknown",
									agentId: "unknown",
									agentRevision: "unknown",
									grantRevision: "unknown",
								},
							},
						],
						filter: { decisionId: linked.decisionId },
					});
					expect(report.records[0].proofStatus).toBe(
						parentTaskId === rootTaskId ? "pending" : "conflict",
					);
				}
				const unbound = sanitizeDecisionReceipt({
					...denied,
					operationId: null,
					actor: { taskId: allowBranch.branch },
					versions: {},
					trigger: {},
				});
				const unboundReport = await reconstructDecisionProvenance({
					scope: teamScope,
					decisionReceipts: [unbound],
					workerTraces: [
						{
							...peerTrace,
							lineage: {
								...peerTrace.lineage,
								sourceId: "other_turn",
								revision: 20,
							},
						},
					],
				});
				const isolated = unboundReport.records[0];
				expect(isolated.actor.sourceId).toBeNull();
				expect(isolated.actor.agentId).toBeNull();
				expect(isolated.versions.goalRevision).toBeNull();
				expect(isolated.evidenceRefs.workerTraceOperation).toBeNull();
				expect(isolated.unknowns).toContain("trigger_unknown");
				for (const grantRevision of ["unknown", "wrong_grant"]) {
					const traced = await reconstructDecisionProvenance({
						scope: teamScope,
						db,
						decisionReceipts: [
							grantRevision === "unknown"
								? { ...denied, actor: { ...denied.actor, taskId: rootTaskId } }
								: denied,
						],
						workerTraces: [
							{
								...peerTrace,
								lineage: {
									...peerTrace.lineage,
									operationIds: [peerDeniedOpId],
									grantRevision,
								},
							},
						],
						filter: {
							taskId: allowBranch.branch,
							decisionId: denied.decisionId,
						},
					});
					expect(traced.records[0].proofStatus).toBe("conflict");
				}
				{
					const createTrace = (grantRevision: string) => ({
						...peerTrace,
						lineage: {
							...peerTrace.lineage,
							operationIds: [peerDeniedOpId],
							grantRevision,
						},
					});
					const ok = createTrace(must(denied.versions.grantRevision)),
						bad = createTrace("wrong_grant");
					const foreign = {
						...bad,
						lineage: { ...bad.lineage, goalId: "other_goal" },
					};
					const differentActor = {
						...ok,
						lineage: { ...ok.lineage, agentId: must(root.agentId) },
					};
					const unknown = createTrace("unknown");
					const inspectTraces = async (...workerTraces: (typeof ok)[]) => {
						const result = await reconstructDecisionProvenance({
							scope: teamScope,
							db,
							decisionReceipts: [denied],
							workerTraces,
							filter: { decisionId: denied.decisionId },
						});
						expect(result.records).toHaveLength(1);
						return result.records[0];
					};
					expect(
						(
							await inspectTraces({
								...ok,
								lineage: { ...ok.lineage, parentTaskId: "wrong_parent" },
							})
						).proofStatus,
					).toBe("conflict");
					const falseSource = await reconstructDecisionProvenance({
						scope: teamScope,
						db,
						decisionReceipts: [
							{ ...denied, actor: { ...denied.actor, sourceId: "one_source" } },
						],
						workerTraces: [
							{ ...ok, lineage: { ...ok.lineage, sourceId: "other_source" } },
						],
						filter: { decisionId: denied.decisionId },
					});
					expect(falseSource.records[0].proofStatus).toBe("conflict");
					for (const fence of [
						"unknown",
						"invalid fence",
						"lease_1",
						"lease_2",
					]) {
						const result = await reconstructDecisionProvenance({
							scope: teamScope,
							db,
							decisionReceipts: [
								{ ...denied, actor: { ...denied.actor, fence: "lease_1" } },
							],
							workerTraces: [{ ...ok, lineage: { ...ok.lineage, fence } }],
							filter: { decisionId: denied.decisionId },
						});
						expect(result.records[0].proofStatus).toBe(
							fence === "lease_1"
								? "verified"
								: fence === "lease_2"
									? "conflict"
									: "pending",
						);
					}
					const dbOnly = async (agentId: string) =>
						(
							await reconstructDecisionProvenance({
								scope: teamScope,
								db,
								workerTraces: [
									{
										...ok,
										lineage: {
											...ok.lineage,
											agentId,
											operationIds: [peerAllowedOpId],
										},
									},
								],
								filter: { operationId: peerAllowedOpId },
							})
						).records[0];
					expect((await dbOnly(must(peer.agentId))).proofStatus).toBe(
						"pending",
					);
					expect((await dbOnly(must(root.agentId))).proofStatus).toBe(
						"conflict",
					);
					// A parent link alone does not establish a distinct peer.
					await db`update agent_task set agent_id=root_id where task=${allowBranch.branch}`;
					try {
						const primaryChild = (
							await reconstructDecisionProvenance({
								scope: teamScope,
								db,
								filter: { operationId: peerAllowedOpId },
							})
						).records[0];
						expect(primaryChild.actor.parentTaskId).toBe(rootTaskId);
						expect(primaryChild.actor.role).toBe("primary");
						expect(primaryChild.actor.narrowerThanRoot).toBe(false);
					} finally {
						await db`update agent_task set agent_id=${must(peer.agentId)} where task=${allowBranch.branch}`;
					}
					const verified = await inspectTraces(ok);
					expect(verified.proofStatus).toBe("verified");
					const noExecution = {
						...ok,
						lineage: { ...ok.lineage, executionId: "unknown" },
					};
					expect(await inspectTraces(noExecution)).toEqual(verified);
					const taskWitness = {
						...noExecution,
						lineage: {
							...noExecution.lineage,
							agentId: "unknown",
							agentRevision: "unknown",
						},
					};
					expect((await inspectTraces(taskWitness)).proofStatus).toBe(
						"verified",
					);
					const sparse = await inspectTraces({
						...taskWitness,
						lineage: { ...taskWitness.lineage, taskId: "unknown" },
					});
					expect(sparse.proofStatus).toBe("pending");
					expect(sparse.unknowns).toContain("actor_unknown");
					expect(await inspectTraces(ok, ok)).toEqual(verified);
					expect(await inspectTraces(foreign, ok)).toEqual(verified);
					expect(await inspectTraces(unknown, ok)).toEqual(verified);
					expect((await inspectTraces(bad)).proofStatus).toBe("conflict");
					for (const disputed of [bad, differentActor]) {
						const forward = await inspectTraces(ok, disputed);
						expect(forward.proofStatus).toBe("conflict");
						expect(await inspectTraces(disputed, ok)).toEqual(forward);
					}
				}
				const parentFromTask = await inspectDenied({
					...denied.actor,
					parentTaskId: null,
				});
				expect(parentFromTask.records[0].actor.parentTaskId).toBe(rootTaskId);
				const attributed = await inspectDenied(swapped, must(peer.agentId));
				expect(attributed.records[0].proofStatus).toBe("conflict");
				expect(attributed.sourcesChecked.decisionReceipts).toBe(1);
				expect(
					(await inspectDenied(swapped, must(root.agentId))).sourcesChecked
						.decisionReceipts,
				).toBe(0);
				expect(
					(
						await inspectDenied({
							...denied.actor,
							executionId: "missing_exec",
						})
					).records[0].proofStatus,
				).toBe("pending");
				for (const table of [
					"commitment_effect",
					"agent_roster",
					"agent_assignment",
					"identity_execution",
					"agent_task",
				]) {
					await db`alter table ${db(table)} rename to hidden_table`;
					try {
						if (table === "agent_assignment") {
							const disputed = await inspectDenied(swapped, must(peer.agentId));
							expect(disputed.records[0].proofStatus).toBe("conflict");
						}
						const incomplete = await inspectDenied(denied.actor);
						expect(incomplete.records[0].proofStatus).toBe("pending");
						expect(incomplete.sourcesChecked.tablesQueried).not.toContain(
							table,
						);
						if (table === "agent_task") {
							const partial = await reconstructDecisionProvenance({
								scope: teamScope,
								db,
							});
							const effectOnly = must(
								partial.records.find(
									(row) => row.operationId === peerAllowedOpId,
								),
							);
							expect(effectOnly.actor.role).toBe("unknown");
							expect(effectOnly.actor.narrowerThanRoot).toBeNull();
							const decline = must(
								partial.records.find(
									(row) =>
										row.evidenceRefs.agentEventId ===
										peerDecline.evidenceRefs.agentEventId,
								),
							);
							expect(decline.outcome).toBe("refusal");
							expect(decline.approval.required).toBe(true);
							expect(decline.unknowns).toContain("actor_unknown");
							expect(decline.actor.rootAgentId).toBeNull();
							expect(decline.actor.narrowerThanRoot).toBeNull();
							expect(decline.proofStatus).toBe("pending");
						}
						if (table === "agent_roster" || table === "commitment_effect") {
							expect(incomplete.sourcesChecked.tablesQueried).toContain(
								"agent_task",
							);
							const partial = await reconstructDecisionProvenance({
								scope: teamScope,
								db,
							});
							expect(
								partial.records.some(
									(r) =>
										r.evidenceRefs.agentEventId ===
											peerDecline.evidenceRefs.agentEventId &&
										r.outcome === "refusal" &&
										r.proofStatus === "pending",
								),
							).toBe(true);
							const disputed = await inspectDenied(
								{ ...swapped, executionId: null },
								must(peer.agentId),
							);
							expect(disputed.records[0].proofStatus).toBe("conflict");
						}
					} finally {
						await db`alter table hidden_table rename to ${db(table)}`;
					}
				}
				await db.begin(async (tx) => {
					const [unassigned] =
						await tx`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id) select person_id,workspace_id,goal_id,grant_revision,session_id from identity_execution where execution_id=${peer.executionId} returning execution_id`;
					for (const executionId of [
						peer.executionId,
						unassigned.execution_id,
					]) {
						const mixed = await reconstructDecisionProvenance({
							scope: teamScope,
							db: tx as SQL,
							decisionReceipts: [
								{ ...denied, actor: { ...denied.actor, executionId } },
							],
							filter: { decisionId: denied.decisionId },
						});
						expect(mixed.records[0].proofStatus).toBe("pending");
						expect(mixed.records[0].unknowns).toContain("actor_unknown");
					}
					await tx`delete from identity_execution where execution_id=${unassigned.execution_id}`;
				});
				// A second valid assignment for the same agent is not evidence of the earlier execution.
				const otherPeer = await actor("Scout");
				await db.begin(async (tx) => {
					await tx`update identity_execution set grant_revision='other_grant' where execution_id=${otherPeer.executionId}`;
					const swapped = await reconstructDecisionProvenance({
						scope: teamScope,
						db: tx as SQL,
						decisionReceipts: [
							{
								...denied,
								actor: { ...denied.actor, executionId: otherPeer.executionId },
								versions: { ...denied.versions, grantRevision: "other_grant" },
							},
						],
						filter: { decisionId: denied.decisionId },
					});
					expect(swapped.records[0].proofStatus).toBe("pending");
					expect(swapped.records[0].unknowns).toContain("actor_unknown");
					await tx`update identity_execution set grant_revision=${otherPeer.grantRevision} where execution_id=${otherPeer.executionId}`;
				});
				const ambiguous = await reconstructDecisionProvenance({
					scope: teamScope,
					db,
					decisionReceipts: [denied],
					workerTraces: [
						{
							...peerTrace,
							lineage: {
								...peerTrace.lineage,
								operationIds: [peerDeniedOpId],
								executionId: "unknown",
							},
						},
					],
					filter: { decisionId: denied.decisionId },
				});
				expect(ambiguous.records[0].proofStatus).toBe("pending");
				expect(ambiguous.records[0].actor.executionId).toBe(peer.executionId);

				const detailedPeer = {
					...peerTrace,
					lineage: {
						...peerTrace.lineage,
						operationIds: [peerDeniedOpId],
						executionId: "unknown",
					},
				};
				const executionOnly = {
					...detailedPeer,
					lineage: {
						...detailedPeer.lineage,
						executionId: peer.executionId,
						agentId: "unknown",
						agentRevision: "unknown",
						grantRevision: "unknown",
						taskId: "unknown",
					},
				};
				const witnessed = await reconstructDecisionProvenance({
					scope: teamScope,
					db,
					decisionReceipts: [denied],
					workerTraces: [detailedPeer, executionOnly],
					filter: { decisionId: denied.decisionId },
				});
				expect(witnessed.records[0].proofStatus).toBe("verified");
				const reused = {
					...original,
					actor: { ...original.actor, executionId: otherPeer.executionId },
				};
				expect((await replay([reused])).records[0].proofStatus).toBe("pending");
				const tracedReplay = await reconstructDecisionProvenance({
					scope: teamScope,
					db,
					decisionReceipts: [reused],
					traceDir,
					filter: { decisionId: original.decisionId },
				});
				expect(tracedReplay.records[0].proofStatus).toBe("conflict");
				// Verify peer scope isolation: root-only private decision is NOT visible in peerOnlyReport
				expect(
					reopened.peerOnlyReport.records.some(
						(r) => r.operationId === rootPrivateOpId,
					),
				).toBe(false);
				expect(
					reopened.fullTeamReport.records.some(
						(r) => r.operationId === rootPrivateOpId,
					),
				).toBe(true);
				expect(
					reopened.peerOnlyReport.sourcesChecked.decisionReceipts,
				).toBeLessThan(reopened.fullTeamReport.sourcesChecked.decisionReceipts);
			} finally {
				rmSync(decisionDir, { recursive: true, force: true });
				rmSync(traceDir, { recursive: true, force: true });
			}
		});
	},
);
