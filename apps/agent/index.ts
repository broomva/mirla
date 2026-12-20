import type { Execution } from "../../packages/identity";
import type {
	Context,
	Decision,
	Dispatch,
	EveTool,
	Runtime,
} from "../../packages/runtime";
import { digest } from "../../packages/sandbox";
import { createWorker, type Host } from "../worker";
import { type Computer, compute } from "./computer";
import { type AgentQuestion, questionEvidence, withQuestion } from "./question";
import {
	MAX_RESULT_BYTES,
	type ReadServices,
	readers,
	serializeFeedback,
	verifyRevision,
	workspaceReader,
} from "./reads";
import {
	type AgentRecords,
	recordEvidence,
	withFindingJournal,
	withRecords,
} from "./records";

type Adapters = Pick<
	Runtime,
	"identity" | "profile" | "model" | "policy" | "lookup"
> & {
	// Only a trusted host can opt into a reply adapter for this turn.
	reply?: Runtime["delivery"];
};
export interface AgentHost
	extends Pick<Host, "db" | "key" | "leaseMs" | "clock" | "discovery"> {
	start(turn: Parameters<Host["start"]>[0]): Adapters;
}
type Services =
	| (ReadServices & {
			computer?: Computer;
			question?: AgentQuestion;
			records?: AgentRecords;
			file?: never;
	  })
	| {
			file: Pick<ReadServices["workspace"], "export">;
			computer?: never;
			question?: never;
			records?: never;
			workspace?: never;
			memory?: never;
			skills?: never;
	  };

function bounded(name: string, id: string, value: unknown) {
	const json = serializeFeedback(name, id, value);
	if (Buffer.byteLength(json) > MAX_RESULT_BYTES)
		throw Error("Result unavailable");
	return json;
}

function live(d: Dispatch) {
	d.signal.throwIfAborted();
	const window = d.commitWindow?.();
	if (!window || !(window.now < window.cutoff))
		throw Error("Expired operation");
}

// Check the submitted payload, not structural fields such as the decision kind.
// This catches literal copies, not paraphrases or a provider's later recall.
function copiesAssertion(decision: Decision, items: { assertion: string }[]) {
	const fields = Object.entries(decision ?? {}).filter(
		([key, value]) => key !== "kind" && typeof value === "string",
	);
	if (decision?.kind === "call") {
		// Compare JSON strings after normalizing equivalent escapes, retaining
		// the raw input check for duplicate keys and malformed payloads.
		try {
			fields.push(["input", JSON.stringify(JSON.parse(decision.input))]);
		} catch {
			// Do not journal an input that cannot be checked.
			return true;
		}
	}
	return items.some(
		({ assertion }) =>
			typeof assertion === "string" &&
			assertion.length > 0 &&
			fields.some(
				([key, text]) =>
					text.includes(assertion) ||
					(key === "input" &&
						text.includes(JSON.stringify(assertion).slice(1, -1))),
			),
	);
}

