import type { Billing, Resource } from "../billing";
import type { createBroker, Request } from "../capabilities/broker";
import {
	type Assignment,
	type Goals,
	UnknownGoalOperation,
} from "../commitments/goals";
import type { createIdentity, Execution } from "../identity";

type Claim = NonNullable<Awaited<ReturnType<Goals["claim"]>>>;
export type Decision =
	| { kind: "call"; name: string; input: string }
	| { kind: "answer"; text: string }
	| { kind: "yield"; question: string }
	| { kind: "effort"; level: string };
export interface Context {
	assignment: Assignment;
	revision: number;
	events: string[];
	evidence: string[];
	artifacts: string[];
	questions: string[];
	recent: string[];
	capabilities: string[];
	effort: string[];
	level: string;
	elapsedMs: number;
	deadlineMs: number;
	leaseMs: number;
	mandateMs: number;
	resource: Resource;
	remaining: number;
	spent: number;
	held: number;
	unknown: number;
}
export interface Dispatch {
	id: string;
	signal: AbortSignal;
	maximum: number;
	// Adapters must fence again at commit and deduplicate by id.
	guard(source?: Execution): Promise<void>;
	// Only the trusted root worker supplies this to the delivery adapter.
	readonly deliverySource?: Execution;
	// Sample synchronously after lock waits. Both values are epoch milliseconds.
	commitWindow?(): { now: number; cutoff: number };
}
export interface EveModel {
	profile: string;
	levels: ReadonlyMap<string, number>;
	stream(
		context: Context,
		dispatch: Dispatch,
	): AsyncGenerator<string, { decision: Decision; actual: number }>;
}
export interface Observation {
	// A settled delivery that requires a fresh decision on a later wake.
	deferred?: true;
	evidence: string;
	artifact?: string;
}
export interface EveTool {
	maximum: number;
	run(
		input: string,
		dispatch: Dispatch,
	): Promise<Observation & { actual: number }>;
}

// Provisioning binds a source execution and an exact route outside model context.
export function brokerTool(
	broker: Pick<ReturnType<typeof createBroker>, "use">,
	source: Execution,
	request: Request,
	cost: number,
): EveTool {
	return {
		maximum: cost,
		async run(_, dispatch) {
			await dispatch.guard(source);
			const receipt = await broker.use(source, request, {
				id: dispatch.id,
				signal: dispatch.signal,
			});
			if (
				!reference(receipt.id) ||
				(receipt.outcome !== "denied" &&
					(receipt.outcome !== "completed" ||
						receipt.operation !== request.operation))
			)
				throw Error("Broker outcome requires reconciliation");
			return {
				actual: receipt.outcome === "denied" ? 0 : cost,
				evidence: JSON.stringify(receipt),
			};
		},
	};
}

type Proposal =
	| Extract<Decision, { kind: "call" | "answer" }>
	| { kind: "model"; level: string };
