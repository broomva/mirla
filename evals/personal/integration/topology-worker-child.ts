// Disposable local child process entry point for portable topology harnesses:
// 1) mode="supervisor_worker": speaks apps/worker/supervisor-process ChildWireRequest/Response
//    for Topology 2 (separate local control and worker processes).
// 2) mode="simulated_remote_controller": speaks JSON-line RPC for Topology 3
//    (simulated remote controller process driving local sandbox host over Unix socket).
// Raw credentials are NEVER passed into this process's environment or IPC.
import { createInterface } from "node:readline";
import type {
	ChildWireRequest,
	ChildWireResponse,
} from "../../../apps/worker/supervisor-process";
import type { Change } from "../../../packages/commitments/events";
import { ExecutionDenied } from "../../../packages/identity";
import {
	createTopologyRuntime,
	type TopologyRuntimeConfig,
} from "./topology-runtime";

export interface TopologyChildEnvConfig
	extends Omit<TopologyRuntimeConfig, "brokerDirect" | "onLocalSandboxRun"> {
	mode: "supervisor_worker" | "simulated_remote_controller";
	brokerSocket: string;
	brokerHandle: string;
}

type ControllerRpcRequest =
	| ChildWireRequest
	| { op: "run_team_branch" }
	| { op: "probe_revoked" }
	| { op: "pid" };

function writeLine(value: unknown) {
	process.stdout.write(`${JSON.stringify(value)}
`);
}

async function main() {
	const raw = process.env.MIRLA_TOPOLOGY_CHILD_CONFIG;
	if (!raw) throw Error("Missing MIRLA_TOPOLOGY_CHILD_CONFIG");
	const config = JSON.parse(raw) as TopologyChildEnvConfig;

	const runtime = await createTopologyRuntime({
		...config,
		onLocalSandboxRun(info) {
			void runtime.db`
				insert into topology_audit_log(kind,pid,operation_id,payload)
				values('sandbox.local_env',${info.pid ?? process.pid},null,${JSON.stringify(info.envSnapshot)})`;
		},
	});

	const controller = new AbortController();
	process.once("SIGTERM", () => controller.abort(Error("SIGTERM")));
	process.once("SIGINT", () => controller.abort(Error("SIGINT")));

	writeLine({ ready: true, pid: process.pid });

	const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
	for await (const line of rl) {
		if (!line.trim()) continue;
		const req = JSON.parse(line) as ControllerRpcRequest;
		let response: ChildWireResponse;
		try {
			if (req.op === "shutdown") {
				await runtime.close();
				writeLine({ ok: true, result: null });
				process.exit(0);
			} else if (req.op === "pid") {
				response = { ok: true, result: { pid: process.pid } };
			} else if (req.op === "receive") {
				const change: Change = {
					...req.change,
					occurredAt: new Date(req.change.occurredAt),
				};
				const signature = Buffer.from(req.signature, "base64");
				const result = await runtime.receive(change, signature);
				if (
					config.crashAfterIntake &&
					config.attempt === 1 &&
					result.wakes.length > 0
				) {
					// Crash abruptly after durable intake commit so control/harness must spawn a fresh process.
					await runtime.close();
					process.exit(81);
				}
				response = { ok: true, result };
			} else if (req.op === "dispatch") {
				const result = await runtime.dispatch(controller.signal, req.mode);
				if (
					config.mode === "supervisor_worker" &&
					config.cohort === "team" &&
					result.status === "waiting"
				) {
					// Execute authorized peer branch inside worker process and complete parent wake.
					const branch = await runtime.runPendingTeamBranch(controller.signal);
					if (branch.ran) {
						const resumed = await runtime.dispatch(controller.signal, "wake");
						response = { ok: true, result: { status: resumed.status } };
					} else {
						response = { ok: true, result: { status: result.status } };
					}
				} else {
					response = { ok: true, result: { status: result.status } };
				}
			} else if (req.op === "run_team_branch") {
				const result = await runtime.runPendingTeamBranch(controller.signal);
				response = { ok: true, result };
			} else if (req.op === "probe_revoked") {
				const result = await runtime.probePostRevocation();
				response = { ok: true, result };
			} else if (req.op === "next") {
				const items = await runtime.next();
				response = {
					ok: true,
					result: items.map((item) => ({
						id: item.id,
						at: item.at ? item.at.toISOString() : null,
						expiresAt: item.expiresAt.toISOString(),
						reason: item.reason,
					})),
				};
			} else if (req.op === "recovery") {
				response = { ok: true, result: await runtime.recovery() };
			} else {
				response = { ok: false, error: "error" };
			}
		} catch (error) {
			if (error instanceof ExecutionDenied) {
				response = { ok: false, error: "denied" };
			} else {
				response = { ok: false, error: "error" };
			}
		}
		writeLine(response);
	}

	await runtime.close();
}

if (import.meta.main) {
	main().catch(() => {
		process.exit(1);
	});
}
