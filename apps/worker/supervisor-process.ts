// Disposable local child-process adapter implementing SupervisorSession.
// No installed service, background daemon, or external transport.
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import type { Change } from "../../packages/commitments/events";
import { ExecutionDenied } from "../../packages/identity";
import type { ProcessSignalInput } from "./health";
import {
	ProviderUnavailableError,
	SupervisorChildLostError,
	type SupervisorDispatchMode,
	type SupervisorDispatchResult,
	type SupervisorReceiveResult,
	type SupervisorScheduleItem,
	type SupervisorSession,
} from "./supervisor";

export type ChildWireRequest =
	| {
			op: "receive";
			change: {
				id: string;
				resource: string;
				version: number;
				occurredAt: string;
				parent: string | null;
			};
			signature: string;
	  }
	| { op: "dispatch"; mode: SupervisorDispatchMode }
	| { op: "next" }
	| { op: "recovery" }
	| { op: "shutdown" };

export type ChildWireResponse =
	| { ok: true; result: unknown }
	| { ok: false; error: "denied" | "unavailable" | "error" };

// Only protocol outcomes may reach supervisor events. Free-form reasons and
// parser diagnostics can include private child data.
const dispatchStatuses = new Set([
	"notified",
	"pending",
	"attention_pending",
	"limited",
	"quiet",
	"noted",
	"requested",
	"withheld",
	"complete",
	"idle",
	"waiting",
	"denied",
	"approval",
	"blocked",
	"budget",
	"interrupted",
	"uncertain",
	"reassess",
	"deferred",
	"declined",
	"incompatible",
	"error",
	"unavailable",
]);

function wireDate(value: unknown, field: "schedule" | "recovery"): Date {
	if (typeof value === "string") {
		const date = new Date(value);
		if (Number.isFinite(date.getTime()) && date.toISOString() === value)
			return date;
	}
	throw Error(`Invalid child ${field} timestamp`);
}

function isId(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}
function projectGaps(value: unknown): SupervisorReceiveResult["gaps"] {
	if (!Array.isArray(value)) throw Error("Invalid child gaps");
	return value.map((gap) => {
		if (
			!isId(gap?.subscription) ||
			!Number.isSafeInteger(gap.missing) ||
			gap.missing < 1
		)
			throw Error("Invalid child gaps");
		return { subscription: gap.subscription, missing: gap.missing };
	});
}

export interface ManagedChildSession extends SupervisorSession {
	readonly pid: number;
	kill(signal?: "SIGTERM" | "SIGKILL"): void;
}

export interface SpawnChildOptions {
	onProcessSignal?: (signal: ProcessSignalInput) => void | Promise<void>;
	entry: string;
	env: Record<string, string | undefined>;
	startupTimeoutMs?: number;
	requestTimeoutMs?: number;
}

