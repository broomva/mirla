// Bounded peer handoff transport for a synthetic entrance disclosure.
// Uses syntheticTeam in a fresh disposable database with no outbound delivery.
import {
	call,
	messages,
	scripted,
	syntheticTeam,
	wait,
} from "../../../apps/worker/handoff";
import { createWorker, runBranch } from "../../../apps/worker/index";

const budget = 8;
const childShare = 4;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface EntranceHandoff {
	revision: string;
	assertion: string;
	spent: number;
	held: number;
	calls: number;
}

function check(ok: unknown, message: string): asserts ok {
	if (!ok) throw Error(message);
}

export async function handoffEntrance(
	revision: string,
	assertion: string,
	deadline: Date,
): Promise<EntranceHandoff> {
	check(
		typeof revision === "string" && uuid.test(revision),
		"Invalid entrance revision",
	);
	check(
		assertion === "East" || assertion === "West",
		"Invalid entrance assertion",
	);
	check(
		deadline instanceof Date && Number.isFinite(deadline.getTime()),
		"Invalid deadline",
	);

	let calls = 0;
	let rootCalls = 0;
	let peerCalls = 0;
	let childVerified = false;
	let reopened: {
		id: string;
		branch: string;
		cause: string;
		sender: string;
		recipient: string;
		version: string;
		artifact: string;
	} | null = null;

	const model = scripted((c) => {
		calls++;
		if (c.capabilities.includes("agents.message")) {
			peerCalls++;
			check(peerCalls === 1, "Unexpected peer inference");
			const inbox = messages(c);
			check(
				Array.isArray(inbox) && inbox.length === 1,
				"Expected one delegation message",
			);
			const [request] = inbox;
			const report = request?.inputs?.report;
			check(
				request?.kind === "delegation.requested" &&
					typeof request.id === "string" &&
					c.assignment.inputs.report === revision &&
					report?.version === revision &&
					report?.artifact === assertion &&
					report?.gap === null,
				"Delegated report mismatch",
			);
			childVerified = true;
			return call("agents.message", {
				kind: "work.completed",
				cause: request.id,
				requestId: "done",
				resource: "report",
				version: report.version,
			});
		}

		rootCalls++;
		const inbox = messages(c);
		check(Array.isArray(inbox), "Missing root inbox");
		if (inbox.length) {
			check(inbox.length === 1 && !reopened, "Expected one completion message");
			const [reply] = inbox;
			check(
				reply?.kind === "work.completed" &&
					reply.resource === "report" &&
					reply.gap === null &&
					typeof reply.id === "string" &&
					typeof reply.branch === "string" &&
					typeof reply.cause === "string" &&
					typeof reply.sender === "string" &&
					typeof reply.recipient === "string" &&
					typeof reply.version === "string" &&
					typeof reply.artifact === "string",
				"Invalid reopened completion message",
			);
			reopened = {
				id: reply.id,
				branch: reply.branch,
				cause: reply.cause,
				sender: reply.sender,
				recipient: reply.recipient,
				version: reply.version,
				artifact: reply.artifact,
			};
			return wait;
		}
		if (c.evidence.length === 0) return call("agents.discover", {});
		if (c.evidence.length === 1) {
			const discovered = JSON.parse(c.evidence[0]);
			const peers = discovered?.peers;
			check(
				Array.isArray(peers) &&
					peers.length === 1 &&
					typeof peers[0]?.agentId === "string",
				"Expected one peer",
			);
			return call("agents.delegate", {
				recipient: peers[0].agentId,
				requestId: "review",
				inputs: c.assignment.inputs,
				outcome: "Verify entrance disclosure",
				stop: "One citation",
				share: childShare,
			});
		}
		if (c.evidence.length === 2) return wait;
		throw Error("Unexpected root state");
	});

	let result: EntranceHandoff | null = null;
	await syntheticTeam(
		model,
		async ({ db, root, peer, host, task, version }) => {
			const [rootTask] =
				await db`update commitment_task set share=${budget},assignment=jsonb_set(assignment,'{inputs,report}',to_jsonb(${revision}::text)) where id=${task} returning goal`;
			check(rootTask?.goal, "Missing root task");
			const { goal } = rootTask;
			const goals =
				await db`update commitment_goal set ceiling=${budget},deadline=${deadline},mandate=(select assignment from commitment_task where id=${task}) where id=${goal} returning id`;
			check(goals.length === 1, "Missing goal");
			const revisions =
				await db`update commitment_revision set deadline=${deadline},mandate=(select assignment from commitment_task where id=${task}) where goal=${goal} returning revision`;
			check(revisions.length === 1, "Missing goal revision");
			const updatedArtifacts =
				await db`update commitment_artifact set version=${revision},artifact=${assertion} where goal=${goal} and version=${version} and resource='report' and current and not conflict returning version`;
			check(updatedArtifacts.length === 1, "Missing report artifact");

			const signal = new AbortController().signal;
			const worker = createWorker(host, root);
			const requestTurn = await worker.dispatch(signal, "request");
			check(
				requestTurn.status === "waiting" && requestTurn.gaps.length === 0,
				`Handoff request failed: ${requestTurn.status}`,
			);

			const delegations =
				await db`select id,branch from agent_event where cause is null`;
			check(delegations.length === 1, "Expected one delegation");
			const [delegation] = delegations;

			check(
				(await runBranch(host, root, delegation.branch, 1, signal)) === "idle",
				"Wrong receiver did not stay idle",
			);
			check(
				(await runBranch(host, peer, delegation.branch, 1, signal)) ===
					"complete",
				"Peer branch did not complete",
			);
			check(
				(await runBranch(host, peer, delegation.branch, 1, signal)) === "idle",
				"Peer branch replay was not idle",
			);

			const wakeTurn = await worker.dispatch(signal);
			check(
				wakeTurn.status === "waiting" && wakeTurn.gaps.length === 0,
				`Handoff wake failed: ${wakeTurn.status}`,
			);
			const callsBeforeReplay = calls;
			const replayTurn = await worker.dispatch(signal);
			check(
				replayTurn.status === "idle" &&
					replayTurn.gaps.length === 0 &&
					calls === callsBeforeReplay,
				`Handoff replay was not idle: ${replayTurn.status}`,
			);

			check(
				childVerified &&
					reopened !== null &&
					calls === 5 &&
					rootCalls === 4 &&
					peerCalls === 1 &&
					reopened.branch === delegation.branch &&
					reopened.cause === delegation.id &&
					reopened.sender === peer.agentId &&
					reopened.recipient === root.agentId &&
					reopened.version === revision &&
					reopened.artifact === assertion,
				"Handoff reopening verification failed",
			);

			const notices =
				await db`select from delivery_receipt union all select from delivery_result`;
			check(notices.length === 0, "Unexpected delivery notice");

			const events =
				await db`select id,branch,cause,sender,recipient,kind,revision,finalized,request->>'resource' as resource,request->>'version' as version from agent_event order by sequence`;
			check(
				events.length === 2 &&
					events[0].id === delegation.id &&
					events[0].branch === delegation.branch &&
					events[0].cause === null &&
					events[0].sender === root.agentId &&
					events[0].recipient === peer.agentId &&
					events[0].kind === "delegation.requested" &&
					events[0].revision === 1 &&
					events[1].id === reopened.id &&
					events[1].branch === delegation.branch &&
					events[1].cause === delegation.id &&
					events[1].sender === peer.agentId &&
					events[1].recipient === root.agentId &&
					events[1].kind === "work.completed" &&
					events[1].revision === 1 &&
					events[1].finalized === true &&
					events[1].resource === "report" &&
					events[1].version === revision,
				"Unexpected handoff event ledger",
			);

			const artifacts =
				await db`select version,resource,artifact,current,conflict from commitment_artifact where goal=${goal}`;
			check(
				artifacts.length === 1 &&
					artifacts[0].version === revision &&
					artifacts[0].resource === "report" &&
					artifacts[0].artifact === assertion &&
					artifacts[0].current === true &&
					artifacts[0].conflict === false,
				"Unexpected report artifact state",
			);

			const tasks =
				await db`select id,parent,state,share::float8 from commitment_task where goal=${goal}`;
			check(
				tasks.length === 2 &&
					tasks.some(
						(t: {
							id: string;
							parent: string | null;
							state: string;
							share: number;
						}) =>
							t.id === task &&
							t.parent === null &&
							t.state === "waiting" &&
							t.share === budget,
					) &&
					tasks.some(
						(t: {
							id: string;
							parent: string | null;
							state: string;
							share: number;
						}) =>
							t.id === delegation.branch &&
							t.parent === task &&
							t.state === "complete" &&
							t.share === childShare,
					),
				"Unexpected task state",
			);

			const receipts =
				await db`select f.operation_id,f.task,f.capability,f.evidence,b.state,b.invalid,b.spent::float8,b.held::float8,w.evidence as tool_evidence
 from billing_usage b
 full outer join commitment_effect f using(operation_id)
 left join worker_receipt w using(operation_id)`;
			const [{ count: workerReceiptCount }] =
				await db`select count(*)::int as count from worker_receipt`;
			check(
				receipts.length === calls + 3 && workerReceiptCount === 3,
				"Unexpected receipt count",
			);

			let rootCompute = 0;
			let peerCompute = 0;
			let discoverCount = 0;
			let delegateCount = 0;
			let messageCount = 0;
			let spent = 0;
			let held = 0;
			for (const row of receipts) {
				check(
					typeof row.operation_id === "string" &&
						row.operation_id.length > 0 &&
						row.state === "settled" &&
						row.invalid === false &&
						row.held === 0 &&
						typeof row.spent === "number" &&
						Number.isSafeInteger(row.spent) &&
						row.spent >= 0 &&
						typeof row.evidence === "string" &&
						row.evidence.length > 0,
					"Unsettled or invalid receipt",
				);
				spent += row.spent;
				held += row.held;
				if (row.capability === "compute") {
					check(
						(row.task === task || row.task === delegation.branch) &&
							row.spent === 1 &&
							row.tool_evidence === null,
						"Invalid compute receipt",
					);
					if (row.task === task) rootCompute++;
					else peerCompute++;
				} else if (row.capability === "agents.discover") {
					const parsed = JSON.parse(row.tool_evidence ?? "null");
					check(
						row.task === task &&
							row.spent === 0 &&
							parsed &&
							!("error" in parsed) &&
							Array.isArray(parsed.peers) &&
							parsed.peers.length === 1 &&
							parsed.peers[0]?.agentId === peer.agentId,
						"Invalid discover receipt",
					);
					discoverCount++;
				} else if (row.capability === "agents.delegate") {
					const parsed = JSON.parse(row.tool_evidence ?? "null");
					check(
						row.task === task &&
							row.spent === 0 &&
							parsed?.kind === "delegation.requested" &&
							parsed?.branch === delegation.branch &&
							parsed?.event === delegation.id,
						"Invalid delegate receipt",
					);
					delegateCount++;
				} else if (row.capability === "agents.message") {
					const parsed = JSON.parse(row.tool_evidence ?? "null");
					check(
						row.task === delegation.branch &&
							row.spent === 0 &&
							parsed?.kind === "work.completed" &&
							parsed?.branch === delegation.branch &&
							parsed?.event === reopened.id,
						"Invalid message receipt",
					);
					messageCount++;
				} else {
					throw Error(`Unexpected receipt capability: ${row.capability}`);
				}
			}

			check(
				rootCompute === rootCalls &&
					peerCompute === peerCalls &&
					discoverCount === 1 &&
					delegateCount === 1 &&
					messageCount === 1 &&
					held === 0 &&
					spent === calls &&
					spent <= budget,
				"Settled cost or receipt count mismatch",
			);

			result = {
				revision: reopened.version,
				assertion: reopened.artifact,
				spent,
				held,
				calls,
			};
		},
	);

	check(result !== null, "Handoff did not produce a verified result");
	return result;
}
