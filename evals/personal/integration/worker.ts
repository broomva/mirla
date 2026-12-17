// Fixed local scenarios. The terminal session owns history across isolated worker journeys.
import assert from "node:assert/strict";
import { call, messages, scripted, wait } from "../../../apps/worker/handoff";
import {
	type JourneyReport,
	runSyntheticTeamJourney,
} from "../../../apps/worker/journey";
import { gradeMeeting } from "../../../apps/worker/meeting-grade";

const commands = ["brief", "correct", "quiet"];
const history: string[] = [];
let session: string | undefined;
type Event =
	| "request.accepted"
	| "worker.started"
	| "root.decided"
	| "peer.decided"
	| "worker.returned"
	| "ledger.checked"
	| "delivery.checked"
	| "silence.checked";

type Storage = JourneyReport["storageVerification"];
export function requireProof(
	saved: Pick<
		Storage["reopenedDeliveries"][number],
		"reopened" | "matchesText" | "peerBlocked" | "operationId" | "resultId"
	>,
	citation: Pick<Storage["citedEvidence"][number], "verified" | "current">,
) {
	for (const flag of [
		saved.reopened,
		saved.matchesText,
		saved.peerBlocked,
		citation.verified,
		citation.current,
	])
		assert.equal(flag, true, "Missing affirmative storage proof");
	for (const id of [saved.operationId, saved.resultId])
		assert(
			typeof id === "string" && id.trim().length > 0,
			"Missing delivery identifier",
		);
}

async function exchange(line: string) {
	const request = JSON.parse(line);
	const turn = history.length + 1;
	assert(
		typeof request.session === "string" &&
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
				request.session,
			),
	);
	session ??= request.session;
	// Compare the complete frame before dispatch. Parsing alone discards duplicate keys.
	assert(turn <= commands.length);
	const command = commands[turn - 1];
	assert.equal(line, JSON.stringify({ session, turn, command }));
	history.push(command);
	const events: Event[] = ["request.accepted"];
	const artifact =
		turn === 1
			? "Meeting room Juniper, 14:30 UTC."
			: "Meeting room Willow, 14:30 UTC.";
	let observed: string[] | undefined;
	let step = 0;
	events.push("worker.started");
	const report = await runSyntheticTeamJourney(
		{
			root: scripted((c) => {
				const prefix = JSON.parse(c.assignment.outcome);
				assert.deepEqual(prefix, history);
				observed = prefix;
				events.push("root.decided");
				if (prefix.at(-1) === "quiet") return wait;
				if (
					messages(c)?.some(
						(m: { kind: string }) => m.kind === "work.completed",
					)
				)
					return {
						kind: "answer",
						text:
							prefix.at(-1) === "correct"
								? "Meeting room Willow, 14:30 UTC."
								: "Meeting room Juniper, 14:30 UTC.",
					};
				if (step++ === 0) return call("agents.discover", {});
				if (step === 2)
					return call("agents.delegate", {
						recipient: JSON.parse(c.evidence[0]).peers[0].agentId,
						requestId: "verify",
						inputs: c.assignment.inputs,
						outcome: "Check the room and time",
						stop: "One citation",
						share: 10,
					});
				return wait;
			}),
			peer: scripted((c) => {
				events.push("peer.decided");
				return call("agents.message", {
					requestId: "finding",
					cause: messages(c)[0].id,
					kind: "work.completed",
					resource: "report",
					version: c.assignment.inputs.report,
				});
			}),
		},
		{
			request: { outcome: JSON.stringify(history), artifact },
			grade: gradeMeeting,
		},
	);
	events.push("worker.returned");
	const { ledger, replay, storageVerification: storage } = report;
	assert(
		observed &&
			ledger.held === 0 &&
			ledger.pendingReceipts === 0 &&
			ledger.spend > 0,
	);
	assert.equal(ledger.inferences.total, report.decisions.length);
	assert.deepEqual(
		[
			replay.extraInferences,
			replay.extraSpend,
			replay.extraHeld,
			replay.extraReceipts,
			replay.extraEvents,
			replay.extraNotices,
		],
		[0, 0, 0, 0, 0, 0],
	);
	events.push("ledger.checked");
	const quiet = turn === 3;
	assert.equal(ledger.notices.length, quiet ? 0 : 1);
	assert.equal(storage.reopenedDeliveries.length, quiet ? 0 : 1);
	const [saved] = storage.reopenedDeliveries;
	const [notice] = ledger.notices;
	if (quiet) {
		assert.equal(report.outcome, "yielded");
		events.push("silence.checked");
	} else {
		assert.equal(saved.outcome, "accepted");
		assert(
			notice.outcome === "accepted" &&
				notice.operationId === saved.operationId &&
				notice.resultId === saved.resultId &&
				notice.text === saved.text,
		);
		assert.equal(storage.citedEvidence.length, 1);
		const [citation] = storage.citedEvidence;
		requireProof(saved, citation);
		assert(
			citation.version === report.version && citation.artifact === artifact,
		);
		events.push("delivery.checked");
	}
	return {
		session,
		turn,
		history: observed,
		events,
		mode: "scripted",
		outcome: report.outcome,
		grade: report.taskCorrectness,
		spent: ledger.spend,
		held: ledger.held,
		pending: ledger.pendingReceipts,
		delivery: notice?.text ?? null,
		text: saved?.text ?? "",
	};
}

if (import.meta.main) {
	try {
		assert(
			/^\/tmp\/mirla\.[0-9a-f]{32}$/.test(process.env.MIRLA_TEST_SOCKET ?? ""),
		);
		// Bun can yield one final empty record after the last newline.
		let ended = false;
		for await (const line of console) {
			assert(!ended);
			if (line === "") {
				assert.equal(history.length, commands.length);
				ended = true;
				continue;
			}
			console.log(JSON.stringify(await exchange(line)));
		}
		assert.equal(history.length, commands.length);
	} catch {
		console.error("Synthetic worker replay failed");
		process.exitCode = 1;
	}
}