async function waitWithTimeout<T>(
	promise: Promise<T>,
	ms: number,
	message: string | Error,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(typeof message === "string" ? Error(message) : message),
					ms,
				);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export async function spawnSupervisorChild(
	options: SpawnChildOptions,
	signal?: AbortSignal,
): Promise<ManagedChildSession> {
	signal?.throwIfAborted();
	const startupTimeoutMs = options.startupTimeoutMs ?? 8_000;
	const requestTimeoutMs = options.requestTimeoutMs ?? 12_000;
	for (const ms of [startupTimeoutMs, requestTimeoutMs]) {
		if (!Number.isInteger(ms) || ms < 1 || ms > 2147483647)
			throw new RangeError("Invalid child timeout");
	}
	const child = Bun.spawn([process.execPath, "--no-env-file", options.entry], {
		env: options.env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
	});

	const reader = createInterface({ input: Readable.from(child.stdout) });
	const lines = reader[Symbol.asyncIterator]();
	// Buffered replies can drain after the child exit callback.
	let exitReported = false;
	function report(phase: ProcessSignalInput["phase"]) {
		if (exitReported) return;
		if (phase === "exit") exitReported = true;
		try {
			void Promise.resolve(
				options.onProcessSignal?.({
					pid: child.pid,
					alive: phase !== "exit",
					phase,
					lastSeenAt: Date.now(),
				}),
			).catch(() => {});
		} catch {
			/* Observation cannot change execution. */
		}
	}
	let closed = false;
	let queue = Promise.resolve();

	let termination: Promise<void> | undefined;
	function terminate(timeoutMs = 1500) {
		termination ??= shutdownChild(timeoutMs);
		return termination;
	}
	async function shutdownChild(timeoutMs: number) {
		if (closed && child.exitCode !== null) return;
		closed = true;
		try {
			if (child.exitCode === null && child.signalCode === null) {
				child.stdin.write(`${JSON.stringify({ op: "shutdown" })}\n`);
				child.stdin.end();
			}
		} catch {
			// Ignore broken pipe on already exited child.
		}
		// Reserve the final third for forced termination and exit confirmation.
		const grace = Math.max(1, Math.floor(timeoutMs / 3));
		if (child.exitCode === null && child.signalCode === null) {
			try {
				await waitWithTimeout(child.exited, grace, "graceful");
			} catch {
				if (child.exitCode === null && child.signalCode === null) {
					child.kill("SIGTERM");
					try {
						await waitWithTimeout(child.exited, grace, "sigterm");
					} catch {
						if (child.exitCode === null && child.signalCode === null)
							child.kill("SIGKILL");
					}
				}
			}
		}
		await child.exited.catch(() => {});
		reader.close();
	}

	// Before the handshake there is no session for the host to close.
	const abortStartup = () => {
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
	};
	signal?.addEventListener("abort", abortStartup, { once: true });
	try {
		const readyLine = await waitWithTimeout(
			lines.next(),
			startupTimeoutMs,
			new SupervisorChildLostError("Child startup timed out", "startup"),
		);
		if (readyLine.done) {
			await terminate(500);
			const code = await child.exited;
			throw new SupervisorChildLostError(
				"Child exited before startup handshake",
				"startup",
				code,
				child.signalCode,
			);
		}
		let handshake: { ready?: boolean } | null;
		try {
			handshake = JSON.parse(readyLine.value);
		} catch {
			throw Error("Invalid child startup handshake");
		}
		signal?.throwIfAborted();
		if (handshake?.ready !== true)
			throw Error("Invalid child startup handshake");
		report("startup");
		void child.exited.then(
			() => report("exit"),
			() => {},
		);
	} catch (error) {
		await terminate(500);
		signal?.throwIfAborted();
		throw error;
	} finally {
		signal?.removeEventListener("abort", abortStartup);
	}

	async function rpc(
		phase: "receive" | "dispatch" | "next",
		payload: ChildWireRequest,
		callSignal?: AbortSignal,
	): Promise<unknown> {
		const run = async () => {
			if (closed || child.exitCode !== null || child.signalCode !== null) {
				throw new SupervisorChildLostError(
					"Child process already exited",
					phase,
					child.exitCode,
					child.signalCode,
				);
			}
			callSignal?.throwIfAborted();
			let framed = false;
			let malformed = false;
			const timeoutMessage = `Child ${phase} timed out`;
			let onAbort: (() => void) | undefined;
			const abortPromise = callSignal
				? new Promise<never>((_, reject) => {
						onAbort = () => {
							// The host closes synchronously on abort with its configured grace period.
							queueMicrotask(() => {
								if (!closed) void terminate().catch(() => {});
							});
							reject(callSignal.reason ?? Error("Aborted"));
						};
						callSignal.addEventListener("abort", onAbort, { once: true });
					})
				: null;

			try {
				child.stdin.write(`${JSON.stringify(payload)}\n`);
				const nextLine = lines.next();
				const entry = await waitWithTimeout(
					abortPromise ? Promise.race([nextLine, abortPromise]) : nextLine,
					requestTimeoutMs,
					timeoutMessage,
				);
				if (entry.done) {
					await terminate(500);
					const code = await child.exited;
					throw new SupervisorChildLostError(
						`Child exited during ${phase} (code=${code}, signal=${child.signalCode})`,
						phase,
						code,
						child.signalCode,
					);
				}
				malformed = true;
				const response = JSON.parse(entry.value) as ChildWireResponse;
				if (typeof response?.ok !== "boolean")
					throw Error("Malformed child response");
				malformed = false;
				framed = true;
				report(phase);
				if (response.ok) return response.result;
				if (response.error === "denied")
					throw new ExecutionDenied("Child denied operation");
				if (response.error === "unavailable")
					throw new ProviderUnavailableError();
				throw Error("Child operation failed");
			} catch (error) {
				if (callSignal?.aborted) throw callSignal.reason ?? Error("Aborted");
				if (framed || error instanceof SupervisorChildLostError) throw error;
				// Discard the stream after timeout or invalid JSON. A late line must
				// never become the response to a subsequent operation.
				// Parser exceptions may include child output. Retain only the failure category.
				const diagnostic = malformed
					? `Child sent malformed response during ${phase}`
					: error instanceof Error && error.message === timeoutMessage
						? timeoutMessage
						: `Child lost during ${phase}`;
				await terminate();
				if (child.exitCode !== null || child.signalCode !== null) {
					const code = await child.exited;
					throw new SupervisorChildLostError(
						`${diagnostic} (code=${code}, signal=${child.signalCode})`,
						phase,
						code,
						child.signalCode,
					);
				}
				throw error;
			} finally {
				if (callSignal && onAbort)
					callSignal.removeEventListener("abort", onAbort);
			}
		};

		const result = queue.then(run, run);
		queue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	return {
		pid: child.pid,
		kill(sig = "SIGKILL") {
			if (child.exitCode === null && child.signalCode === null) child.kill(sig);
		},
		async receive(change: Change, signature: Uint8Array) {
			const result = (await rpc("receive", {
				op: "receive",
				change: {
					id: change.id,
					resource: change.resource,
					version: change.version,
					occurredAt: change.occurredAt.toISOString(),
					parent: change.parent,
				},
				signature: Buffer.from(signature).toString("base64"),
			})) as SupervisorReceiveResult | null;
			if (!Array.isArray(result?.wakes) || !result.wakes.every(isId))
				throw Error("Invalid child wakes");
			return { wakes: result.wakes, gaps: projectGaps(result.gaps) };
		},
		async dispatch(
			callSignal: AbortSignal,
			mode: SupervisorDispatchMode = "wake",
		) {
			const result = (await rpc(
				"dispatch",
				{ op: "dispatch", mode },
				callSignal,
			)) as SupervisorDispatchResult | null;
			if (!result || !dispatchStatuses.has(result.status))
				throw Error("Invalid child dispatch status");
			return {
				status: result.status,
				...(result.gaps === undefined
					? {}
					: { gaps: projectGaps(result.gaps) }),
			};
		},
		async next(): Promise<SupervisorScheduleItem[]> {
			const raw = await rpc("next", { op: "next" });
			if (!Array.isArray(raw)) throw Error("Invalid child schedule");
			return raw.map((item) => {
				if (!isId(item?.id)) throw Error("Invalid child schedule item");
				return {
					id: item.id,
					at: item.at === null ? null : wireDate(item.at, "schedule"),
					expiresAt: wireDate(item.expiresAt, "schedule"),
					reason: "scheduled",
				};
			});
		},
		async nextRecoveryAt() {
			const raw = await rpc("next", { op: "recovery" });
			return raw === null ? null : wireDate(raw, "recovery");
		},
		close: terminate,
	};
}
