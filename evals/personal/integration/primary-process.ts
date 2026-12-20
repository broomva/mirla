import assert from "node:assert/strict";
import { SQL } from "bun";
import { createWorker } from "../../../apps/worker";
import {
	type FindingFixture,
	type FindingRef,
	withFindingReader,
} from "../../../apps/worker/finding-fixture";
import { scripted, syntheticHost, wait } from "../../../apps/worker/handoff";
import { type Route, runAttentionRoutes } from "./attention-worker";
import { bounded } from "./constraint-process";
import { delegateCitation } from "./responsive";

type Scope = Pick<
	FindingFixture,
	"root" | "peer" | "task" | "version" | "project"
> & { database: string; ref: FindingRef };
type Input = Scope &
	({ phase: "delegate" } | { phase: "send"; planner: string; routes: Route[] });

function spawn(input: Input) {
	return Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			import.meta.path,
			JSON.stringify(input),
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
}

// The original process remains alive after delegation until the observer
// independently verifies peer compute. No worker state crosses the pipe.
export async function stopPrimary(scope: Scope, held: () => Promise<void>) {
	const child = spawn({ ...scope, phase: "delegate" });
	return bounded(child, async () => {
		let buffer = "";
		let ready = false;
		for await (const part of child.stdout.pipeThrough(
			new TextDecoderStream(),
		)) {
			buffer += part;
			if (!ready && buffer.includes("\n")) {
				assert.equal(buffer, `waiting ${child.pid}\n`);
				ready = true;
				await held();
				assert.equal(child.exitCode, null);
				child.stdin.write("stop");
				child.stdin.end();
			}
		}
		assert(ready);
		assert.equal(buffer, `waiting ${child.pid}\n`);
		assert.equal(await child.exited, 83);
		return child.pid;
	});
}

export async function replacePrimary(
	scope: Scope,
	routes: Route[],
	planner: string,
) {
	const child = spawn({ ...scope, phase: "send", routes, planner });
	return bounded(child, async () => {
		child.stdin.end();
		const [code, text] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
		]);
		assert.equal(code, 0);
		const result = JSON.parse(text);
		assert.equal(result.pid, child.pid);
		assert.deepEqual(result.statuses, ["complete"]);
		assert.equal(typeof result.shared, "boolean");
		return {
			pid: child.pid,
			shared: result.shared as boolean,
			progress: result.progress,
		};
	});
}

if (import.meta.main) {
	const { database, root, peer, task, version, project, ref, ...mode }: Input =
		JSON.parse(process.argv[2]);
	const path = process.env.MIRLA_TEST_SOCKET;
	assert(
		path &&
			/^\/tmp\/mirla\.[a-z0-9]+$/i.test(path) &&
			/^team_[a-f0-9]{32}$/.test(database),
	);
	const db = new SQL({ path, database, username: "synthetic", port: 5432 });
	try {
		const shared = await withFindingReader(
			database,
			{ db, root, peer, task, version, project },
			async (reader) => {
				const finding = await reader.open(ref);
				if (!finding) return false;
				assert.equal(finding.revision, ref.revision);
				assert.equal(finding.recordId, ref.recordId);
				assert.equal(finding.assertion, "Approved review scope");
				return true;
			},
		);
		if (mode.phase === "delegate") {
			assert(shared);
			await delegateCitation(
				{ db, root, peer },
				AbortSignal.timeout(8000),
				{
					kind: "answer",
					text: "Premature",
				},
				async (operation) => {
					await db`insert into primary_attempt values(${operation},${process.pid})`;
				},
			);
			console.log(`waiting ${process.pid}`);
			assert.equal(await Bun.stdin.text(), "stop");
		} else {
			assert.equal(mode.phase, "send");
			const host = syntheticHost(
				db,
				scripted(() => wait),
			);
			const progress = await createWorker(
				{ ...host, progressSession: "session" },
				root,
			).ownerProgress(1);
			const statuses = await runAttentionRoutes(db, { database, ...mode });
			console.log(
				JSON.stringify({ pid: process.pid, shared, progress, statuses }),
			);
		}
	} finally {
		await db.close();
	}
	if (mode.phase === "delegate") process.exit(83);
}
