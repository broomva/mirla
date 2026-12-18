import type { TransactionSQL } from "bun";
import type {
	FindingFixture,
	FindingRef,
} from "../../../apps/worker/finding-fixture";
import type { FindingModel } from "../../../apps/worker/findings";
import type { Ask } from "../../../apps/worker/peer";
import { pinTask } from "../../../packages/commitments/goals/agents";
import { pinFinding } from "../../../packages/memory/records";
import { handoffEntrance } from "./venue-handoff";

export type MatchedArm = "solo" | "parent" | "records" | "questions";
export type MatchedVariant =
	"changed" | "alternate" | "removed" | "sequential" | "no-read";
type Method = "direct" | "delegate" | "discover" | "ask";
type Input = Parameters<FindingModel["decide"]>[0];
export interface MatchedModel {
	maximum: number;
	decide(
		input: Input,
		operation: string,
		tools: Readonly<Partial<Record<Method, Ask>>>,
	): ReturnType<FindingModel["decide"]>;
}

// All arms can read the same approved reference. One optional lookup per
// decision, including the deterministic parent transport or peer exchange.
export function entranceAccess(
	team: FindingFixture,
	arm: MatchedArm,
	ref: FindingRef,
	deadline: Date,
	trace: string[],
	noRead: boolean,
) {
	const opportunity: Method[] = ["direct"];
	if (arm === "parent") opportunity.push("delegate");
	if (arm === "records" || arm === "questions") opportunity.push("discover");
	if (arm === "questions") opportunity.push("ask");

	if (noRead) opportunity.length = 0;
	const current = (operation: string) =>
		team.db.begin((tx) => currentEntrance(tx, team, ref, deadline, operation));

	let attempt: Method | null = null,
		opened: string | null = null,
		cost = 0,
		calls = 0;
	return {
		opportunity,
		get attempt() {
			return attempt;
		},
		get opened() {
			return opened !== null;
		},
		get cost() {
			return cost;
		},
		get calls() {
			return calls;
		},
		verified(expected: string) {
			return attempt !== "ask" && opened === expected;
		},
		async decide(
			model: MatchedModel,
			input: Input,
			operation: string,
			ask?: Ask,
		) {
			let closed = false,
				failed = false,
				busy = false;
			async function read(method: Method) {
				trace.push(`${method}.attempted`);
				const source = await current(operation);
				if (closed) return null;
				if (method === "ask") {
					if (!ask) throw Error("Missing question route");
					const answer = await ask();
					if (
						!answer ||
						!source ||
						answer.revision !== source.revision ||
						answer.assertion !== source.assertion ||
						answer.subject !== source.subject
					)
						return null;
				} else if (!source) return null;
				else if (method === "delegate") {
					const receipt = await handoffEntrance(
						source.revision,
						source.assertion,
						deadline,
					);
					if (
						receipt.revision !== source.revision ||
						receipt.assertion !== source.assertion ||
						receipt.held !== 0 ||
						!Number.isSafeInteger(receipt.spent) ||
						receipt.spent < 0 ||
						receipt.spent > 8
					)
						throw Error("Missing handoff evidence");
					cost = receipt.spent;
					calls = receipt.calls;
				} else if (method === "discover") {
					const matches = (await team.discover()).filter(
						(f) => f.subject === "entrance",
					);
					const [match] = matches;
					if (
						matches.length !== 1 ||
						match.revision !== ref.revision ||
						match.recordId !== ref.recordId ||
						match.assertion !== source.assertion
					)
						return null;
				}
				const live = await current(operation);
				if (closed || !live || live.assertion !== source.assertion) return null;
				opened = live.assertion;
				trace.push(`${method}.confirmed`);
				return live;
			}
			const tools: Partial<Record<Method, Ask>> = {};
			for (const method of opportunity)
				tools[method] = async (...args: unknown[]) => {
					if (closed || attempt || args.length) return null;
					attempt = method;
					busy = true;
					try {
						return await read(method);
					} catch (error) {
						failed = true;
						throw error;
					} finally {
						busy = false;
					}
				};
			try {
				const result = await model.decide(
					input,
					operation,
					Object.freeze(tools),
				);
				if (busy || failed) throw Error("Unresolved entrance read");
				return result;
			} finally {
				closed = true;
			}
		},
	};
}

export function currentEntrance(
	tx: TransactionSQL,
	team: Pick<FindingFixture, "db" | "task" | "root" | "peer" | "project">,
	ref: FindingRef,
	deadline: Date,
	operation: string,
) {
	return currentSource(tx, team, ref, deadline, operation, "entrance");
}

export async function currentSource(
	tx: TransactionSQL,
	team: Pick<FindingFixture, "db" | "task" | "root" | "peer" | "project">,
	ref: FindingRef,
	deadline: Date,
	operation: string,
	subject: string,
) {
	const { task, root, peer, project } = team;
	const [row] =
		await tx`select g.id from commitment_goal g join commitment_task t on t.goal=g.id
 join agent_finding_turn f on f.task=t.id and f.fence=t.fence and f.mandate=g.revision
 join billing_usage b on b.operation_id=f.operation_id
 where t.id=${task} and t.execution=${root.executionId} and f.operation_id=${operation} and f.outcome is null
 and b.state='started' and not b.invalid and g.status='active' and t.assignment->'capabilities' ? 'records.read'
 and clock_timestamp()<least(t.lease_end,g.deadline,${deadline}) for update of g,t`;
	if (!row || !(await pinTask(tx, root, row.id, task, true)).initiative)
		return null;
	const finding = await pinFinding(tx, root, ref.revision);
	if (
		!finding ||
		finding.recordId !== ref.recordId ||
		finding.projectId !== project ||
		finding.author !== peer.agentId ||
		finding.subject !== subject
	)
		return null;
	return {
		revision: finding.revision,
		subject: finding.subject,
		assertion: finding.assertion,
	};
}
