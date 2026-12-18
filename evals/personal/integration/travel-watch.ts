import assert from "node:assert/strict";
import { SQL } from "bun";
import { createWorker } from "../../../apps/worker";
import {
	call,
	scripted,
	syntheticHost,
	wait,
} from "../../../apps/worker/handoff";
import type { Execution } from "../../../packages/identity";
import { bounded } from "./constraint-process";
import { authority } from "./local-source";

// Only the initial local consented watch runs here. The process exits
// before the signed update exists. Replay has no inference path.
export async function travelProcess(
	db: SQL,
	root: Execution,
	source: Execution,
	boot: boolean,
) {
	const [{ database }] = await db`select current_database() as database`;
	const child = Bun.spawn(
		[process.execPath, "--no-env-file", import.meta.path],
		{
			stdin: new Blob([JSON.stringify({ database, root, source, boot })]),
			stdout: "pipe",
			stderr: "inherit",
			env: {
				PATH: process.env.PATH,
				MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
			},
		},
	);
	await bounded(child, async () => {
		const [code, out] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
		]);
		assert.equal(code, 0);
		assert.equal(out.trim(), boot ? "waiting" : "idle");
	});
}
if (import.meta.main) {
	const { database, root, source, boot } = JSON.parse(await Bun.stdin.text());
	const path = process.env.MIRLA_TEST_SOCKET;
	assert(
		path?.startsWith("/tmp/mirla.") && /^team_[a-f0-9]{32}$/.test(database),
	);
	const db = new SQL({ path, username: "synthetic", port: 5432, database });
	try {
		const host = syntheticHost(
			db,
			scripted((c) => {
				assert(boot);
				return c.evidence.length
					? wait
					: call("watch_resource", {
							action: "create",
							key: "venue",
							resource: "venue",
							cursor: 0,
							at: null,
							reason: "Check the revised appointment",
							expiresAt: new Date(Date.now() + 120000).toISOString(),
						});
			}),
		);
		const turn = await createWorker(
			{
				...host,
				start: (turn) => ({ ...host.start(turn), identity: authority(db) }),
			},
			root,
			source,
		).dispatch(new AbortController().signal, boot ? "request" : "wake");
		assert.deepEqual(turn.gaps, []);
		console.log(turn.status);
	} finally {
		await db.close();
	}
}
