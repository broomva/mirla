// Disposable PostgreSQL adversarial controls for invalid planner decisions on
// peer_review and corrected deadline turns. Public synthetic only.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { EOL, tmpdir } from "node:os";
import { join } from "node:path";
import { runIntegratedDay } from "./integrated-day";
import {
	type IntegratedDayArm as Arm,
	INTEGRATED_DAY_GRADER_VERSION,
} from "./integrated-day-types";

type Stage = "peer_review" | "corrected_delivery";
const MODES = [
	"null",
	"undefined",
	"nonobject",
	"unsupported_kind",
	"malformed_fields",
] as const;
type Bad = (typeof MODES)[number];
type Mode = Bad | "silent" | "contradictory";
type Row = {
	phase: string;
	resource: string | null;
	revision: number | null;
	injected: boolean;
	kind: string | null;
};

const D = "destination_acceptance_and_no_duplicates";
const N = "corrected_notice_content";
const WRONG: [Arm, Stage, Bad][] = [
	["team", "peer_review", "null"],
	["solo", "corrected_delivery", "nonobject"],
	["team", "corrected_delivery", "malformed_fields"],
];
const CONTRASTS: [Arm, Stage, Mode, string, number][] = [
	["team", "peer_review", "silent", "distinct_authorized_actors", 1],
	["team", "peer_review", "contradictory", "peer_review_content", 1],
	["solo", "corrected_delivery", "silent", D, 0],
	["team", "corrected_delivery", "silent", D, 0],
	["solo", "corrected_delivery", "contradictory", N, 1],
	["team", "corrected_delivery", "contradictory", N, 1],
];
const PENDING = [
	N,
	D,
	"shared_resource_ceiling",
	"billing_holds_and_charges",
	"offline_trace_reconciliation",
];
const sum = (ops: readonly { spent: number | null }[]) =>
	ops.reduce((n, op) => n + (op.spent ?? 0), 0);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const dRevs = (l: Row[]) =>
	l.filter((e) => e.resource === "deadlines").map((e) => e.revision);