function local(
	adapters: Adapters,
	services: Services,
	execution: Execution,
): ReturnType<Host["start"]> {
	const { model, profile, identity, reply } = adapters;
	const reads = services.file
		? new Map([["workspace.read", workspaceReader(services.file, execution)]])
		: readers(services, execution);
	const tools = new Map<string, () => EveTool>();
	// This closure belongs to one lease. Durable observations carry no private payload.
	let pending: ((context: Context, d: Dispatch) => Promise<string>) | undefined;
	const computer = services.computer;
	type Refresh = () => Promise<string>;
	function register(
		name: string,
		prepare: (
			input: string,
			id: string,
			check: () => Promise<void>,
		) => Promise<Refresh>,
	) {
		tools.set(name, () => ({
			maximum: 1,
			async run(input, d) {
				// The first guard must propagate rejection so the runtime can release its hold.
				await d.guard(execution);
				const check = async () => {
					live(d);
					await d.guard(execution);
					live(d);
				};
				const id = d.id;
				const unavailable = JSON.stringify({ name, id, status: "unavailable" });
				try {
					live(d);
					const refresh = await prepare(input, id, check);
					await check();
					pending = async (context, next) => {
						const permitted = async () =>
							(await adapters.policy(
								{ kind: "call", name, input },
								structuredClone(context),
								next.signal,
							)) === "allow";
						try {
							live(next);
							if (!(await permitted())) return unavailable;
							live(next);
							const value = await refresh();
							if (!(await permitted())) return unavailable;
							live(next);
							return value;
						} catch {
							return unavailable;
						}
					};
					return {
						actual: 1,
						evidence: JSON.stringify({ name, id, status: "private" }),
					};
				} catch {
					return { actual: 1, evidence: unavailable };
				}
			},
		}));
	}
	for (const [name, read] of reads) {
		register(name, async (input, id) => {
			const fingerprint = digest(bounded(name, id, await read(input, id)));
			return async () => {
				// Rebuild for this request, including erasures and skill withdrawals.
				const current = bounded(name, id, await read(input, id));
				if (digest(current) !== fingerprint) throw Error("Result changed");
				return current;
			};
		});
	}
	if (computer)
		register("computer.run", async (input, id, check) => {
			const value = bounded(
				"computer.run",
				id,
				await compute(computer, services.workspace, execution, input, check),
			);
			// Only validated inputs reach this point. Never rerun the program.
			const { inputs } = JSON.parse(input);
			return async () => {
				for (const pin of inputs) {
					const file = await services.workspace.export(
						structuredClone(execution),
						pin.revisionId,
					);
					verifyRevision(file, pin.revisionId, pin.sha256);
				}
				return value;
			};
		});
	return {
		profile,
		identity,
		tools,
		policy: (proposal, context, signal) =>
			proposal.kind === "answer" && !reply
				? Promise.resolve("deny")
				: adapters.policy(proposal, context, signal),
		lookup: (id, signal) => adapters.lookup(id, signal),
		delivery: reply ?? {
			maximum: 1,
			async run() {
				throw Error("No delivery route");
			},
		},
		model: {
			profile: model.profile,
			levels: model.levels,
			async *stream(context, d) {
				const result = pending;
				pending = undefined;
				if (!result) return yield* model.stream(context, d);
				// A successful guard marks the inference as potentially billed.
				// Refresh first so a denial during the read is still pre-contact.
				const feedback = await result(context, d);
				// Even unavailable feedback must pass the worker's live deadline and
				// cancellation guard. A pre-guard throw would leave the hold unresolved.
				await d.guard(execution);
				live(d);
				const output = yield* model.stream(
					{ ...context, recent: [...context.recent, feedback] },
					d,
				);
				// The runtime journals the decision before consulting action policy.
				// Recheck the exposed search while its exact fingerprint is still local.
				const { name, untrusted } = JSON.parse(feedback);
				if (
					name === "memory.search" &&
					untrusted?.items?.length &&
					((await result(context, d)) !== feedback ||
						copiesAssertion(output.decision, untrusted.items))
				)
					return {
						actual: output.actual,
						decision: { kind: "yield", question: "Memory unavailable" },
					};
				return output;
			},
		},
	};
}

export function createAgent(
	host: AgentHost,
	execution: Execution,
	services: Services,
	files: Execution | null = null,
) {
	if ("file" in services) {
		if (
			typeof services.file?.export !== "function" ||
			["workspace", "memory", "skills", "computer", "question", "records"].some(
				(key) => key in services,
			)
		)
			throw Error("Expected an isolated file reader");
		services = { file: services.file };
	}
	const { db, clock, key, leaseMs, discovery } = host;
	const records = services.records
		? structuredClone(services.records)
		: undefined;
	return createWorker(
		{
			db,
			clock,
			key,
			leaseMs,
			discovery,
			start(turn) {
				const scope = structuredClone(turn.execution);
				const question = services.question;
				const hasRecords =
					records || turn.claim.checkpoint?.evidence.some(recordEvidence);
				const hasQuestion =
					question || turn.claim.checkpoint?.evidence.some(questionEvidence);
				if (!hasQuestion && !hasRecords)
					return local(host.start(turn), services, scope);
				const claim = structuredClone(turn.claim);
				const bound = { ...turn, execution: scope, claim };
				const adapters = host.start(turn);
				const base = local({ ...adapters, reply: undefined }, services, scope);
				const runtime = hasQuestion
					? withQuestion(db, bound, question, base)
					: base;
				return withFindingJournal(
					claim.checkpoint?.evidence ?? [],
					hasRecords
						? withRecords(db, bound, records, runtime, base.policy)
						: runtime,
				);
			},
		},
		execution,
		files,
	);
}
