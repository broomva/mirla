import { SQL } from "bun";
import { createAgent } from "../../../apps/agent";
import type {
	DiscoveryRequest,
	DiscoveryUsage,
} from "../../../apps/worker/discovery-usage";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";

const fail = (message: string) => () => {
	throw Error(message);
};

const { database, source, direct, key, mode, operationId } =
	(await Bun.stdin.json()) as {
		database: string;
		source: Execution;
		direct: Execution;
		key: string;
		mode: "crash" | "reconcile";
		operationId: string;
	};
const path = process.env.MIRLA_TEST_SOCKET;
if (!path || !/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(path))
	throw Error("Disposable local socket required");
if (!/^pickup_[a-f0-9]{32}$/.test(database ?? ""))
	throw Error("Disposable pickup database required");
if (!/^[a-f0-9]{64}$/.test(key ?? "")) throw Error("Synthetic key required");
const secret = Buffer.from(key, "hex");
const db = new SQL({ path, username: "synthetic", port: 5432, database });
let reads = 0;
let lookups = 0;
let proof: "missing" | "mismatch" | "exact" = "missing";
const agent = createAgent(
	{
		db,
		clock: () => new Date(),
		key: () => secret,
		leaseMs: 5000,
		start: fail("Unexpected assigned task"),
		discovery: {
			maximum: 1,
			async lookupUsage(id: string): Promise<DiscoveryUsage | null> {
				lookups++;
				if (proof === "missing") return null;
				const [row] =
					await db`select usage from discovery_usage where operation_id=${id}`;
				const usage = row?.usage as DiscoveryUsage | undefined;
				if (!usage) return null;
				return proof === "mismatch"
					? { ...usage, revision: digest("West") }
					: usage;
			},
			async read(revision: string) {
				reads++;
				return (
					((await db`select body from snapshot where revision=${revision}`)[0]
						?.body as string) ?? null
				);
			},
			async decide(item, _signal, request: DiscoveryRequest) {
				const usage: DiscoveryUsage = { ...request, actual: 1 };
				await db`insert into observed values(${process.pid},${request.operationId},${item.revision})`;
				await db`insert into discovery_usage values(${request.operationId},${JSON.stringify(usage)}::text::jsonb)`;
				if (mode === "crash") process.exit(82);
				throw Error("Unexpected replacement inference");
			},
		},
	},
	direct,
	{ file: { export: fail("Unexpected read") } },
	source,
);
try {
	const signal = new AbortController().signal;
	if (mode === "crash") {
		await agent.dispatch(signal);
		throw Error("Original process missed decide exit");
	}
	const missing = await agent.reconcileDiscovery(operationId);
	proof = "mismatch";
	const mismatch = await agent.reconcileDiscovery(operationId);
	const [held] =
		await db`select state,held::int,spent from billing_usage where operation_id=${operationId}`;
	proof = "exact";
	const exact = await agent.reconcileDiscovery(operationId);
	const replay = await agent.reconcileDiscovery(operationId);
	const dispatch = await agent.dispatch(signal).then(
		(r) => r.status,
		(e) => (e instanceof ExecutionDenied ? "denied" : Promise.reject(e)),
	);
	const result = {
		pid: process.pid,
		reads,
		lookups,
		missing,
		mismatch,
		held,
		exact,
		replay,
		dispatch,
	};
	console.log(JSON.stringify(result));
} finally {
	await db.close();
}
