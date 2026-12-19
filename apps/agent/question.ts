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

export interface AgentQuestion
	extends Omit<PeerDecision, "root" | "lease" | "operation"> {
	deadline: Date;
	prepare(turn: Turn): PeerWork;
}

type Local = ReturnType<Host["start"]>;
const name = "records.ask";
const ask = { kind: "call", name, input: "{}" } as const;
function marker(value: string) {
	return /^\{"asked":"([a-f0-9-]{36})"\}$/.exec(value)?.[1];
}

// Only the tool operation is checkpointed. Reopen its linked result under the
// current claim on every inference, including after a change of claimant.
export function withQuestion(
	db: SQL,
	turn: Turn,
	route: AgentQuestion,
	local: Local,
): Local {
	const {
		execution: root,
		claim: { lease },
		signal,
	} = turn;
	const { cause, base, revision } = route;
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
			current: (tx) => route.current(tx),
			accepts: (f) => route.accepts(f),
		};
	}
	const tools = new Map(local.tools);
	tools.set(name, () => ({
		maximum: 1,
		async run(input, d) {
			await d.guard(root);
			if (
				!/^\s*\{\s*\}\s*$/.test(input) ||
				!(await db.begin((tx) =>
					admitPeerDecision(tx, request(d.id), deadline),
				))
			)
				return { actual: 0, evidence: "Question unavailable" };
			return { actual: 0, evidence: JSON.stringify({ asked: d.id }) };
		},
	}));
	async function read(id: string, context: Context) {
		if (
			(await local.policy({ ...ask }, structuredClone(context), signal)) !==
			"allow"
		)
			return null;
		signal.throwIfAborted();
		const finding = await db.begin((tx) => confirmedPeer(tx, request(id)));
		return finding ? JSON.stringify({ answered: id, ...finding }) : null;
	}
	// A model adapter guards immediately before contact. Fail its first guard
	// through the runtime policy so a withdrawn projection releases the hold.
	// Only a fresh decision made without a projection can establish independence.
	// A recovered proposal has no such in-memory proof.
	let independent = false;
	let exposed: { id: string; value: string } | undefined;
	return {
		...local,
		tools,
		async finishCall(tool, observation) {
			const id = tool === name && marker(observation.evidence);
			if (id)
				await settlePeerDecision(db, request(id), () => route.prepare(turn));
			return local.finishCall?.(tool, observation) ?? null;
		},
		async policy(proposal, c, s) {
			if (proposal.kind === "answer") return "deny";
			const allowed = await local.policy(proposal, c, s);
			if (allowed !== "allow") return allowed;
			// A checkpointed tool proposal can outlive the inference that made it.
			if (proposal.kind !== "model" && !independent) {
				const id = c.evidence.map(marker).reverse().find(Boolean);
				if (id && !(await read(id, c))) return "deny";
			}
			if (exposed && (await read(exposed.id, c)) !== exposed.value)
				return "deny";
			return "allow";
		},
		model: {
			profile: local.model.profile,
			levels: local.model.levels,
			async *stream(c, d) {
				const id = c.evidence.map(marker).reverse().find(Boolean);
				if (!id) return yield* local.model.stream(c, d);
				const value = await read(id, c);
				const evidence = c.evidence.map((item) =>
					marker(item) === id
						? (value ?? "No verified peer confirmation")
						: item,
				);
				independent = value === null;
				if (value) exposed = { id, value };
				try {
					const result = yield* local.model.stream({ ...c, evidence }, d);
					if (value && (await read(id, c)) !== value)
						return {
							actual: result.actual,
							decision: {
								kind: "yield",
								question: "Peer confirmation unavailable",
							},
						};
					return result;
				} finally {
					exposed = undefined;
				}
			},
		},
	};
}