type Result = { failure: string } | { decision: Decision } | Observation;
export interface Proof {
	result: Result;
	actual: number;
}
export interface Runtime {
	goals: Pick<Goals, "available" | "checkpoint" | "start" | "recover">;
	billing: Pick<Billing, "inspect">;
	identity: Pick<ReturnType<typeof createIdentity>, "recheck">;
	model: EveModel;
	// Server-approved privacy, residency, capability and pricing profile.
	profile: string;
	tools: ReadonlyMap<string, () => EveTool>;
	delivery: EveTool;
	deferAnswer?(): Promise<boolean>;
	commitWindow?: Dispatch["commitWindow"];
	policy(
		proposal: Proposal,
		context: Context,
		signal: AbortSignal,
	): Promise<"allow" | "approval" | "deny">;
	lookup(id: string, signal: AbortSignal): Promise<Proof | null>;
	// Private diagnostics only. Deltas are provisional and never sent to a channel.
	delta?(chunk: string): void;
	// A bounded receiver may close its lease after a settled local tool call.
	finishCall?(
		name: string,
		observation: Observation,
	): Promise<"complete" | "declined" | null>;
	check?(
		observation: Observation,
		assignment: Assignment,
		signal: AbortSignal,
	): Promise<string | null>;
}
interface State {
	version: 1;
	profile: string;
	grant: string;
	agentId?: string;
	agentRevision?: string;
	task: string;
	revision: number;
	started: number;
	recent: string[];
	events: string[];
	level: string;
	pending?: { id: string; proposal: Proposal; revision?: number };
	decision?: Decision;
	reason: string;
}
function validDecision(d: Decision) {
	return (
		(d?.kind === "answer" && typeof d.text === "string") ||
		(d?.kind === "call" && reference(d.name) && typeof d.input === "string") ||
		(d?.kind === "yield" && reference(d.question)) ||
		(d?.kind === "effort" && reference(d.level))
	);
}
function validState(s: State) {
	const p = s.pending;
	return (
		Number.isSafeInteger(s.started) &&
		Number.isSafeInteger(s.revision) &&
		reference(s.level) &&
		reference(s.reason) &&
		Array.isArray(s.events) &&
		s.events.every(reference) &&
		Array.isArray(s.recent) &&
		s.recent.every((v) => typeof v === "string") &&
		(s.decision === undefined || validDecision(s.decision)) &&
		(p === undefined ||
			(p &&
				!s.decision &&
				reference(p.id) &&
				(p.revision === undefined || Number.isSafeInteger(p.revision)) &&
				(p.proposal?.kind === "model"
					? p.proposal.level === s.level
					: (p.proposal?.kind === "answer" || p.proposal?.kind === "call") &&
						validDecision(p.proposal))))
	);
}
export interface Turn {
	execution: Execution;
	claim: Claim;
	signal: AbortSignal;
	// Trusted intake filters idle or immaterial changes before inference.
	trigger: "request" | "change" | "idle";
}
function reference(value: unknown) {
	return (
		typeof value === "string" &&
		value.trim().length > 0 &&
		!/[\uD800-\uDFFF]/u.test(value) &&
		!value.includes("\0")
	);
}
function observation(result: Result): result is Observation {
	return (
		"evidence" in result &&
		reference(result.evidence) &&
		(result.artifact === undefined || reference(result.artifact))
	);
}
// Only the runtime can attest that dispatch never began. Adapter receipts
// must encode a decision, observation or failure, even at zero cost.
const undispatched = JSON.stringify({ undispatched: true });
const deniedDispatch = JSON.stringify({ undispatched: true, denied: true });
function encode(proof: Proof, proposal: Proposal, recovery = false) {
	const actual = proof.actual;
	const unresolved = { actual, evidence: null };
	try {
		const evidence = JSON.stringify(structuredClone(proof.result));
		if (!evidence) return unresolved;
		return decode(evidence, proposal, recovery)
			? { actual, evidence }
			: unresolved;
	} catch {
		return unresolved;
	}
}
function decode(
	evidence: string,
	proposal: Proposal,
	recovery = true,
): Result | null {
	try {
		const result: Result = JSON.parse(evidence);
		if (!result || typeof result !== "object" || Array.isArray(result))
			return null;
		const keys = Object.keys(result);
		const valid =
			"failure" in result
				? recovery && keys.length === 1 && reference(result.failure)
				: proposal.kind === "model"
					? keys.length === 1 &&
						"decision" in result &&
						validDecision(result.decision)
					: keys.every(
							(k) =>
								k === "evidence" ||
								k === "artifact" ||
								(k === "deferred" &&
									proposal.kind === "answer" &&
									"deferred" in result &&
									result.deferred === true),
						) && observation(result);
		return valid ? result : null;
	} catch {
		return null;
	}
}

// A stalled provider may ignore cancellation. Leave its charge unresolved
// until the trusted lookup supplies a receipt.
async function interruptible<T>(work: Promise<T>, signal: AbortSignal) {
	let interrupt: () => void = () => {};
	const cancelled = new Promise<never>((_, reject) => {
		interrupt = () => reject(signal.reason);
		signal.addEventListener("abort", interrupt, { once: true });
		if (signal.aborted) interrupt();
	});
	try {
		return await Promise.race([work, cancelled]);
	} finally {
		signal.removeEventListener("abort", interrupt);
	}
}

