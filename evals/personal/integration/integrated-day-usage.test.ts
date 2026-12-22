// Disposable PostgreSQL synthetic controls for explicit discovery usage
// reconciliation in the bounded integrated-day harness. Public synthetic only.
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { EOL, tmpdir } from "node:os";
import { join } from "node:path";
import { runIntegratedDayUsage } from "./integrated-day";
import {
	type IntegratedDayArm as Arm,
	type IntegratedDayControl as Control,
	INTEGRATED_DAY_GRADER_VERSION,
	type IntegratedDayReport as Report,
} from "./integrated-day-types";

const PROOFS = ["missing", "mismatch", "exact", "revoked", "zero"] as const;
type Proof = (typeof PROOFS)[number];
type Case = Proof | "no-subscription";
type Row = {
	phase: string;
	resource: string | null;
	revision: number | null;
	threw: boolean;
	kind: string | null;
};

const CASES: readonly Case[] = [...PROOFS, "no-subscription"];
const ARMS: readonly Arm[] = ["solo", "team"];
const PENDING_DISCOVERY_CHECKS = [
	"shared_resource_ceiling",
	"noise_subscription_filter",
	"signed_intake_and_supervisor_recovery",
	"private_work_reopened",
	"billing_holds_and_charges",
] as const;

const statuses = (r: Report) =>
	Object.fromEntries(r.checks.map((c) => [c.id, c.status]));