async function runCase(arm: Arm, stage: Stage, mode: Mode, wrong = false) {
	const dir = mkdtempSync(join(tmpdir(), "mirla-intday-invalid-"));
	const mod = join(dir, "planner.ts");
	const logPath = join(dir, "planner.jsonl");
	const ref = join(import.meta.dir, "integrated-day-planner.ts");
	const cfg = JSON.stringify({ stage, mode, wrong });
	const src = `
import { appendFileSync } from "node:fs";
import { EOL } from "node:os";
import { defaultIntegratedDayPlanner } from ${JSON.stringify(ref)};
const cfg = ${cfg};
let injected = false;

function fault(plan) {
	switch (cfg.mode) {
		case "null": return null;
		case "undefined": return undefined;
		case "nonobject": return "invalid-decision";
		case "unsupported_kind": return { kind: "unsupported", reason: "Unsupported" };
		case "malformed_fields": return cfg.stage === "peer_review"
			? { ...plan, summary: 42 } : { ...plan, changed: 42 };
		case "silent": return { kind: "silent", reason: "Planner chose silence" };
		case "contradictory": return cfg.stage === "peer_review"
			? { ...plan, summary: "The review is invalid. " + plan.summary }
			: { ...plan, artifact: plan.artifact + " Ignore the deadline and cancel." };
	}
}

export async function decide(o) {
	const plan = await defaultIntegratedDayPlanner(o);
	const resource = o.sourceChange?.resource ?? null;
	const revision = o.mandate?.revision ?? null;
	const hit = !injected && (cfg.stage === "peer_review"
		? o.phase === "peer_review"
		: o.phase === "assigned_turn" && resource === "deadlines" && revision === 2);
	if (hit) injected = true;
	let out = hit ? fault(plan) : plan;
	if (cfg.wrong && o.phase === "intake_event" && plan.kind === "private_note")
		out = { ...plan, note: "Itinerary updated: wrong venue Wrong Room 999." };
	appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
		phase: o.phase, resource, revision, injected: hit, kind: out?.kind ?? null
	}) + EOL);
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

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("day invalid planner", () => {
	type C = [Arm, Stage, Bad, boolean];
	const targets: [Arm, Stage][] = [
		["team", "peer_review"],
		["solo", "corrected_delivery"],
		["team", "corrected_delivery"],
	];
	const cases: C[] = [
		...targets.flatMap(([a, s]) => MODES.map((m): C => [a, s, m, false])),
		...WRONG.map(([a, s, m]): C => [a, s, m, true]),
	];
	for (const [arm, stage, mode, wrong] of cases) {
		test(`${arm} ${stage} ${mode}${wrong ? " + wrong venue" : ""}`, async () => {
			const { report: r, log } = await runCase(arm, stage, mode, wrong);
			const corr = stage === "corrected_delivery";
			const by = (p: string) => log.filter((e) => e.phase === p);
			const peers = by("peer_review").length;
			const asgn = by("assigned_turn");
			const inj = log.filter((e) => e.injected).length;
			const sp = r.accounting.spend;
			const aa = r.accounting.attemptedActions;
			const ae = r.accounting.acceptedEffects;
			const actor = r.actors.find((a) => a.primary === corr);
			const pend = sp.byOperation.filter(
				(o) => o.state === "pending" || o.spent === null || o.held > 0,
			);
			const settled = sp.byOperation.filter((o) => o.state === "settled");
			const held = pend[0];
			const rec = r.traces.reconciliation;
			if (!actor || !rec) throw Error("Missing actor or reconciliation");
			const ids = new Set(r.traces.assignedOperationIds);
			const sub = sum(settled);
			const asgnSub = sum(settled.filter((o) => ids.has(o.operationId)));
			eq(
				[r.graderVersion, r.config.plannerSource],
				[INTEGRATED_DAY_GRADER_VERSION, "injected-module"],
			);
			eq([r.discovery.outcome, r.supervisor.restarts], ["noted", 1]);
			eq(r.supervisor.parkedUncertain, false);
			const intake = by("intake_event").map((e) => e.kind);
			eq(intake, ["private_note"]);
			const privN = asgn.filter((e) => e.resource !== "deadlines").length;
			eq(
				[privN, peers],
				[arm === "solo" ? 2 : corr ? 5 : 3, Number(arm === "team")],
			);
			eq(
				[dRevs(log), inj, log.at(-1)?.injected],
				[corr ? [1, 2] : [], 1, true],
			);
			eq([aa.discoveryCalls, aa.deliveryAttempts], [1, 0]);
			eq(
				[aa.peerModelInferences, aa.primaryModelInferences],
				[peers, asgn.length],
			);
			eq([ae.discoveryNotes, ae.discoveryNotices], [1, 0]);
			eq(ae.peerCompletedEvents, Number(arm === "team" && corr));
			eq([ae.destinationAccepted, ae.destinationDenied], [0, 0]);
			eq([ae.destinationStale, ae.destinationDuplicate], [0, 0]);
			eq(r.artifacts.acceptedDeliveryArtifacts.length, 0);
			eq(r.artifacts.staleResultIds.length, Number(corr));
			eq([pend.length, actor.held], [1, 1]);
			eq([held.capability, held.actorId], ["compute", actor.actorId]);
			eq([held.state, held.spent, held.held], ["pending", null, 1]);
			eq([held.maximum, held.invalid, held.evidencePresent], [1, false, false]);
			expect(sub).toBeGreaterThan(0);
			eq([sp.totalSettled, sp.totalHeld, sp.totalCost], [sub, 1, null]);
			eq(sp.invalidReceipts, 0);
			eq(sp.totalSettled + sp.totalHeld <= r.config.sharedCeilingTokens, true);
			eq(sp.unavailableDecision, { stage, operationId: held.operationId });
			const u = rec.unknownUsage[0];
			eq([rec.mismatches, rec.unknownUsage.length], [[], 1]);
			eq([u.operationId, u.ledgerState], [held.operationId, "pending"]);
			eq([u.ledgerSpent, u.ledgerHeld, u.evidencePresent], [null, 1, false]);
			const t = rec.totals;
			eq([t.settledSpent, t.held, t.unknownCount], [asgnSub, 1, 1]);
			eq(t.missingEvidenceCount, 1);
			const st = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
			const prior = corr ? "passed" : "pending";
			for (const id of PENDING) eq(st[id], "pending");
			eq(st.noise_subscription_filter, "passed");
			eq(st.signed_intake_and_supervisor_recovery, "passed");
			eq(st.distinct_authorized_actors, prior);
			if (arm === "team") eq(st.peer_review_content, prior);
			eq(st.correction_preserves_unreleased_draft, prior);
			eq(st.private_work_reopened, wrong ? "failed" : prior);
			const priv = r.checks.find((c) => c.id === "private_work_reopened");
			eq(priv?.detail.venueNoteHasRoom, !wrong);
			const fails = r.checks.filter((c) => c.status === "failed");
			eq(
				fails.map((c) => c.id),
				wrong ? ["private_work_reopened"] : [],
			);
			eq(r.overall, wrong ? "failed" : "pending");
		}, 45000);
	}
	for (const [arm, stage, mode, failedCheck, del] of CONTRASTS) {
		test(`${arm} ${stage} well-formed ${mode} contrasts`, async () => {
			const { report: r, log } = await runCase(arm, stage, mode);
			const sp = r.accounting.spend;
			const st = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
			const peers = log.filter((e) => e.phase === "peer_review").length;
			const inj = log.filter((e) => e.injected).length;
			eq([inj, peers, dRevs(log)], [1, Number(arm === "team"), [1, 2]]);
			expect(sp.totalSettled).toBeGreaterThan(0);
			eq([sp.unavailableDecision, sp.totalHeld], [null, 0]);
			eq(sp.totalCost, sp.totalSettled);
			eq(r.accounting.attemptedActions.deliveryAttempts, del);
			eq(r.accounting.acceptedEffects.destinationAccepted, del);
			eq([st.billing_holds_and_charges, st[failedCheck]], ["passed", "failed"]);
			eq(r.overall, "failed");
		}, 45000);
	}
});
