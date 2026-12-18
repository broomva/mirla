import type { TransactionSQL } from "bun";
import type { Execution } from "../../packages/identity";
import { pinFinding } from "../../packages/memory/records";

export type Requirement = { revisions: readonly string[]; confirm: boolean };
export type Claim = {
	subject: string;
	assertion: string;
	revisions: readonly string[];
};
export type Observation = {
	subject: string;
	assertion: string;
	revision: string;
};
type Finding = NonNullable<Awaited<ReturnType<typeof pinFinding>>>;
export type Policy = {
	triggerSubject: string;
	subject: string;
	confirm: boolean;
	sources: { author: string; project: string; record: string }[];
};

// SQL NULL is the legacy mode. A malformed JSON value cannot opt out.
export function validPolicy(value: unknown): value is Policy {
	const p = value as Partial<Policy> | null;
	const id = (v: unknown) =>
		typeof v === "string" &&
		/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v);
	return (
		!!p &&
		typeof p.triggerSubject === "string" &&
		!!p.triggerSubject &&
		typeof p.subject === "string" &&
		!!p.subject &&
		p.subject !== p.triggerSubject &&
		typeof p.confirm === "boolean" &&
		Array.isArray(p.sources) &&
		p.sources.length >= 1 &&
		p.sources.length <= 8 &&
		p.sources.every(
			(source) =>
				source && id(source.author) && id(source.project) && id(source.record),
		) &&
		new Set(p.sources.map((source) => source.record)).size === p.sources.length
	);
}

// Trusted subscription setup fixes the lineages. A model cannot narrow the
// set by omitting a citation, or add authority by repeating a revision.
export async function bindRequirement(
	tx: TransactionSQL,
	e: Execution,
	trigger: Finding,
	request: Requirement,
): Promise<Policy> {
	if (
		!request ||
		typeof request.confirm !== "boolean" ||
		!Array.isArray(request.revisions) ||
		!request.revisions.length ||
		request.revisions.length > 8
	)
		throw Error("Invalid evidence requirement");
	const sources: Policy["sources"] = [];
	let subject: string | undefined;
	for (const revision of new Set(request.revisions)) {
		const ref = await pinFinding(tx, e, revision);
		if (
			!ref ||
			ref.recordId === trigger.recordId ||
			ref.subject === trigger.subject ||
			(subject !== undefined && subject !== ref.subject)
		)
			throw Error("Invalid evidence source");
		subject = ref.subject;
		sources.push({
			author: ref.author,
			project: ref.projectId,
			record: ref.recordId,
		});
	}
	if (!subject) throw Error("Missing subject");
	return {
		triggerSubject: trigger.subject,
		subject,
		confirm: request.confirm,
		sources,
	};
}

export async function openRequired(
	tx: TransactionSQL,
	e: Execution,
	policy: Policy,
) {
	const rows: Observation[] = [];
	let expiry = Infinity;
	for (const source of policy.sources) {
		const [head] =
			await tx`select grant_id from memory_disclosure where record_id=${source.record} and current and reader=${e.agentId} for share`;
		const ref = head && (await pinFinding(tx, e, head.grant_id));
		if (
			!ref ||
			ref.author !== source.author ||
			ref.projectId !== source.project ||
			ref.subject !== policy.subject
		)
			return [];
		expiry = Math.min(expiry, ref.expiresAt.getTime());
		rows.push({
			subject: ref.subject,
			assertion: ref.assertion,
			revision: ref.revision,
		});
	}
	if (!rows.length) return [];
	const [live] = await tx`select 1 where clock_timestamp()<${new Date(expiry)}`;
	return live ? rows : [];
}

// Compare the exact rendering, not a model's assurance about unrelated prose.
export async function supportFor(
	tx: TransactionSQL,
	e: Execution,
	policy: Policy,
	trigger: Finding,
	decision: { artifact: string; claim?: Claim },
	observed: ReadonlyMap<string, Observation>,
	answer: string | null,
) {
	const claim = decision.claim;
	if (
		!claim ||
		trigger.subject !== policy.triggerSubject ||
		[trigger.assertion, claim.assertion].some(
			(value) =>
				typeof value !== "string" || /[|\p{Cc}\p{Zl}\p{Zp}]/u.test(value),
		) ||
		claim.subject !== policy.subject ||
		!Array.isArray(claim.revisions) ||
		claim.revisions.length !== policy.sources.length ||
		new Set(claim.revisions).size !== claim.revisions.length ||
		decision.artifact !== `${trigger.assertion} | ${claim.assertion}`
	)
		return null;
	// Serialize with approval publication, including newly competing records
	// in the configured projects. A busy publisher means no verified change.
	for (const author of new Set(policy.sources.map((s) => s.author))) {
		const [lock] =
			await tx`select pg_try_advisory_xact_lock(hashtextextended(${author},0)) as acquired`;
		if (!lock.acquired) return null;
	}
	const current = await openRequired(tx, e, policy);
	if (!current.length) return null;
	const revisions = current.map((row) => row.revision);
	for (const ref of current) {
		const read = observed.get(ref.revision);
		if (
			!read ||
			read.assertion !== ref.assertion ||
			read.subject !== ref.subject ||
			!claim.revisions.includes(ref.revision) ||
			ref.assertion !== claim.assertion
		)
			return null;
	}
	// A linked approval on the triggering publication or a validated peer
	// answer can attest to an exact revision. Neither can override a conflict.
	const confirmed =
		answer && revisions.includes(answer)
			? answer
			: trigger.parent && revisions.includes(trigger.parent)
				? trigger.parent
				: null;
	if (policy.confirm && !confirmed) return null;
	for (const project of new Set(policy.sources.map((s) => s.project))) {
		const alternatives =
			await tx`select d.grant_id from memory_disclosure d join memory_record m on m.revision=d.summary and m.agent_id=d.author
 where d.project_id=${project} and d.reader=${e.agentId} and d.current and m.subject=${policy.subject} and m.assertion<>${claim.assertion}`;
		for (const row of alternatives)
			if (await pinFinding(tx, e, row.grant_id)) return null;
	}
	return { revisions, confirmed };
}
