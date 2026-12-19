import type { SQL } from "bun";
import type { Context, Turn } from "../../packages/runtime";
import type { Host } from "../worker";
import {
	admitPeerDecision,
	confirmedPeer,
	type PeerDecision,
	type PeerWork,
	settlePeerDecision,
} from "../worker/peer-decision";
import { withProjection } from "./projection";

export interface AgentQuestion
	extends Omit<PeerDecision, "root" | "lease" | "operation"> {
	deadline: Date;
	prepare(turn: Turn): PeerWork;
}

type Local = ReturnType<Host["start"]>;
const name = "records.ask";
const ask = { kind: "call", name, input: "{}" } as const;
export function questionEvidence(value: string) {
	return /^\{"asked":"([a-f0-9-]{36})"\}$/.exec(value)?.[1];
}

// Only the tool operation is checkpointed. Reopen its linked result under the
// current claim on every inference, including after a change of claimant.
export function withQuestion(
	db: SQL,
	turn: Turn,
	route: AgentQuestion | undefined,
	local: Local,
): Local {
	const {
		execution: root,
		claim: { lease },
	} = turn;
	const projection = {
		marker: questionEvidence,
		unavailable: "No verified peer confirmation",
		changed: "Peer confirmation unavailable",
	};
	// A saved dependency survives removal of the tool and its host policy.
	if (!route)
		return withProjection(local, { ...projection, read: async () => null });
	const active = route;
	const { cause, base, revision } = active;
	const peer = structuredClone(route.peer);
	const deadline = new Date(route.deadline);
	function request(operation: string): PeerDecision {
		return {
			root,
			lease,
			operation,
			peer,
			cause,
			base,
			revision,
			current: (tx) => active.current(tx),
			accepts: (f) => active.accepts(f),
		};
	}
	const tools = new Map(local.tools);
	tools.set(name, () => ({
		maximum: 1,
		async run(input, d) {
			await d.guard(root);
			if (
				!/^[ \t\r\n]*\{[ \t\r\n]*\}[ \t\r\n]*$/.test(input) ||
				!(await db.begin((tx) =>
					admitPeerDecision(tx, request(d.id), deadline),
				))
			)
				return { actual: 0, evidence: "Question unavailable" };
			return { actual: 0, evidence: JSON.stringify({ asked: d.id }) };
		},
	}));
	async function read(id: string, context: Context, signal: AbortSignal) {
		if (
			(await local.policy({ ...ask }, structuredClone(context), signal)) !==
			"allow"
		)
			return null;
		signal.throwIfAborted();
		const finding = await db.begin((tx) => confirmedPeer(tx, request(id)));
		signal.throwIfAborted();
		return finding ? JSON.stringify({ answered: id, ...finding }) : null;
	}
	return withProjection(
		{
			...local,
			tools,
			async finishCall(tool, observation) {
				const id = tool === name && questionEvidence(observation.evidence);
				if (id)
					await settlePeerDecision(db, request(id), () =>
						route.prepare({
							...turn,
							execution: structuredClone(root),
							claim: structuredClone(turn.claim),
						}),
					);
				return local.finishCall?.(tool, observation) ?? null;
			},
		},
		{
			...projection,
			read,
		},
	);
}
