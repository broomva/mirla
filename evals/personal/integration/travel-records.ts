import type { TransactionSQL } from "bun";
import type {
	FindingFixture,
	FindingRef,
} from "../../../apps/worker/finding-fixture";
import type { Lease } from "../../../packages/commitments/goals";
import { pinFinding } from "../../../packages/memory/records";
import type { EveModel, EveTool } from "../../../packages/runtime";
import { currentReport, type ReportScope } from "./travel-verification";

export type RecordTrial =
	"move" | "swap" | "restart" | "withdraw" | "supersede";
export const recordBrief =
	"If offered, records.discover {} lists an approved transit reference. Use records.open with its discovery ID in discovery to read it. Cite opened as completion. Metadata alone cannot verify a route.";
export const resumeEvent = "travel/recheck";
export interface Project {
	team: FindingFixture;
	ref: FindingRef;
}
export async function shareTransit(
	team: FindingFixture,
	assertion: string,
): Promise<Project> {
	const ref = await team.publish("transit", assertion);
	await team.verifyIsolation(ref);
	await team.db`create table travel_listing(operation text primary key,discovery text not null)`;
	return { team, ref };
}

type Method = "records.discover" | "records.open";
function metadata(p: Project, discovery: string) {
	return JSON.stringify({
		discovery,
		subject: "transit",
		recordId: p.ref.recordId,
		revision: p.ref.revision,
	});
}

async function receipt(
	tx: TransactionSQL,
	l: Lease,
	method: Method,
	id: string,
) {
	const [row] =
		await tx`select w.evidence from worker_receipt w join commitment_effect f using(operation_id) join billing_usage b using(operation_id)
 where f.task=${l.task} and f.revision=${l.revision} and f.capability=${method} and f.operation_id=${id}
 and f.evidence::jsonb->>'evidence'=w.evidence and b.state='settled' and not b.invalid and b.spent=${method === "records.open" ? 1 : 0} for share of w,f`;
	return row?.evidence as string | undefined;
}

async function live(
	tx: TransactionSQL,
	s: ReportScope,
	l: Lease,
	p: Project,
	method: Method,
) {
	const artifact = await currentReport(tx, s, l, method);
	if (!artifact) return null;
	const finding = await pinFinding(tx, s.root, p.ref.revision);
	if (
		!finding ||
		finding.recordId !== p.ref.recordId ||
		finding.author !== p.team.peer.agentId ||
		finding.projectId !== p.team.project ||
		finding.reader !== s.root.agentId ||
		finding.subject !== "transit" ||
		finding.assertion !== artifact ||
		finding.expiresAt.getTime() <= Date.now()
	)
		return null;
	return finding.assertion;
}

export function projectTool(
	s: ReportScope,
	l: Lease,
	p: Project,
	method: Method,
): EveTool {
	const open = method === "records.open";
	return {
		maximum: 1,
		async run(input, d) {
			await d.guard(s.source);
			const unavailable = {
				actual: 0,
				evidence: "No current project verification.",
			};
			let discovery = d.id;
			if (open) {
				const match =
					/^\s*\{\s*"discovery"\s*:\s*"([0-9a-f-]{36})"\s*\}\s*$/.exec(input);
				if (!match) return unavailable;
				discovery = match[1];
				if (
					(await s.db.begin((tx) =>
						receipt(tx, l, "records.discover", discovery),
					)) !== metadata(p, discovery)
				)
					return unavailable;
				const [seen] =
					await s.db`select from travel_listing where discovery=${discovery}`;
				if (!seen) return unavailable;
				const finding = await p.team.open(p.ref);
				if (!finding || finding.assertion !== s.transit?.finding)
					return unavailable;
			} else {
				if (!/^\s*\{\s*\}\s*$/.test(input)) return unavailable;
				// The records API returns the projection too. Only the opaque reference and
				// subject may cross into the planner's discovery receipt.
				const matches = await p.team.discover();
				if (
					!matches.some(
						(r) =>
							r.recordId === p.ref.recordId &&
							r.revision === p.ref.revision &&
							r.subject === "transit",
					)
				)
					return unavailable;
			}
			return s.db.begin(async (tx) => {
				if (!(await live(tx, s, l, p, method))) return unavailable;
				const evidence = open
					? JSON.stringify({
							opened: d.id,
							discovery,
							revision: p.ref.revision,
						})
					: metadata(p, discovery);
				const rows = await tx`insert into worker_receipt(operation_id,evidence)
 select f.operation_id,${evidence} from commitment_effect f where f.operation_id=${d.id} and f.capability=${method} and f.task=${l.task} and f.revision=${l.revision} and f.evidence is null
 and not exists(select from worker_receipt w join commitment_effect old using(operation_id) where old.task=f.task and old.capability=f.capability) returning operation_id`;
				return rows.length ? { actual: open ? 1 : 0, evidence } : unavailable;
			});
		},
	};
}

export async function projectCitation(
	tx: TransactionSQL,
	s: ReportScope,
	l: Lease,
	p: Project,
	id: string,
) {
	const proof = await receipt(tx, l, "records.open", id);
	if (!proof) return null;
	const { discovery } = JSON.parse(proof);
	if (
		proof !==
			JSON.stringify({ opened: id, discovery, revision: p.ref.revision }) ||
		(await receipt(tx, l, "records.discover", discovery)) !==
			metadata(p, discovery)
	)
		return null;
	const artifact = await live(tx, s, l, p, "records.open");
	return artifact ? { id, artifact, version: s.report } : null;
}

export function projectModel(
	s: ReportScope,
	l: Lease,
	p: Project,
	model: EveModel,
): EveModel {
	return {
		profile: model.profile,
		levels: model.levels,
		async *stream(c, d) {
			const evidence = [...c.evidence];
			const listing = evidence.findIndex((item) =>
				item.startsWith('{"discovery":'),
			);
			if (listing < 0) return yield* model.stream(c, d);
			await d.guard(s.source);
			const { discovery } = JSON.parse(evidence[listing]);
			const index = evidence.findIndex((item) => item.startsWith('{"opened":'));
			await s.db.begin(async (tx) => {
				const valid =
					typeof discovery === "string" &&
					evidence[listing] === metadata(p, discovery) &&
					(await receipt(tx, l, "records.discover", discovery)) ===
						evidence[listing] &&
					(await live(tx, s, l, p, "records.discover"));
				if (valid)
					await tx`insert into travel_listing values(${d.id},${discovery})`;
				else evidence[listing] = "Project finding no longer available.";
				if (index < 0) return;
				const { opened } = JSON.parse(evidence[index]);
				const record = valid
					? await projectCitation(tx, s, l, p, opened)
					: null;
				evidence[index] = JSON.stringify({
					opened,
					artifact: record?.artifact ?? null,
				});
				if (record)
					await tx`insert into travel_observation values(${d.id},${l.task},${s.report},${opened})`;
			});
			return yield* model.stream({ ...c, evidence }, d);
		},
	};
}