async function runCase(arm: Arm, mode: Case) {
	const dir = mkdtempSync(join(tmpdir(), "mirla-intday-usage-"));
	const mod = join(dir, "planner.ts");
	const logPath = join(dir, "planner.jsonl");
	const ref = join(import.meta.dir, "integrated-day-planner.ts");
	const marker = `synthetic-usage-marker-${randomUUID()}`;
	const absent = mode === "no-subscription";
	const control: Control = absent ? "no-subscription" : "normal";
	const proof: Proof = absent ? "exact" : mode;
	const src = `
import { appendFileSync } from "node:fs";
import { EOL } from "node:os";
import { defaultIntegratedDayPlanner } from ${JSON.stringify(ref)};

const logPath = ${JSON.stringify(logPath)};
const marker = ${JSON.stringify(marker)};

export async function decide(o) {
	const resource = o.sourceChange?.resource ?? null;
	const revision = o.mandate?.revision ?? null;
	if (o.phase === "intake_event") {
		appendFileSync(
			logPath,
			JSON.stringify({
				phase: o.phase,
				resource,
				revision,
				threw: true,
				kind: null,
			}) + EOL,
		);
		throw new Error("Synthetic intake inference lost " + marker);
	}
	const plan = await defaultIntegratedDayPlanner(o);
	appendFileSync(
		logPath,
		JSON.stringify({
			phase: o.phase,
			resource,
			revision,
			threw: false,
			kind: plan?.kind ?? null,
		}) + EOL,
	);
	return plan;
}
`;
	try {
		writeFileSync(logPath, "", "utf8");
		writeFileSync(mod, `${src}${EOL}`, "utf8");
		const result = await runIntegratedDayUsage({
			arm,
			control,
			proof,
			plannerModule: mod,
		});
		const raw = readFileSync(logPath, "utf8").trim().split(EOL);
		return {
			result,
			marker,
			log: raw.filter(Boolean).map((line) => JSON.parse(line) as Row),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function checkAssigned(r: Report, log: Row[], arm: Arm) {
	const { artifacts, accounting, traces } = r;
	expect(
		log
			.filter((row) => row.resource === "deadlines")
			.map((row) => row.revision),
	).toEqual([1, 2]);
	expect(log.filter((row) => row.phase === "peer_review")).toHaveLength(
		Number(arm === "team"),
	);
	expect(accounting.spend.unavailableDecision).toBeNull();
	expect(accounting.attemptedActions.deliveryAttempts).toBe(1);
	expect(accounting.acceptedEffects).toMatchObject({
		destinationAccepted: 1,
		destinationDuplicate: 0,
		destinationStale: 0,
		peerCompletedEvents: Number(arm === "team"),
	});
	expect(artifacts.worldBriefFilePresent).toBe(true);
	expect(artifacts.privateBriefArtifact).toContain(artifacts.movedRoom);
	expect(artifacts.acceptedDeliveryArtifacts).toHaveLength(1);
	const [accepted] = artifacts.acceptedDeliveryArtifacts;
	expect(accepted.goalRevision).toBe(2);
	expect(accepted.artifact).toContain(artifacts.correctedDeadline);
	expect(accepted.artifact).not.toContain(artifacts.staleDeadline);
	expect(traces.reconciliation).toMatchObject({
		mismatches: [],
		missingInLedger: [],
		missingInTraces: [],
		unknownUsage: [],
	});
	expect(statuses(r)).toMatchObject({
		distinct_authorized_actors: "passed",
		correction_preserves_unreleased_draft: "passed",
		corrected_notice_content: "passed",
		destination_acceptance_and_no_duplicates: "passed",
		offline_trace_reconciliation: "passed",
	});
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("day discovery usage", () => {
	for (const arm of ARMS) {
		for (const mode of CASES) {
			test(`${arm} discovery usage: ${mode}`, async () => {
				const { result, log, marker } = await runCase(arm, mode);
				const { day, usage } = result;
				const { discovery, accounting, supervisor } = day;
				const { spend } = accounting;
				const absent = mode === "no-subscription";
				const calls = Number(!absent);

				const intake = log.filter((row) => row.phase === "intake_event");
				expect(intake).toHaveLength(calls);
				expect(log.filter((row) => row.threw)).toEqual(intake);
				expect(JSON.stringify(result)).not.toContain(marker);

				expect(day.graderVersion).toBe(INTEGRATED_DAY_GRADER_VERSION);
				expect(day.config.arm).toBe(arm);
				expect(day.config.plannerSource).toBe("injected-module");
				expect(supervisor.restarts).toBe(calls);
				expect(supervisor.parkedUncertain).toBe(!absent);
				expect(discovery.ownerRequests).toBe(0);
				expect(accounting.attemptedActions.discoveryCalls).toBe(calls);
				expect(accounting.acceptedEffects).toMatchObject({
					discoveryNotes: 0,
					discoveryNotices: 0,
				});
				expect(day.artifacts.discoveryNotes).toEqual([]);
				expect(day.artifacts.worldVenueNotePresent).toBe(false);

				const ops = spend.byOperation.filter(
					(op) => op.capability === "discovery",
				);
				expect(ops).toHaveLength(calls);
				expect(day.traces.untracedDiscoveryOperationIds).toEqual(
					ops.map((op) => op.operationId),
				);
				checkAssigned(day, log, arm);
				const checks = statuses(day);

				if (absent) {
					expect(discovery).toMatchObject({
						outcome: "no_wake",
						journalState: null,
						operation: null,
					});
					expect(spend.totalHeld).toBe(0);
					expect(spend.totalSettled).toBeGreaterThan(0);
					expect(spend.totalCost).toBe(spend.totalSettled);
					expect(checks.private_work_reopened).toBe("failed");
					expect(checks.billing_holds_and_charges).toBe("passed");
					expect(checks.signed_intake_and_supervisor_recovery).toBe("failed");
					expect(day.overall).toBe("failed");
					expect(usage).toBeNull();
					return;
				}

				const primary = day.actors.find((a) => a.primary);
				if (!primary) throw Error("Missing primary");
				expect(discovery).toMatchObject({
					outcome: "unavailable",
					journalState: "started",
					ownerRequests: 0,
				});
				expect(discovery.operation).toEqual(ops[0]);
				expect(discovery.operation).toMatchObject({
					actorId: primary.actorId,
					state: "pending",
					spent: null,
					held: 1,
					maximum: 1,
					invalid: false,
					evidencePresent: false,
				});
				expect(spend.totalHeld).toBe(1);
				expect(spend.totalSettled).toBeGreaterThan(0);
				expect(spend.totalCost).toBeNull();
				for (const id of PENDING_DISCOVERY_CHECKS) {
					expect(checks[id]).toBe("pending");
				}
				expect(day.overall).toBe("pending");

				expect(usage).not.toBeNull();
				if (!usage) throw Error("Expected discovery usage reconciliation");

				const settled =
					mode === "exact" || mode === "revoked" || mode === "zero";
				const spent = !settled ? null : mode === "zero" ? 0 : 1;
				expect(Number.isInteger(usage.pid) && usage.pid > 0).toBe(true);
				expect(supervisor.pids).toHaveLength(2);
				expect(new Set([process.pid, ...supervisor.pids, usage.pid]).size).toBe(
					4,
				);
				expect(usage).toMatchObject({
					operationId: ops[0].operationId,
					first: settled ? "settled" : "pending",
					replay: settled ? "settled" : "pending",
					lookups: settled ? 1 : 2,
					dispatch: mode === "revoked" ? "denied" : "pending",
					calls: 1,
					requests: 0,
					charge: settled ? "settled" : "pending",
					journalState: settled ? "pending" : "started",
					held: settled ? 0 : 1,
					spent,
					notes: 0,
					notices: 0,
					assignedUnchanged: true,
					totalSettled: spend.totalSettled + (spent ?? 0),
					totalHeld: spend.totalHeld - Number(settled),
				});
				expect(usage.totalSettled + usage.totalHeld).toBeLessThanOrEqual(
					day.config.sharedCeilingTokens,
				);
			}, 45000);
		}
	}
});
