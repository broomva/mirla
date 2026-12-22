// Disposable local child process for operational health supervisor integration tests.
// Implements the apps/worker/supervisor-process.ts JSON-lines wire protocol over
// local disposable PostgreSQL with zero external services or live model calls.
import { createInterface } from "node:readline";
import { SQL } from "bun";
import type { Change } from "../../packages/commitments/events";
import { type Execution, ExecutionDenied } from "../../packages/identity";
import { createWorker } from "./index";
import type { ChildWireRequest, ChildWireResponse } from "./supervisor-process";

export type HealthChildConfig = {
	readonly database: string;
	readonly mandateId: string;
	readonly direct: Execution;
	readonly source: Execution | null;
	readonly hex: string;
	readonly attempt: number;
	readonly leaseMs: number;
	readonly behavior:
		| "healthy-idle"
		| "crash-once-then-recover"
		| "always-crash"
		| "authority-check"
		| "uncertain-effect";
};

function reply(payload: ChildWireResponse) {
	process.stdout.write(`${JSON.stringify(payload)}
`);
}

function classifyError(error: unknown): ChildWireResponse {
	if (error instanceof ExecutionDenied) return { ok: false, error: "denied" };
	if (error instanceof Error && error.name === "ProviderUnavailableError") {
		return { ok: false, error: "unavailable" };
	}
	return { ok: false, error: "error" };
}

async function main() {
	const socket = process.env.MIRLA_TEST_SOCKET;
	if (!socket?.startsWith("/")) {
		throw Error("Local disposable PostgreSQL socket required");
	}
	const raw = process.env.MIRLA_SUPERVISOR_CONFIG;
	if (!raw) throw Error("Missing MIRLA_SUPERVISOR_CONFIG");
	const config = JSON.parse(raw) as HealthChildConfig;

	const db = new SQL({
		path: socket,
		database: config.database,
		username: "synthetic",
		port: 5432,
	});
	const key = Buffer.from(config.hex, "hex");
	const identity = {
		async recheck(scope: Execution) {
			const [row] = await db`
				select a.role, a.state, a.paused, a.expires_at, a.work, a.notify, a.initiative, a.revision,
				       (select s.revision from identity_source s
				        where s.person_id=a.person_id and s.workspace_id=a.workspace_id
				          and s.goal_id=a.goal_id and s.source_id=${scope.sourceId} and s.active) as source_revision
				from identity_authority a
				where a.person_id=${scope.personId}
				  and a.workspace_id=${scope.workspaceId}
				  and a.goal_id=${scope.goalId}
				  and a.state='active'
				  and not a.paused
				  and a.expires_at > clock_timestamp()
			`;
			if (!row) return null;
			const expected =
				scope.sourceId === null
					? String(row.revision)
					: row.source_revision
						? `${row.revision}/${row.source_revision}`
						: null;
			if (!expected || expected !== scope.grantRevision) return null;
			return {
				role: row.role as "owner" | "editor" | "viewer",
				state: "active" as const,
				paused: false,
				expiresAt: new Date(row.expires_at),
				work: row.work === true,
				notify: row.notify === true,
				initiative: row.initiative === true,
			};
		},
	};

	const worker = createWorker(
		{
			db,
			clock: () => new Date(),
			key: () => key,
			leaseMs: config.leaseMs,
			start() {
				return {
					identity,
					profile: "local",
					model: {
						profile: "local",
						levels: new Map([["default", 1]]),
						async *stream(_context, dispatch) {
							await dispatch.guard();
							yield "idle";
							return {
								actual: 0,
								decision: {
									kind: "yield" as const,
									question: "Healthy idle yield",
								},
							};
						},
					},
					policy: async () => "allow",
					lookup: async () => null,
					tools: new Map(),
					delivery: {
						maximum: 1,
						async run() {
							throw Error("Unexpected outbound delivery in health child");
						},
					},
				};
			},
		},
		config.direct,
		config.source,
	);

	const shutdown = new AbortController();
	const lines = createInterface({ input: process.stdin });
	const onSignal = () => {
		shutdown.abort(Error("Terminated"));
		lines.close();
	};
	process.on("SIGTERM", onSignal);
	process.on("SIGINT", onSignal);

	try {
		process.stdout.write(
			`${JSON.stringify({ ready: true, pid: process.pid })}
`,
		);

		for await (const line of lines) {
			if (shutdown.signal.aborted) break;
			if (!line.trim()) continue;
			const request = JSON.parse(line) as ChildWireRequest;
			if (request.op === "shutdown") {
				reply({ ok: true, result: "stopped" });
				break;
			}
			try {
				if (request.op === "receive") {
					const change: Change = {
						...request.change,
						occurredAt: new Date(request.change.occurredAt),
					};
					const sig = Buffer.from(request.signature, "base64");
					const result = await worker.receive(change, sig);
					reply({ ok: true, result });
				} else if (request.op === "dispatch") {
					if (
						config.behavior === "always-crash" ||
						(config.behavior === "crash-once-then-recover" &&
							config.attempt === 1)
					) {
						// Simulate abrupt worker process loss before completing dispatch.
						process.exit(137);
					}
					if (config.behavior === "uncertain-effect") {
						reply({
							ok: true,
							result: { status: "uncertain", reason: "pending_receipt" },
						});
						continue;
					}
					const signal = AbortSignal.any([
						shutdown.signal,
						AbortSignal.timeout(5_000),
					]);
					const result = await worker.dispatch(signal, request.mode);
					reply({ ok: true, result });
				} else if (request.op === "next") {
					const items = await worker.next();
					reply({
						ok: true,
						result: items.map((item) => ({
							id: item.id,
							at: item.at ? item.at.toISOString() : null,
							expiresAt: item.expiresAt.toISOString(),
						})),
					});
				} else if (request.op === "recovery") {
					reply({ ok: true, result: null });
				}
			} catch (error) {
				reply(classifyError(error));
			}
		}
	} finally {
		lines.close();
		process.off("SIGTERM", onSignal);
		process.off("SIGINT", onSignal);
		await db.close();
	}
}

if (import.meta.main) await main();
