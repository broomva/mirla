// Disposable PostgreSQL adversarial controls for incomplete and contrasting
// intake_event planner decisions across solo and team arms. Public synthetic only.
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { EOL, tmpdir } from "node:os";
import { join } from "node:path";
import { runIntegratedDay } from "./integrated-day";
import {
	type IntegratedDayArm as Arm,
	type IntegratedDayControl as Control,
	INTEGRATED_DAY_GRADER_VERSION,
	type IntegratedDayReport as Report,
} from "./integrated-day-types";

const INCOMPLETE = [
	"missing_reason",
	"incomplete_silent",
	"whitespace_note",
	"incomplete_deliver",
] as const;
type Incomplete = (typeof INCOMPLETE)[number];
type Contrast = "no_subscription" | "valid_silent" | "wrong_note";
type Mode = Incomplete | Contrast;
type Row = {
	phase: string;
	resource: string | null;
	revision: number | null;
	injected: boolean;
	kind: string | null;
};

const WRONG_NOTE = "Itinerary updated: wrong venue Wrong Room 999.";
const PENDING_DISCOVERY_CHECKS = [
	"shared_resource_ceiling",
	"noise_subscription_filter",
	"signed_intake_and_supervisor_recovery",
	"private_work_reopened",
	"billing_holds_and_charges",
] as const;
const ARMS: readonly Arm[] = ["solo", "team"];

const statuses = (r: Report) =>
	Object.fromEntries(r.checks.map((c) => [c.id, c.status]));

