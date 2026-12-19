import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { SQL } from "bun";
import { createWorker } from "../../../apps/worker";
import { withFindingReader } from "../../../apps/worker/finding-fixture";
import { syntheticHost } from "../../../apps/worker/handoff";
import type { EveModel } from "../../../packages/runtime";
import { bounded } from "./constraint-process";
import type { TravelSettings } from "./travel";
import { isolatedModel } from "./travel-choice";
import { type ExitTrial, interruptLease } from "./travel-peer-recovery";
import type { confirmation } from "./travel-questions";
import type { Project } from "./travel-records";
import type { ReportScope } from "./travel-verification";
import { travelProcess } from "./travel-watch";

// Frozen before the first claim. No checkpoint, answers, lease or operation IDs.
interface Setup {
	settings: TravelSettings;
	scope: Omit<ReportScope, "db" | "key">;
	route: Omit<Awaited<ReturnType<typeof confirmation>>, "team">;
	project: string;
	requestMs?: number;
	peerUnits?: number;
	secret: string;
}
export interface ProcessPair {
	original: number;
	replacement: number;
	expiry: "natural";
	exitCode: 73;
	status: "waiting" | "budget";
}
const exitCode = 73;
export async function exitPair(
	project: Project,
	path: string,
	trial: ExitTrial,
	setup: Setup,
) {
	assert(isAbsolute(path));
	const { db, root } = project.team;
	const [{ database }] = await db`select current_database() as database`;
	await db`create table travel_setup(config jsonb not null)`;
	await db`insert into travel_setup values(${setup}::jsonb)`;
	async function dispatch(original: boolean) {
		const child = Bun.spawn(
			[process.execPath, "--no-env-file", import.meta.path],
			{
				stdin: new Blob([JSON.stringify({ database, path, original })]),
				stdout: "pipe",
				stderr: "inherit",
				env: {
					PATH: process.env.PATH,
					MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
				},
			},
		);
		return bounded(child, async () => {
			const [code, output] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
			]);
			assert.equal(code, original ? exitCode : 0);
			if (original) assert.equal(output, "");
			else
				assert(
					output === "waiting\n" || output === "budget\n",
					"Unexpected replacement status",
				);
			return { pid: child.pid, output };
		});
	}
	const { pid: original } = await dispatch(true);
	// Another worker must be idle while the original lease is still live.
	await travelProcess(db, root, setup.scope.source, false);
	const interrupted = await interruptLease(project, trial, "natural");
	const { pid: replacement, output } = await dispatch(false);
	assert.notEqual(original, replacement);
	const processes: ProcessPair = {
		original,
		replacement,
		status: output === "budget\n" ? "budget" : "waiting",
		expiry: "natural",
		exitCode,
	};
	return { interrupted, processes };
}

if (import.meta.main) {
	const { database, path, original } = JSON.parse(await Bun.stdin.text());
	const socket = process.env.MIRLA_TEST_SOCKET;
	assert(
		socket?.startsWith("/tmp/mirla.") && /^team_[a-f0-9]{32}$/.test(database),
	);
	assert(typeof original === "boolean" && isAbsolute(path));
	const db = new SQL({
		path: socket,
		username: "synthetic",
		port: 5432,
		database,
	});
	try {
		const [{ config }] = await db`select config from travel_setup`;
		const { scope, settings, route, project, secret }: Setup = config;
		scope.change.occurredAt = new Date(scope.change.occurredAt);
		const { root, source } = scope;
		const { peer, task, version } = settings;
		const { travelHost } = await import("./travel");
		const fresh: (
			role: "planner" | "peer" | "resumed",
			peerUnits?: number,
		) => EveModel = (await import(path)).fresh;
		await withFindingReader(
			database,
			{ db, root, peer, task, version, project },
			async (team) => {
				const model = fresh(original ? "planner" : "resumed");
				const base = syntheticHost(db, model);
				if (original) base.leaseMs = 5000;
				const host = travelHost(
					base,
					{ ...scope, db, key: base.key },
					settings,
					{ team, ref: route.ref },
					{ ...route, team },
					{
						secret,
						respondent: {
							trial: "move",
							// Start the request clock after child startup. Replacements use the stored deadline.
							deadline:
								original && config.requestMs
									? new Date(Date.now() + config.requestMs)
									: undefined,
							fresh: () => {
								assert(original, "Replacement must never invoke the peer");
								const respondent = fresh("peer", config.peerUnits);
								assert.notEqual(respondent, model);
								return isolatedModel(respondent, secret);
							},
						},
					},
					undefined,
					original ? () => process.exit(exitCode) : undefined,
				);
				const result = await createWorker(host, root, source).dispatch(
					new AbortController().signal,
				);
				assert(!original, "Original worker missed exit point");
				assert(result.status === "waiting" || result.status === "budget");
				console.log(result.status);
			},
		);
	} finally {
		await db.close();
	}
}
