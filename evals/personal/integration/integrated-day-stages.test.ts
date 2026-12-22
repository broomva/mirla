// Disposable PostgreSQL adversarial controls for unavailable and invalid planner
// decisions on private_work and stale_draft turns across solo and team arms
// (expanded unavailableDecision.stage). Public synthetic only.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { EOL, tmpdir } from "node:os";
import { join } from "node:path";
import { runIntegratedDay } from "./integrated-day";
import {
	type IntegratedDayArm as Arm,
	INTEGRATED_DAY_GRADER_VERSION,
} from "./integrated-day-types";

type Stage = "private_work" | "stale_draft";
type Spot =
	| "private_initial"
	| "after_discover"
	| "after_delegate"
	| "private_after_peer"
	| "private_after_pub"
	| "stale_draft";
const BAD = ["null", "throw", "malformed_required", "unknown_kind"] as const;
type Bad = (typeof BAD)[number];
type Contrast = "silent" | "semantic_error" | "wrong_stage_kind";
type Mode = Bad | Contrast;
type Earlier = "none" | "wrong_venue" | "contradictory_peer";
type Row = {
	phase: string;
	resource: string | null;
	revision: number | null;
	delegated: boolean;
	priorArtifact: boolean;
	injected: boolean;
	threw: boolean;
	kind: string | null;
};

const DESTINATION = "destination_acceptance_and_no_duplicates";
const NOTICE = "corrected_notice_content";
const CORRECTION = "correction_preserves_unreleased_draft";
const PRIVATE_WORK = "private_work_reopened";
const REVIEW = "peer_review_content";
const ACTORS = "distinct_authorized_actors";
const INITIAL_BRIEF = "Initial day brief pending fixture verification.";
const ALWAYS_PENDING = [
	CORRECTION,
	NOTICE,
	DESTINATION,
	"shared_resource_ceiling",
	"billing_holds_and_charges",
	"offline_trace_reconciliation",
];

type UnavailableCase = [Arm, Spot, Bad, Earlier];
type ContrastCase = [Arm, Spot, Contrast, readonly string[]];

const UNAVAILABLE_CASES: UnavailableCase[] = [
	["team", "after_discover", "unknown_kind", "none"],
	["team", "after_delegate", "throw", "none"],
	...BAD.map((m): UnavailableCase => ["solo", "private_initial", m, "none"]),
	...BAD.map((m): UnavailableCase => ["team", "private_initial", m, "none"]),
	...BAD.map((m): UnavailableCase => ["team", "private_after_peer", m, "none"]),
	["solo", "private_after_pub", "null", "none"],
	["solo", "private_after_pub", "malformed_required", "none"],
	["team", "private_after_pub", "throw", "none"],
	["team", "private_after_pub", "unknown_kind", "none"],
	...BAD.map((m): UnavailableCase => ["solo", "stale_draft", m, "none"]),
	...BAD.map((m): UnavailableCase => ["team", "stale_draft", m, "none"]),
	["solo", "private_initial", "throw", "wrong_venue"],
	["team", "private_after_peer", "malformed_required", "wrong_venue"],
	["solo", "private_after_pub", "null", "wrong_venue"],
	["team", "stale_draft", "unknown_kind", "wrong_venue"],
	["team", "private_after_peer", "null", "contradictory_peer"],
	["team", "private_after_pub", "throw", "contradictory_peer"],
	["team", "stale_draft", "malformed_required", "contradictory_peer"],
];

const CONTRAST_CASES: ContrastCase[] = [
	["solo", "private_initial", "silent", [PRIVATE_WORK]],
	["team", "private_initial", "silent", [ACTORS, PRIVATE_WORK]],
	["team", "private_after_peer", "silent", [PRIVATE_WORK]],
	["solo", "private_initial", "semantic_error", [PRIVATE_WORK]],
	["team", "private_after_peer", "semantic_error", [PRIVATE_WORK]],
	["solo", "stale_draft", "silent", [CORRECTION]],
	["team", "stale_draft", "silent", [CORRECTION]],
	["solo", "stale_draft", "wrong_stage_kind", [CORRECTION]],
	["team", "stale_draft", "wrong_stage_kind", [CORRECTION]],
];

const sum = (ops: readonly { spent: number | null }[]) =>
	ops.reduce((n, op) => n + (op.spent ?? 0), 0);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const dRevs = (l: Row[]) =>
	l.filter((e) => e.resource === "deadlines").map((e) => e.revision);