async function runCase(arm: Arm, mode: Mode, firstWorkLoss = false) {
	const dir = mkdtempSync(join(tmpdir(), "mirla-intday-intake-"));
	const mod = join(dir, "planner.ts");
	const logPath = join(dir, "planner.jsonl");
	const ref = join(import.meta.dir, "integrated-day-planner.ts");
	const marker = `synthetic-intake-marker-${randomUUID()}`;
	const control: Control =
		mode === "no_subscription" ? "no-subscription" : "normal";
	const cfg = JSON.stringify({
		mode,
		firstWorkLoss,
		marker,
		wrongNote: WRONG_NOTE,
		blankNote: "   \t\n ",
	});
	const src = `
import { appendFileSync } from "node:fs";
import { EOL } from "node:os";
import { defaultIntegratedDayPlanner } from ${JSON.stringify(ref)};
const cfg = ${cfg};
let workLost = false;

function intakeFault(plan) {
	switch (cfg.mode) {
		case "missing_reason":
		case "no_subscription": {
			const { reason: _dropped, ...rest } = plan;
			return { ...rest, detail: cfg.marker };
		}
		case "incomplete_silent":
			return { kind: "silent", detail: cfg.marker };
		case "whitespace_note":
			return { ...plan, note: cfg.blankNote, reason: "Blank note " + cfg.marker };
		case "incomplete_deliver":
			return {
				kind: "deliver",
				reason: "Deliver " + cfg.marker,
				artifact: "Venue moved " + cfg.marker,
				changed: "Venue room changed",
				nextDecision: "Confirm " + cfg.marker,
			};
		case "valid_silent":
			return { kind: "silent", reason: "Deliberate quiet " + cfg.marker };
		case "wrong_note":
			return {
				kind: "private_note",
				note: cfg.wrongNote,
				reason: "Wrong venue " + cfg.marker,
			};
	}
}

export async function decide(o) {
	const plan = await defaultIntegratedDayPlanner(o);
	const resource = o.sourceChange?.resource ?? null;
	const revision = o.mandate?.revision ?? null;
	if (cfg.firstWorkLoss && !workLost && o.phase === "assigned_turn" && resource === "code") {
		workLost = true;
		appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
			phase: o.phase, resource, revision, injected: true, kind: null,
		}) + EOL);
		throw new Error("First work lost " + cfg.marker);
	}
	const hit = o.phase === "intake_event";
	const out = hit ? intakeFault(plan) : plan;
	appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
		phase: o.phase, resource, revision, injected: hit, kind: out?.kind ?? null,
	}) + EOL);
	return out;
}
`;
	try {
		writeFileSync(mod, `${src}${EOL}`, "utf8");
		const report = await runIntegratedDay({
			arm,
			control,
			plannerModule: mod,
		});
		const raw = readFileSync(logPath, "utf8").trim().split(EOL);
		return {
			report,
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

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("day intake planner", () => {
	for (const arm of ARMS) {
		for (const mode of [
			...INCOMPLETE,
			"no_subscription",
			"valid_silent",
			"wrong_note",
		] as const) {
			test(`${arm} discovery: ${mode}`, async () => {
				const { report: r, log, marker } = await runCase(arm, mode);
				const { discovery, accounting, supervisor } = r;
				const { spend } = accounting;
				const absent = mode === "no_subscription";
				const wrong = mode === "wrong_note";
				const lost = !absent && !wrong && mode !== "valid_silent";
				const calls = Number(!absent);
				const intake = log.filter((row) => row.phase === "intake_event");
				expect(intake).toHaveLength(calls);
				expect(log.filter((row) => row.injected)).toEqual(intake);
				expect(r.graderVersion).toBe(INTEGRATED_DAY_GRADER_VERSION);
				expect(supervisor.restarts).toBe(calls);
				expect(supervisor.parkedUncertain).toBe(lost);
				expect(discovery.ownerRequests).toBe(0);
				expect(accounting.attemptedActions.discoveryCalls).toBe(calls);
				expect(accounting.acceptedEffects).toMatchObject({
					discoveryNotes: Number(wrong),
					discoveryNotices: 0,
				});
				expect(r.artifacts.discoveryNotes).toEqual(wrong ? [WRONG_NOTE] : []);
				expect(r.artifacts.worldVenueNotePresent).toBe(wrong);
				expect(JSON.stringify(r)).not.toContain(marker);
				const ops = spend.byOperation.filter(
					(op) => op.capability === "discovery",
				);
				expect(ops).toHaveLength(calls);
				if (!absent) expect(discovery.operation).toEqual(ops[0]);
				expect(r.traces.untracedDiscoveryOperationIds).toEqual(
					ops.map((op) => op.operationId),
				);
				if (absent) {
					expect(discovery).toMatchObject({
						outcome: "no_wake",
						journalState: null,
						operation: null,
					});
				} else {
					const primary = r.actors.find((a) => a.primary);
					if (!primary) throw Error("Missing primary");
					expect(discovery.operation).toMatchObject({
						actorId: primary.actorId,
						state: lost ? "pending" : "settled",
						spent: lost ? null : 1,
						held: Number(lost),
						maximum: 1,
						invalid: false,
						evidencePresent: !lost,
					});
					expect(discovery.outcome).toBe(
						lost ? "unavailable" : wrong ? "noted" : "quiet",
					);
					expect(discovery.journalState).toBe(lost ? "started" : "done");
				}
				expect(spend.totalHeld).toBe(Number(lost));
				expect(spend.totalSettled).toBeGreaterThan(0);
				expect(spend.totalCost).toBe(lost ? null : spend.totalSettled);
				checkAssigned(r, log, arm);
				const checks = statuses(r);
				if (lost) {
					for (const id of PENDING_DISCOVERY_CHECKS)
						expect(checks[id]).toBe("pending");
				} else {
					expect(checks.private_work_reopened).toBe("failed");
					expect(checks.billing_holds_and_charges).toBe("passed");
					expect(checks.signed_intake_and_supervisor_recovery).toBe(
						absent ? "failed" : "passed",
					);
				}
				expect(r.overall).toBe(lost ? "pending" : "failed");
			}, 45000);
		}
		test(`${arm} incomplete intake and lost first work retain independent holds`, async () => {
			const {
				report: r,
				log,
				marker,
			} = await runCase(
				arm,
				arm === "solo" ? "missing_reason" : "incomplete_deliver",
				true,
			);
			const { spend, acceptedEffects, attemptedActions } = r.accounting;
			expect(log.map((row) => row.phase)).toEqual([
				"intake_event",
				"assigned_turn",
			]);
			expect(r.discovery).toMatchObject({
				outcome: "unavailable",
				journalState: "started",
				ownerRequests: 0,
			});
			expect(spend.byOperation.map((op) => op.capability).sort()).toEqual([
				"compute",
				"discovery",
			]);
			const primary = r.actors.find((a) => a.primary);
			if (!primary) throw Error("Missing primary");
			for (const op of spend.byOperation)
				expect(op).toMatchObject({
					actorId: primary.actorId,
					held: 1,
					spent: null,
					state: "pending",
					invalid: false,
				});
			const work = spend.byOperation.find((op) => op.capability === "compute");
			if (!work) throw Error("Missing assigned operation");
			expect(spend.unavailableDecision).toEqual({
				stage: "private_work",
				operationId: work.operationId,
			});
			expect(spend).toMatchObject({
				totalCost: null,
				totalSettled: 0,
				totalHeld: 2,
			});
			expect(
				r.traces.reconciliation?.unknownUsage.map((op) => op.operationId),
			).toEqual([work.operationId]);
			expect(attemptedActions).toMatchObject({
				discoveryCalls: 1,
				primaryModelInferences: 1,
				peerModelInferences: 0,
				deliveryAttempts: 0,
			});
			expect(acceptedEffects).toMatchObject({
				discoveryNotes: 0,
				discoveryNotices: 0,
				destinationAccepted: 0,
			});
			expect(r.artifacts).toMatchObject({
				worldVenueNotePresent: false,
				worldBriefFilePresent: false,
				acceptedDeliveryArtifacts: [],
			});
			expect(r.overall).toBe("pending");
			expect(JSON.stringify(r)).not.toContain(marker);
		}, 45000);
	}
});
