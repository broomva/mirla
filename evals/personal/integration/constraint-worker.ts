import assert from "node:assert/strict";
import { SQL } from "bun";
import { createWorker, type Host } from "../../../apps/worker";
import { scripted, syntheticHost, wait } from "../../../apps/worker/handoff";
import { Goals, type Lease } from "../../../packages/commitments/goals";
import type { Execution } from "../../../packages/identity";
import type { Decision, EveTool } from "../../../packages/runtime";
import { reopenCorrection } from "./constraint-context";

import { bounded } from "./constraint-process";

type Input = Awaited<ReturnType<typeof reopenCorrection>>;
export type Planner = (input: Input) => Promise<string>;
type Proof = "match" | "missing" | "wrong-version";

export type ExitMode = "graceful" | "abrupt";
async function correctedWorker(
	db: SQL,
	root: Execution,
	proof: Proof,
	mode: ExitMode,
) {
	const host = syntheticHost(
		db,
		scripted(() => wait),
	);
	const goals = new Goals(db);
	const operations: string[] = [];
	const signal = new AbortController().signal;
	let lost!: Lease,
		input!: Input,
		calls = 0;
	const local: Host = {
		...host,
		start(turn) {
			const base = host.start(turn);
			const { lease } = turn.claim;
			const publish: EveTool = {
				maximum: 1,
				async run(text, d) {
					await d.guard();
					operations.push(d.id);
					const saved = await goals.publish(
						root,
						lease,
						"report",
						input.version,
						text,
					);
					assert(!saved.conflict);
					return {
						actual: 1,
						evidence: saved.version,
						artifact: saved.version,
					};
				},
			};
			return {
				...base,
				tools: new Map([["publish", () => publish]]),
				model: {
					...base.model,
					async *stream(live, d) {
						await d.guard();
						yield "";
						operations.push(d.id);
						await db`insert into provider_call(operation) values(${d.id})`;
						if (++calls === 1) {
							input = await reopenCorrection(db, root, turn.claim);
							console.log(JSON.stringify(input));
							const text = JSON.parse(await Bun.stdin.text());
							assert.equal(typeof text, "string");
							return {
								actual: 1,
								decision: {
									kind: "call",
									name: "publish",
									input: text,
								} as Decision,
							};
						}
						assert.equal(calls, 2);
						lost = lease;
						const artifact = live.artifacts.at(-1);
						assert(artifact && artifact !== input.version);
						if (proof === "match" || proof === "wrong-version")
							await db`insert into provider_proof values(${d.id},${proof === "match" ? artifact : input.version},${JSON.stringify(wait)}::text::jsonb,1)`;
						// Exit inside the final inference, before the runtime can settle or release.
						if (mode === "abrupt") process.exit(86);
						assert.equal(
							(await createWorker(local, root).dispatch(signal)).status,
							"idle",
						);
						await db`update commitment_task set lease_end=clock_timestamp()-interval '1 second' where id=${lease.task} and fence=${lease.fence}`;
						throw Error("Synthetic provider disconnected");
					},
				},
			};
		},
	};
	assert.equal(
		(await createWorker(local, root).dispatch(signal, "request")).status,
		"interrupted",
	);
	assert(lost && calls === 2);
	return {
		lost,
		operations,
		continuity: { ...input, calls, pid: process.pid },
	};
}

export async function coldTurn(
	db: SQL,
	root: Execution,
	plan: Planner,
	proof: Proof,
	mode: ExitMode = "graceful",
) {
	const [{ database }] = await db`select current_database() as database`;
	// Pass only database coordinates, actor identity and the provider fault.
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			import.meta.path,
			JSON.stringify({ database, root, proof, mode }),
		],
		{
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
			env: {
				PATH: process.env.PATH,
				MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
			},
		},
	);
	return bounded(child, async () => {
		let buffer = "";
		let request: Input | undefined;
		for await (const part of child.stdout.pipeThrough(
			new TextDecoderStream(),
		)) {
			buffer += part;
			const end = buffer.indexOf("\n");
			if (!request && end >= 0) {
				const input: Input = JSON.parse(buffer.slice(0, end));
				assert(input.reset === true && input.capacity === 2048);
				assert(Number.isFinite(Date.parse(input.deadline)));
				assert(
					typeof input.version === "string" &&
						input.approval === `share/2/${input.version}`,
				);
				for (const field of [input.outcome, input.failure, input.original])
					assert(typeof field === "string" && field.length > 0);
				request = input;
				const proposal = await plan(structuredClone(input));
				buffer = buffer.slice(end + 1);
				child.stdin.write(JSON.stringify(proposal));
				child.stdin.end();
			}
		}
		assert(request);
		assert.notEqual(child.pid, process.pid);
		if (mode === "abrupt") {
			assert.equal(await child.exited, 86);
			assert.equal(buffer, "");
			return { exit: 86 as const, continuity: { ...request, pid: child.pid } };
		}
		assert.equal(await child.exited, 0);
		const result: Awaited<ReturnType<typeof correctedWorker>> =
			JSON.parse(buffer);
		assert.deepEqual(result.continuity, {
			...request,
			calls: 2,
			pid: child.pid,
		});
		return { ...result, exit: 0 as const };
	});
}

if (import.meta.main) {
	const { database, root, proof, mode } = JSON.parse(process.argv[2]);
	if (proof !== "match" && proof !== "missing" && proof !== "wrong-version")
		throw Error("Invalid provider proof mode");
	assert(mode === "graceful" || mode === "abrupt", "Invalid exit mode");
	const path = process.env.MIRLA_TEST_SOCKET;
	assert(
		path?.startsWith("/tmp/mirla.") && /^team_[a-f0-9]{32}$/.test(database),
	);
	const db = new SQL({ path, username: "synthetic", port: 5432, database });
	try {
		console.log(JSON.stringify(await correctedWorker(db, root, proof, mode)));
	} finally {
		await db.close();
	}
}