export async function run(runtime: Runtime, turn: Turn) {
	const { goals, billing, model } = runtime;
	const { execution: e, claim: c } = structuredClone({
		execution: turn.execution,
		claim: turn.claim,
	});
	const { lease, assignment, checkpoint } = c;
	const trigger = turn.trigger;
	if (trigger === "idle") return "idle";
	if (trigger !== "request" && trigger !== "change") return "denied";
	const signal = turn.signal;
	let restored: State | undefined;
	if (checkpoint) {
		try {
			restored = JSON.parse(checkpoint.progress);
		} catch {
			return "incompatible";
		}
		if (!restored || !validState(restored)) return "incompatible";
		// Only 014 can attribute a fieldless root. The next save replaces
		// its migration marker with the normal agent-bound runtime state.
		if (
			c.legacyAgentId &&
			restored.agentId === undefined &&
			restored.agentRevision === undefined
		) {
			restored.agentId = c.legacyAgentId;
		}
	}
	const state: State = restored ?? {
		version: 1,
		profile: runtime.profile,
		grant: e.grantRevision,
		agentId: e.agentId,
		agentRevision: e.agentRevision,
		task: lease.task,
		revision: lease.revision,
		started: Date.now(),
		recent: [],
		events: [],
		level: "default",
		reason: "admitted",
	};
	if (
		state.version !== 1 ||
		state.task !== lease.task ||
		!reference(state.profile) ||
		state.profile !== runtime.profile ||
		model.profile !== state.profile ||
		!model.levels.has("default") ||
		state.agentId !== e.agentId ||
		!!e.agentId !== !!e.agentRevision ||
		state.grant !== e.grantRevision
	)
		return "incompatible";
	const { evidence = [], artifacts = [], questions = [] } = checkpoint ?? {};
	// Keep the old operation bound to its original revision while new events accumulate.
	if (state.pending) state.pending.revision ??= state.revision;
	if (state.agentRevision !== e.agentRevision) {
		// Keep the mandate revision for an already dispatched answer.
		// Confirmed delivery ends that turn without sending a second answer.
		const dispatchedAnswer =
			state.pending?.proposal.kind === "answer" && state.reason === "dispatch";
		if (state.pending && !dispatchedAnswer) state.pending.revision = 0;
		state.agentRevision = e.agentRevision;
		state.revision = 0;
	}
	if (state.revision !== lease.revision) {
		state.revision = lease.revision;
		if (!state.pending) state.level = "default";
		state.recent = [];
		state.events = [];
		delete state.decision;
	}
	state.events = [...new Set([...state.events, ...c.events])];
	function note(message: string) {
		state.recent = [...state.recent.slice(-7), message];
	}
	function resetEffort(reason: "Blocked" | "Denied") {
		if (state.level !== "default") note(`${reason} effort: ${state.level}`);
		state.level = "default";
	}
	function save(reason: string, release = false) {
		// A deferred wait must preserve the pending operation's journal phase.
		const deferred = reason === "uncertain" || reason === "interrupted";
		if (!(deferred && state.pending)) state.reason = reason;
		return goals.checkpoint(
			e,
			lease,
			{ progress: JSON.stringify(state), evidence, artifacts, questions },
			release
				? reason === "complete"
					? "complete"
					: { reason, at: null }
				: undefined,
		);
	}
	async function authorized(execution = e) {
		signal.throwIfAborted();
		const a = await interruptible(runtime.identity.recheck(execution), signal);
		return (
			a?.work === true &&
			a.paused === false &&
			a.state === "active" &&
			(a.role === "owner" || a.role === "editor") &&
			a.expiresAt instanceof Date &&
			a.expiresAt.getTime() > Date.now() &&
			(trigger !== "change" ||
				(a.initiative === true &&
					assignment.capabilities.includes("initiative"))) &&
			a
		);
	}
	function callable(name: string) {
		return (
			!["compute", "notify", "initiative"].includes(name) &&
			runtime.tools.has(name)
		);
	}
	async function context(): Promise<Context> {
		const { receipts, balances } = await interruptible(
			billing.inspect(e),
			signal,
		);
		const now = Date.now();
		let spent = 0,
			held = 0,
			unknown = 0;
		for (const r of receipts) {
			if (r.resource !== c.resource) continue;
			spent += r.spent ?? 0;
			held += r.held;
			if (r.state === "pending") unknown += r.held;
		}
		return structuredClone({
			assignment,
			revision: lease.revision,
			events: state.events,
			evidence,
			artifacts,
			questions,
			recent: state.recent,
			capabilities: assignment.capabilities.filter(callable),
			effort: [...model.levels.keys()],
			level: state.level,
			elapsedMs: now - state.started,
			deadlineMs: c.deadline.getTime() - now,
			leaseMs: c.leaseEndsAt.getTime() - now,
			mandateMs: c.mandateExpiresAt.getTime() - now,
			resource: c.resource,
			spent,
			held,
			unknown,
			remaining: Math.min(
				await interruptible(goals.available(e, lease), signal),
				...balances
					.filter((b) => b.resource === c.resource)
					.map((b) => b.available),
			),
		});
	}
	async function accept(
		proposal: Proposal,
		result: Result,
		stale = false,
		recovering = false,
	) {
		// A previous answer settles its own operation only. Keep its receipt
		// in the ledger without projecting it into the revised assignment.
		if (stale && proposal.kind === "answer") {
			delete state.pending;
			return null;
		}
		if (proposal.kind === "model") state.level = "default";
		if ("failure" in result) {
			note(result.failure);
			delete state.pending;
			return null;
		}
		if (proposal.kind === "model") {
			if (!("decision" in result)) throw Error("Invalid model receipt");
			if (!stale) {
				const d = result.decision;
				if (validDecision(d)) state.decision = d;
				else note("Invalid response");
			}
		} else {
			if (!observation(result)) throw Error("Invalid effect receipt");
			if (!stale && proposal.kind === "call" && runtime.check) {
				try {
					signal.throwIfAborted();
					const discrepancy = await interruptible(
						runtime.check(
							structuredClone(result),
							structuredClone(assignment),
							signal,
						),
						signal,
					);
					signal.throwIfAborted();
					if (discrepancy) note(discrepancy);
				} catch (error) {
					if (signal.aborted) await stop("interrupted");
					throw error;
				}
			}
			if (!stale && proposal.kind === "call" && runtime.finishCall) {
				const finished = await runtime.finishCall(
					proposal.name,
					structuredClone(result),
				);
				if (finished) return finished;
			}
			evidence.push(result.evidence);
			if (result.artifact) artifacts.push(result.artifact);
		}
		delete state.pending;
		if (stale || proposal.kind !== "answer") return null;
		if ("deferred" in result && result.deferred) {
			// A recovered receipt may already have the wake it was waiting for.
			return recovering && c.events.length > 0 ? null : await stop("waiting");
		}
		return "answer";
	}
	// Billing validates usage against the durable reservation and freezes
	// the account on invalid reports. Preserve the operation for a corrected lookup.
	async function reconcile(
		id: string,
		lookup: Parameters<Goals["recover"]>[1],
		proposed = false,
	) {
		try {
			return await goals.recover(id, lookup, lease.task);
		} catch (error) {
			if (proposed && error instanceof UnknownGoalOperation)
				return undispatched;
			if (
				error instanceof Error &&
				error.message === "Usage requires reconciliation"
			)
				return null;
			throw error;
		}
	}
	async function stop(reason: string) {
		await save(reason, true);
		return reason;
	}
	async function admission() {
		try {
			const allowed = await authorized();
			if (!signal.aborted) return allowed ? null : "denied";
		} catch (error) {
			if (!signal.aborted) throw error;
		}
		// Release the lease without losing the pre-dispatch journal phase.
		await save("interrupted", true);
		return "interrupted";
	}
	try {
		const initial = await admission();
		if (initial) return initial;
		if (state.pending) {
			const { id, proposal } = state.pending;
			const revised = state.pending.revision !== lease.revision;
			let proof: string | null;
			if (state.reason === "proposed") {
				// Goals journals the reservation atomically. A replacement lease
				// fences the old worker before it can checkpoint dispatch.
				proof = await reconcile(
					id,
					async () => ({ actual: 0, evidence: undispatched }),
					true,
				);
			} else {
				let snapshot: Awaited<ReturnType<typeof billing.inspect>>;
				try {
					snapshot = await interruptible(billing.inspect(e), signal);
				} catch (error) {
					if (signal.aborted) return await stop("interrupted");
					throw error;
				}
				if (!snapshot.receipts.some((r) => r.operationId === id))
					return await stop(signal.aborted ? "interrupted" : "uncertain");
				proof = await reconcile(id, async (key) => {
					if (signal.aborted) return null;
					try {
						const found = await interruptible(
							runtime.lookup(key, signal),
							signal,
						);
						return found && encode(found, proposal, true);
					} catch (error) {
						if (signal.aborted) return null;
						throw error;
					}
				});
			}
			if (!proof)
				return await stop(signal.aborted ? "interrupted" : "uncertain");
			if (proof === undispatched || proof === deniedDispatch) {
				const wasDenied = proof === deniedDispatch || state.reason === "denied";
				// Retry only under the same mandate and through the full permission gate.
				if (revised) state.level = "default";
				else if (proposal.kind === "model" && wasDenied) resetEffort("Denied");
				else if (proposal.kind === "call" && wasDenied)
					note(`Denied: ${proposal.name}`);
				else if (proposal.kind !== "model") state.decision = proposal;
				delete state.pending;
			} else {
				const result = decode(proof, proposal);
				if (!result) return await stop("uncertain");
				const finished = await accept(proposal, result, revised, true);
				if (finished === "answer") return await stop("complete");
				if (finished) return finished;
			}
		}
		if (!model.levels.has(state.level)) {
			state.level = "default";
			note("Unsupported effort");
		}
		while (true) {
			const stopped = await admission();
			if (stopped) return stopped;
			const decision = state.decision;
			delete state.decision;
			if (decision?.kind === "yield") {
				questions.push(decision.question);
				return await stop("waiting");
			}
			if (decision?.kind === "effort") {
				if (model.levels.has(decision.level)) state.level = decision.level;
				else note("Unsupported effort");
				continue;
			}
			const proposal: Proposal = decision ?? {
				kind: "model",
				level: state.level,
			};
			// A later wake must reconsider the answer against new evidence.
			if (
				proposal.kind === "answer" &&
				runtime.deferAnswer &&
				(await interruptible(runtime.deferAnswer(), signal))
			)
				return await stop("waiting");
			const capability =
				proposal.kind === "model"
					? "compute"
					: proposal.kind === "answer"
						? "notify"
						: proposal.name;
			async function permission() {
				try {
					const authority = await authorized();
					if (
						!authority ||
						signal.aborted ||
						!assignment.capabilities.includes(capability) ||
						(proposal.kind === "answer" && authority.notify !== true) ||
						(proposal.kind === "call" && !callable(proposal.name))
					)
						return "deny";
					const input = await context();
					if (signal.aborted) return "deny";
					return await interruptible(
						runtime.policy(structuredClone(proposal), input, signal),
						signal,
					);
				} catch (error) {
					if (signal.aborted) return "deny";
					throw error;
				}
			}
			const permissionResult = await permission();
			if (signal.aborted) {
				state.decision = decision;
				return await stop("interrupted");
			}
			if (permissionResult !== "allow") {
				if (permissionResult === "approval") {
					state.decision = decision;
					return await stop("approval");
				}
				if (proposal.kind === "model") {
					resetEffort("Denied");
					return await stop("denied");
				}
				note(`Denied: ${capability}`);
				continue;
			}
			const tool =
				proposal.kind === "call"
					? runtime.tools.get(proposal.name)?.()
					: proposal.kind === "answer"
						? runtime.delivery
						: undefined;
			const maximum =
				proposal.kind === "model"
					? model.levels.get(state.level)
					: tool?.maximum;
			if (!maximum || !Number.isSafeInteger(maximum) || maximum < 1)
				throw Error("Invalid bound");
			const id = crypto.randomUUID();
			state.pending = { id, proposal, revision: lease.revision };
			await save("proposed");
			if (signal.aborted) {
				delete state.pending;
				state.decision = decision;
				return await stop("interrupted");
			}
			try {
				if (!(await goals.start(e, lease, id, capability, maximum))) {
					delete state.pending;
					state.decision = decision;
					if (proposal.kind === "model") resetEffort("Blocked");
					return await stop("blocked");
				}
			} catch (error) {
				if (
					!(error instanceof Error) ||
					![
						"Share unavailable",
						"Budget unavailable",
						"Operation unavailable",
					].includes(error.message)
				)
					throw error;
				delete state.pending;
				state.decision = decision;
				if (proposal.kind === "model") resetEffort("Denied");
				return await stop("budget");
			}
			const denied = new Error("Dispatch denied");
			const approval = new Error("Dispatch requires approval");
			async function guard(source?: Execution) {
				signal.throwIfAborted();
				if (
					source !== undefined &&
					(!source ||
						(source.sourceId !== null && !reference(source.sourceId)) ||
						!reference(source.grantRevision) ||
						source.agentId !== e.agentId ||
						source.agentRevision !== e.agentRevision ||
						source.personId !== e.personId ||
						source.workspaceId !== e.workspaceId ||
						source.goalId !== e.goalId ||
						(e.sourceId !== null
							? source.sourceId !== e.sourceId ||
								source.grantRevision !== e.grantRevision
							: source.sourceId === null
								? source.grantRevision !== e.grantRevision
								: !source.grantRevision.startsWith(e.grantRevision + "/") ||
									!reference(
										source.grantRevision.slice(e.grantRevision.length + 1),
									)))
				)
					throw denied;
				const verdict = await permission();
				signal.throwIfAborted();
				if (verdict === "approval") throw approval;
				if (verdict !== "allow") throw denied;
				await save("dispatch");
				signal.throwIfAborted();
				if (source && !(await authorized(source))) throw denied;
				signal.throwIfAborted();
			}
			// Only the first adapter guard can prove a commit was never authorized.
			// A later failure after a successful guard still requires reconciliation.
			let enteredGuard = false;
			let authorizedCommit = false;
			const rejected = new Error("Commit guard rejected");
			let cause: unknown;
			const dispatch: Dispatch = {
				commitWindow() {
					const live = runtime.commitWindow?.();
					return {
						now: Math.max(Date.now(), live?.now ?? -Infinity),
						cutoff: Math.min(
							c.deadline.getTime(),
							c.mandateExpiresAt.getTime(),
							live?.cutoff ?? Infinity,
						),
					};
				},
				id,
				signal,
				maximum,
				async guard(source) {
					try {
						enteredGuard = true;
						await guard(source);
						// Abort can win the race with the adapter promise. Never
						// authorize a commit after cancellation released its hold.
						signal.throwIfAborted();
						authorizedCommit = true;
					} catch (error) {
						if (!authorizedCommit) {
							cause = error;
							throw rejected;
						}
						throw error;
					}
				},
			};
			let proof: Proof;
			let invoked = false;
			try {
				await guard();
				if (proposal.kind === "model") {
					const input = await context();
					signal.throwIfAborted();
					invoked = true;
					const stream = model.stream(input, dispatch);
					try {
						signal.throwIfAborted();
						let chunk = await interruptible(stream.next(), signal);
						while (!chunk.done) {
							signal.throwIfAborted();
							// A stream that has emitted output may already incur charges.
							authorizedCommit = true;
							runtime.delta?.(chunk.value);
							signal.throwIfAborted();
							chunk = await interruptible(stream.next(), signal);
						}
						const { actual, ...result } = chunk.value;
						proof = { actual, result };
					} catch (error) {
						// A stalled pull can block return indefinitely. Preserve the original failure.
						const iterator: AsyncGenerator<string, unknown> = stream;
						void Promise.resolve()
							.then(() => iterator.return(undefined))
							.catch(() => {});
						throw error;
					}
				} else {
					if (!tool) throw Error("Unavailable tool");
					invoked = true;
					const { actual, ...result } = await interruptible(
						tool.run(
							proposal.kind === "answer" ? proposal.text : proposal.input,
							dispatch,
						),
						signal,
					);
					proof = { actual, result };
				}
			} catch (error) {
				if (
					!invoked ||
					(!authorizedCommit &&
						(error === rejected || (enteredGuard && signal.aborted)))
				) {
					// Keep the proposal checkpointed until the next lease reads the
					// durable outcome, including a crash between settlement and stop.
					const failure = error === rejected ? cause : error;
					const evidence = failure === denied ? deniedDispatch : undispatched;
					const outcome = await reconcile(id, async () => ({
						actual: 0,
						evidence,
					}));
					if (outcome !== evidence) return await stop("uncertain");
					if (signal.aborted) return await stop("interrupted");
					if (failure === approval) return await stop("approval");
					if (failure === denied) return await stop("denied");
					throw failure;
				}
				await reconcile(id, async () => null);
				return await stop(signal.aborted ? "interrupted" : "uncertain");
			}
			const encoded = encode(proof, proposal);
			const committed = await reconcile(id, async () => encoded);
			const result = committed && decode(committed, proposal);
			if (!result) return await stop("uncertain");
			const finished = await accept(proposal, result);
			if (finished === "answer") return await stop("complete");
			if (finished) return finished;
			await save("observed");
		}
	} catch (error) {
		if (
			signal.aborted ||
			(error instanceof Error &&
				["Stale lease", "Goal access denied", "Credential expired"].includes(
					error.message,
				))
		)
			return "interrupted";
		throw error;
	}
}
