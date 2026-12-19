import { SQL } from "bun";
import { createAgent } from "../../../apps/agent";
import type { Execution } from "../../../packages/identity";
import { pickupDecision } from "./agent-owner";

type Answer = { batch: string; revision: string; choice: string | null };
type Mode = "before" | "after" | "confirm";

interface Payload {
	database: string;
	direct: Execution;
	source: Execution;
	mode: Mode;
	answer: Answer;
	wrongChoices?: readonly (string | null)[];
	wrongRevision?: string;
}

const fail = (message: string) => () => {
	throw Error(message);
};

const { database, direct, source, mode, answer, wrongChoices, wrongRevision } =
	(await Bun.stdin.json()) as Payload;

const path = process.env.MIRLA_TEST_SOCKET;
if (!path || !/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(path))
	throw Error("Disposable local socket required");
if (!/^pickup_[a-f0-9]{32}$/.test(database ?? ""))
	throw Error("Disposable pickup database required");
if (mode !== "before" && mode !== "after" && mode !== "confirm")
	throw Error("Unexpected child mode");
if (
	!answer ||
	typeof answer.batch !== "string" ||
	typeof answer.revision !== "string" ||
	(answer.choice !== null && typeof answer.choice !== "string")
)
	throw Error("Valid owner decision answer required");
if (typeof source?.personId !== "string" || !source.personId)
	throw Error("Valid source execution required");

const db = new SQL({ path, username: "synthetic", port: 5432, database });
const readPickup = pickupDecision(source.personId);
let reads = 0;
let decisionChecks = 0;

const agent = createAgent(
	{
		db,
		clock: () => new Date(),
		key: fail("Unexpected signing key access"),
		leaseMs: 5000,
		start: fail("Unexpected assigned task"),
		discovery: {
			maximum: 1,
			ownerSession: "local",
			async read(revision) {
				reads++;
				if (mode === "confirm")
					throw Error("Unexpected snapshot read during confirmation");
				const [row] =
					await db`select body from snapshot where revision=${revision}`;
				return (row?.body as string) ?? null;
			},
			async ownerDecision(tx, input) {
				decisionChecks++;
				const current = await readPickup(tx, input);
				if (mode === "before") {
					if (!current)
						throw Error("Expected live pickup decision before exit");
					process.exit(81);
				}
				return current;
			},
			async decide() {
				throw Error("Unexpected discovery inference");
			},
		},
	},
	direct,
	{ file: { export: fail("Unexpected file export") } },
	source,
);

try {
	if (mode === "before") {
		await agent.resolveOwnerDecision(answer);
		throw Error("Original process missed pre-commit exit");
	}
	if (mode === "after") {
		const saved = await agent.resolveOwnerDecision(answer);
		if (!saved) throw Error("Expected owner decision commit before exit");
		process.exit(82);
	}
	if (mode === "confirm") {
		if (!Array.isArray(wrongChoices) || typeof wrongRevision !== "string")
			throw Error("Confirmation probes required");
		const exact = await agent.confirmOwnerDecision(answer);
		const wrongChoiceResults: ("recorded" | "unverified")[] = [];
		for (const choice of wrongChoices) {
			wrongChoiceResults.push(
				await agent.confirmOwnerDecision({ ...answer, choice }),
			);
		}
		const wrongRevisionResult = await agent.confirmOwnerDecision({
			...answer,
			revision: wrongRevision,
		});
		console.log(
			JSON.stringify({
				pid: process.pid,
				reads,
				decisionChecks,
				exact,
				wrongChoices: wrongChoiceResults,
				wrongRevision: wrongRevisionResult,
			}),
		);
	}
} finally {
	await db.close();
}