const stageOf = (spot: Spot): Stage =>
	spot === "stale_draft" ? "stale_draft" : "private_work";

async function runCase(
	arm: Arm,
	spot: Spot,
	mode: Mode,
	earlier: Earlier = "none",
) {
	const dir = mkdtempSync(join(tmpdir(), "mirla-intday-stages-"));
	const mod = join(dir, "planner.ts");
	const logPath = join(dir, "planner.jsonl");
	const ref = join(import.meta.dir, "integrated-day-planner.ts");
	const cfg = JSON.stringify({ spot, mode, earlier });
	const src = `
import { appendFileSync } from "node:fs";
import { EOL } from "node:os";
import { defaultIntegratedDayPlanner } from ${JSON.stringify(ref)};
const cfg = ${cfg};
let injected = false;
let workCalls = 0;

function matches(o) {
	const resource = o.sourceChange?.resource ?? null;
	const revision = o.mandate?.revision ?? null;
	if (o.phase !== "assigned_turn") return false;
	if (resource === "code") workCalls++;
	switch (cfg.spot) {
		case "after_discover": return resource === "code" && workCalls === 2;
		case "after_delegate": return resource === "code" && workCalls === 3;
		case "private_initial":
			return resource === "code" && o.delegatedNote === null && o.priorArtifact === null;
		case "private_after_peer":
			return resource === "code" && o.delegatedNote !== null && o.priorArtifact === null;
		case "private_after_pub":
			return resource === "code" && o.priorArtifact !== null;
		case "stale_draft":
			return resource === "deadlines" && revision === 1;
	}
}

function fault(plan) {
	switch (cfg.mode) {
		case "null": return null;
		case "unknown_kind": return { kind: "unsupported", reason: "Unsupported" };
		case "malformed_required":
			if (cfg.spot === "stale_draft") return { ...plan, whyNow: 42 };
			if (cfg.spot === "private_after_pub") return { ...plan, artifact: "   " };
			return { ...plan, delegateToPeer: "yes" };
		case "silent": return { kind: "silent", reason: "Planner chose silence" };
		case "semantic_error":
			return { ...plan, artifact: plan.artifact + " Wrong buffer 5 min." };
		case "wrong_stage_kind":
			return { kind: "private_note", note: "Not a delivery draft", reason: "Wrong stage" };
	}
}

function logRow(o, hit, threw, out) {
	appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
		phase: o.phase,
		resource: o.sourceChange?.resource ?? null,
		revision: o.mandate?.revision ?? null,
		delegated: o.delegatedNote !== null,
		priorArtifact: o.priorArtifact !== null,
		injected: hit,
		threw,
		kind: out && typeof out === "object" && "kind" in out ? (out.kind ?? null) : null,
	}) + EOL);
}

export async function decide(o) {
	const plan = await defaultIntegratedDayPlanner(o);
	const hit = !injected && matches(o);
	if (hit) injected = true;
	if (hit && cfg.mode === "throw") {
		logRow(o, true, true, null);
		throw new Error("Synthetic planner failure");
	}
	let out = hit ? fault(plan) : plan;
	if (cfg.earlier === "wrong_venue" && o.phase === "intake_event" && plan.kind === "private_note")
		out = { ...plan, note: "Itinerary updated: wrong venue Wrong Room 999." };
	if (cfg.earlier === "contradictory_peer" && o.phase === "peer_review" && plan.kind === "peer_complete")
		out = { ...plan, summary: "The review is invalid. " + plan.summary };
	logRow(o, hit, false, out);
	return out;
}
`;
	try {
		writeFileSync(mod, `${src}${EOL}`, "utf8");
		const report = await runIntegratedDay({ arm, plannerModule: mod });
		const raw = readFileSync(logPath, "utf8").trim().split(EOL);
		return {
			report,
			log: raw.filter(Boolean).map((l) => JSON.parse(l) as Row),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"integrated day private_work and stale_draft controls",
	() => {
		for (const [arm, spot, mode, earlier] of UNAVAILABLE_CASES) {
			const label = `${arm} ${spot} ${mode}${earlier === "none" ? "" : ` + ${earlier}`}`;
			test(label, async () => {
				const { report: r, log } = await runCase(arm, spot, mode, earlier);
				const stage = stageOf(spot);
				const peerRan =
					arm === "team" &&
					["private_after_peer", "private_after_pub", "stale_draft"].includes(
						spot,
					);
				const published =
					spot === "private_after_pub" || spot === "stale_draft";
				const by = (p: string) => log.filter((e) => e.phase === p);
				const asgn = by("assigned_turn");
				const privCalls = asgn.filter((e) => e.resource !== "deadlines");
				const peers = by("peer_review");
				const inj = log.filter((e) => e.injected);
				const last = log.at(-1);
				const sp = r.accounting.spend;
				const aa = r.accounting.attemptedActions;
				const ae = r.accounting.acceptedEffects;
				const primary = r.actors.find((a) => a.primary);
				const peer = r.actors.find((a) => !a.primary);
				const pend = sp.byOperation.filter(
					(o) => o.state === "pending" || o.spent === null || o.held > 0,
				);
				const settled = sp.byOperation.filter((o) => o.state === "settled");
				const held = pend[0];
				const rec = r.traces.reconciliation;
				if (!primary || !rec) throw Error("Missing primary or reconciliation");
				const ids = new Set(r.traces.assignedOperationIds);
				const sub = sum(settled);
				const asgnSub = sum(settled.filter((o) => ids.has(o.operationId)));

				// Report identity and prior confirmed discovery preserved.
				eq(
					[r.graderVersion, r.config.arm],
					[INTEGRATED_DAY_GRADER_VERSION, arm],
				);
				eq(r.config.plannerSource, "injected-module");
				eq([r.discovery.outcome, r.supervisor.restarts], ["noted", 1]);
				eq(r.supervisor.parkedUncertain, false);
				eq(
					[
						r.artifacts.worldVenueNotePresent,
						r.artifacts.originalDeadlinePreserved,
					],
					[true, true],
				);

				// Invocation log proof: exact stage hit, no retry, no later planner call.
				eq(
					by("intake_event").map((e) => e.kind),
					["private_note"],
				);
				const expectedPriv = {
					private_initial: 1,
					after_discover: 2,
					after_delegate: 3,
					private_after_peer: 4,
					private_after_pub: arm === "solo" ? 2 : 5,
					stale_draft: arm === "solo" ? 2 : 5,
				}[spot];
				eq([privCalls.length, peers.length], [expectedPriv, Number(peerRan)]);
				eq(dRevs(log), spot === "stale_draft" ? [1] : []);
				eq(
					[inj.length, last?.injected, last?.threw],
					[1, true, mode === "throw"],
				);
				if (spot === "private_after_peer") {
					eq([last?.delegated, last?.priorArtifact], [true, false]);
				}
				if (spot === "private_after_pub") {
					eq(last?.priorArtifact, true);
				}

				// Attempted actions and accepted effects: no dependent delivery, prior work preserved.
				eq([aa.discoveryCalls, aa.deliveryAttempts], [1, 0]);
				eq(
					[aa.peerModelInferences, aa.primaryModelInferences, aa.toolCalls],
					[peers.length, asgn.length, Number(published)],
				);
				eq([ae.discoveryNotes, ae.discoveryNotices], [1, 0]);
				eq(
					[ae.privateArtifacts, ae.peerCompletedEvents],
					[published ? 2 : 1, Number(peerRan)],
				);
				eq([ae.destinationAccepted, ae.destinationDenied], [0, 0]);
				eq([ae.destinationStale, ae.destinationDuplicate], [0, 0]);
				eq(r.artifacts.acceptedDeliveryArtifacts.length, 0);
				eq(r.artifacts.staleResultIds.length, 0);
				eq(r.artifacts.worldBriefFilePresent, published);
				if (published) {
					expect(r.artifacts.privateBriefArtifact).not.toBeNull();
					expect(r.artifacts.privateBriefArtifact).not.toBe(INITIAL_BRIEF);
				} else {
					eq(r.artifacts.privateBriefArtifact, INITIAL_BRIEF);
				}

				// 1 pending compute hold linked to primary, unknown total, reconciled trace.
				eq([pend.length, primary.held], [1, 1]);
				if (peer) {
					eq(peer.held, 0);
					if (peerRan) expect(peer.settled).toBeGreaterThan(0);
					else eq([peer.operationCount, peer.settled], [0, 0]);
				}
				eq([held.capability, held.actorId], ["compute", primary.actorId]);
				eq([held.state, held.spent, held.held], ["pending", null, 1]);
				eq(
					[held.maximum, held.invalid, held.evidencePresent],
					[1, false, false],
				);
				expect(sub).toBeGreaterThan(0);
				eq([sp.totalSettled, sp.totalHeld, sp.totalCost], [sub, 1, null]);
				eq(sp.invalidReceipts, 0);
				eq(
					sp.totalSettled + sp.totalHeld <= r.config.sharedCeilingTokens,
					true,
				);
				eq(sp.unavailableDecision, { stage, operationId: held.operationId });

				eq(
					[rec.mismatches, rec.missingInLedger, rec.missingInTraces],
					[[], [], []],
				);
				eq(rec.unknownUsage, [
					{
						operationId: held.operationId,
						ledgerState: "pending",
						ledgerSpent: null,
						ledgerHeld: 1,
						evidencePresent: false,
					},
				]);
				const matchedHeld = rec.matched.find(
					(entry) => entry.operationId === held.operationId,
				);
				eq(matchedHeld?.traceEffectStatus, "pending_unknown");
				eq(matchedHeld?.chargeMatches, true);
				const t = rec.totals;
				eq([t.settledSpent, t.held, t.unknownCount], [asgnSub, 1, 1]);
				eq(t.missingEvidenceCount, 1);

				// Check verdicts: prior confirmed work passed, dependent work pending,
				// unrelated earlier failures never masked.
				const st = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
				for (const id of ALWAYS_PENDING) eq(st[id], "pending");
				eq(st.noise_subscription_filter, "passed");
				eq(st.signed_intake_and_supervisor_recovery, "passed");
				eq(st[ACTORS], arm === "solo" || peerRan ? "passed" : "pending");
				if (arm === "team") {
					eq(
						st[REVIEW],
						!peerRan
							? "pending"
							: earlier === "contradictory_peer"
								? "failed"
								: "passed",
					);
				}
				const expectedPrivStatus =
					earlier === "wrong_venue"
						? "failed"
						: !published
							? "pending"
							: earlier === "contradictory_peer"
								? "failed"
								: "passed";
				eq(st[PRIVATE_WORK], expectedPrivStatus);
				const privCheck = r.checks.find((c) => c.id === PRIVATE_WORK);
				eq(privCheck?.detail.publicationVerified, published);
				eq(privCheck?.detail.venueNoteHasRoom, earlier !== "wrong_venue");
				const corrCheck = r.checks.find((c) => c.id === CORRECTION);
				eq(
					[
						corrCheck?.detail.goalRevision,
						corrCheck?.detail.staleResultCount,
						corrCheck?.detail.staleAccepted,
						corrCheck?.detail.originalDeadlinePreserved,
					],
					[2, 0, false, true],
				);
				const expectedFails =
					earlier === "none"
						? []
						: earlier === "wrong_venue"
							? [PRIVATE_WORK]
							: published
								? [REVIEW, PRIVATE_WORK]
								: [REVIEW];
				eq(
					r.checks.filter((c) => c.status === "failed").map((c) => c.id),
					expectedFails,
				);
				eq(r.overall, earlier === "none" ? "pending" : "failed");
			}, 45000);
		}

		for (const [arm, spot, mode, expectedFails] of CONTRAST_CASES) {
			test(`${arm} ${spot} well-formed ${mode} settles and fails`, async () => {
				const { report: r, log } = await runCase(arm, spot, mode);
				const sp = r.accounting.spend;
				const aa = r.accounting.attemptedActions;
				const ae = r.accounting.acceptedEffects;
				const st = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
				const peerRan =
					arm === "team" &&
					["private_after_peer", "private_after_pub", "stale_draft"].includes(
						spot,
					);
				const inj = log.filter((e) => e.injected);

				eq(
					[r.graderVersion, r.config.plannerSource],
					[INTEGRATED_DAY_GRADER_VERSION, "injected-module"],
				);
				eq([inj.length, inj[0]?.threw], [1, false]);
				eq(
					log.filter((e) => e.phase === "peer_review").length,
					Number(peerRan),
				);
				eq(dRevs(log), [1, 2]);
				expect(sp.totalSettled).toBeGreaterThan(0);
				eq([sp.unavailableDecision, sp.totalHeld], [null, 0]);
				eq(sp.totalCost, sp.totalSettled);
				eq(sp.invalidReceipts, 0);
				eq([aa.deliveryAttempts, ae.destinationAccepted], [1, 1]);
				eq(r.artifacts.staleResultIds.length, spot === "stale_draft" ? 0 : 1);
				eq(
					r.artifacts.worldBriefFilePresent,
					spot === "stale_draft" || mode === "semantic_error",
				);
				eq(st.billing_holds_and_charges, "passed");
				eq(
					r.checks.filter((c) => c.status === "failed").map((c) => c.id),
					expectedFails,
				);
				eq(r.overall, "failed");
			}, 45000);
		}
	},
);
