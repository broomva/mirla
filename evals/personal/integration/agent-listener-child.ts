import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { SQL } from "bun";
import { createAgent } from "../../../apps/agent";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import type { Decide } from "./agent-outreach";
import { pickupDecision } from "./agent-owner";

export type ListenerConfig = {
	database: string;
	direct: Execution;
	source: Execution;
	hex: string;
	outreach: boolean;
	interrupt: boolean;
};

// A trusted child entry point supplies the adapter. No dispatch commands on stdin.
export async function listen(decide: Decide) {
	const path = process.env.MIRLA_TEST_SOCKET;
	const { database, direct, source, hex, outreach, interrupt }: ListenerConfig =
		JSON.parse(process.env.LISTENER_CONFIG ?? "{}");
	assert(
		path &&
			/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(path) &&
			/^pickup_[a-f0-9]{32}$/.test(database),
	);
	const db = new SQL({ path, database, username: "synthetic", port: 5432 });
	const key = Buffer.from(hex, "hex");
	const signal = AbortSignal.timeout(8000);
	const proposals: Awaited<ReturnType<Decide>>[] = [];
	try {
		const agent = createAgent(
			{
				db,
				clock: () => new Date(),
				key: () => key,
				leaseMs: 5000,
				start() {
					throw Error("Unexpected task");
				},
				discovery: {
					maximum: 1,
					outreach,
					ownerDecision: pickupDecision("owner"),
					async read(id) {
						const [row] =
							await db`select body from snapshot where revision=${id}`;
						return row?.body ?? null;
					},
					async decide(input) {
						const proposal = structuredClone(
							await decide({
								...JSON.parse(input.body),
								notifyAllowed: input.notifyAllowed === true,
							}),
						);
						proposals.push(proposal);
						return { ...proposal, actual: 1 };
					},
				},
			},
			direct,
			{
				file: {
					async export() {
						throw Error("Unexpected export");
					},
				},
			},
			source,
		);
		// One startup check for previously committed work, even without a new event.
		const startup = await agent
			.dispatch(signal)
			.then((r) => r.status)
			.catch((error) => {
				if (error instanceof ExecutionDenied) return "denied";
				throw error;
			});
		console.log(JSON.stringify({ startup, proposals }));
		if (startup !== "idle") return;
		const lines = createInterface({ input: process.stdin, signal });
		try {
			for await (const line of lines) {
				const { change, signature } = JSON.parse(line);
				change.occurredAt = new Date(change.occurredAt);
				const { wakes } = await agent.receive(
					change,
					Buffer.from(signature, "hex"),
				);
				if (interrupt && wakes.length) process.exit(81);
				assert(wakes.length <= 1);
				const status = wakes.length
					? (await agent.dispatch(signal)).status
					: null;
				console.log(JSON.stringify({ wakes, status, proposals }));
				break;
			}
		} finally {
			lines.close();
		}
	} finally {
		await db.close();
	}
}

if (import.meta.main)
	await listen(async ({ current, choices }) =>
		current === "Closed"
			? { note: null, ask: choices, notify: true }
			: { note: null },
	);
