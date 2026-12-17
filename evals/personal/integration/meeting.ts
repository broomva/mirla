import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Workbook } from "exceljs";
import { createAgent } from "../../../apps/agent";
import type { Computer } from "../../../apps/agent/computer";
import {
	attachComputer,
	type Fixture,
	withFixture,
} from "../../../apps/agent/fixture";
import { Billing } from "../../../packages/billing";
import { ExecutionDenied } from "../../../packages/identity";
import type { EveModel } from "../../../packages/runtime";
import { meeting } from "../fixtures/meeting";
import {
	capture,
	interrupt,
	type Original,
	type Recovery,
} from "./meeting-recovery";

export type Pin = { revisionId: string; sha256: string };
const sha = (bytes: string | Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");

function matchesPins(input: string, pins: Pin[]) {
	try {
		return isDeepStrictEqual(JSON.parse(input).inputs, pins);
	} catch {
		return false;
	}
}

function decode(text: string) {
	const bundle = JSON.parse(text);
	assert.deepEqual(Object.keys(bundle).sort(), ["report", "workbook"]);
	assert(
		typeof bundle.report === "string" &&
			bundle.report.trim() &&
			!bundle.report.includes("\0"),
	);
	assert(typeof bundle.workbook === "string" && bundle.workbook.length);
	// JSON.parse collapses equivalent names. After validating both string fields,
	// every additional colon outside a JSON string proves an extra member.
	const structure = text.replace(/"(?:[^"\\]|\\.)*"/g, "");
	assert.equal(
		structure.match(/:/g)?.length,
		2,
		"Duplicate meeting output field",
	);
	const bytes = Buffer.from(bundle.workbook, "base64");
	assert(bytes.toString("base64") === bundle.workbook);
	const report = Buffer.from(bundle.report, "utf8");
	assert(
		report.toString("utf8") === bundle.report,
		"Report must round-trip through UTF-8",
	);
	return { workbook: bytes, report };
}

async function publish(
	f: Pick<Fixture, "workspace" | "execution" | "projectId">,
	path: string,
	content: Buffer,
	inputs: string[],
	procedure: string,
	baseId: string | null = null,
) {
	const { workspace, execution, projectId } = f;
	const staged = await workspace.stage(execution, {
		projectId,
		path,
		content,
		baseId,
		provenance: {
			inputs,
			procedure,
			assumptions: [],
			limitations: ["Synthetic evaluation only"],
		},
	});
	assert.equal(
		await workspace.publish(execution, staged.revisionId),
		"published",
	);
	const file = await workspace.export(execution, staged.revisionId);
	assert.equal(file.path, path);
	const current = (await workspace.history(execution, projectId, path)).find(
		(row) => row.current && row.revisionId === file.revisionId,
	);
	assert(current?.publishedAt);
	assert.equal(current.projectId, projectId);
	assert.equal(current.baseId, baseId);
	assert.equal(current.provenance.procedure, procedure);
	assert.equal(file.size, content.length);
	assert.equal(file.revisionId, staged.revisionId);
	assert.deepEqual(current.provenance.inputs, inputs);
	assert.equal(file.digest, sha(content));
	assert(file.content.equals(content));
	return file;
}

// Only inspect the interchange format. No source answers or grading oracle.
async function formatIssue(text: string) {
	try {
		const files = decode(text);
		const book = new Workbook();
		await book.xlsx.load(Uint8Array.from(files.workbook).buffer);
		const sheet = book.getWorksheet("Comparison");
		if (
			!sheet?.rowCount ||
			sheet.getCell(`A${sheet.rowCount}`).value !== "Verified cents"
		)
			return "End Comparison with a Verified cents row.";
		if (!Number.isFinite(sheet.getCell(`B${sheet.rowCount}`).value))
			return "Comparison requires a literal numeric total in column B. Formulas and cached results are unsupported.";
		return null;
	} catch {
		return "Provide one readable Base64 XLSX workbook and one UTF-8 report in the required JSON format.";
	}
}

type Usage = {
	capability: string;
	operation_id: string;
	state: string;
	held: number;
	spent: number | null;
};
type Editor = (download: Buffer) => Promise<Buffer>;
type Controls = { edit?: Editor; budget?: number; withdrawOnRetry?: boolean };

export async function runMeeting(
	scenario: "initial" | "changed",
	computer: Computer,
	model: EveModel,
	edit?: Editor,
) {
	const result = await exercise(scenario, computer, model, edit);
	assert(result.status === "published");
	return result;
}

export function runMeetingCorrection(
	scenario: "initial" | "changed",
	computer: Computer,
	model: EveModel,
	controls: Controls = {},
) {
	return exercise(scenario, computer, model, controls.edit, controls);
}

export function runMeetingRecovery(
	scenario: "initial" | "changed",
	computer: Computer,
	recovery: Recovery,
) {
	const model: EveModel = {
		profile: recovery.profile,
		levels: new Map([["default", recovery.maximum]]),
		async *stream() {
			yield "";
			throw Error("Recovery must never infer");
		},
	};
	return exercise(
		scenario,
		computer,
		model,
		undefined,
		{ budget: recovery.budget },
		recovery,
	);
}

export async function interruptMeeting(model: EveModel) {
	const job: Original = await Bun.stdin.json();

	const services = await attachComputer(job.database);
	try {
		await exercise(
			job.scenario,
			job.computer,
			model,
			undefined,
			{},
			undefined,
			{ ...job, ...services },
		);
	} finally {
		await services.close();
	}
}

async function exercise(
	scenario: "initial" | "changed",
	computer: Computer,
	model: EveModel,
	edit?: Editor,
	correction?: Controls,
	recovery?: Recovery,
	original?: Original & Awaited<ReturnType<typeof attachComputer>>,
) {
	const job = await meeting(scenario);
	const pins: Pin[] = original?.pins ?? [];
	type Session = Pick<
		Fixture,
		| "db"
		| "identity"
		| "task"
		| "execution"
		| "projectId"
		| "workspace"
		| "skills"
		| "memory"
	>;
	function useFixture<T extends { status: string }>(
		run: (session: Session) => Promise<T>,
		options: Parameters<typeof withFixture>[1],
	) {
		if (original) return run(original);
		return withFixture(async (f, observer) => {
			const result = await run(f);
			if (recovery) {
				const { rows } = await observer.query(
					"select path from workspace_revision where project_id=$1 and path in ('comparison.xlsx','report.md') order by path",
					[f.projectId],
				);
				assert.deepEqual(
					rows.map((row) => row.path),
					result.status === "published" ? ["comparison.xlsx", "report.md"] : [],
				);
			}
			return result;
		}, options);
	}
	return useFixture(
		async (f) => {
			const { execution, db, task, workspace } = f;
			let output: { id: string; text: string } | undefined;
			if (correction?.budget !== undefined)
				await new Billing(db).setLimit(
					"workspace",
					execution.workspaceId,
					"tokens",
					correction.budget,
				);
			const operations: string[] = [];
			let issue: string | null = null;
			let calls = 0;
			let yielded = false;
			let denied: "budget" | "denied" | undefined;
			// Remaining excludes the current decision's hold. A call resets effort
			// to default, and the portable computer requires one additional unit.
			const canFinish = (remaining: number) =>
				remaining >= 1 + (model.levels.get("default") ?? Infinity);
			let retry: "unfunded" | "offered" | "admitted" = "unfunded";
			const resume = recovery
				? await interrupt(f, scenario, computer, pins, recovery, formatIssue)
				: undefined;
			const agent = createAgent(
				{
					db,
					key: () => new Uint8Array(32),
					clock: () => new Date(),
					leaseMs: original ? 10000 : 60000,
					start: () => ({
						identity: f.identity,
						profile: model.profile,
						lookup: resume?.lookup ?? (async () => null),
						async policy(p, ctx) {
							if (recovery) return "deny";
							if (p.kind === "model") return denied ? "deny" : "allow";
							if (
								p.kind !== "call" ||
								p.name !== "computer.run" ||
								(output && (!issue || operations.length !== 1)) ||
								!matchesPins(p.input, pins)
							) {
								denied = "denied";
								return "deny";
							}
							// Later guards for the same operation already include its
							// reservation or the final decision's hold.
							if (output && retry !== "admitted") {
								if (retry !== "offered" || !canFinish(ctx.remaining)) {
									denied = "budget";
									return "deny";
								}
								retry = "admitted";
							}
							return "allow";
						},
						model: {
							profile: model.profile,
							levels: model.levels,
							async *stream(ctx, d) {
								calls++;
								assert(calls <= (correction ? 3 : 2));
								if (calls > 1) {
									const { id, name, untrusted } = JSON.parse(
										ctx.recent.at(-1) ?? "{}",
									);
									assert.equal(name, "computer.run");
									assert(
										typeof id === "string" &&
											id &&
											typeof untrusted?.text === "string",
										"Missing computer result",
									);
									assert.deepEqual(JSON.parse(ctx.evidence.at(-1) ?? "{}"), {
										id,
										name,
										status: "private",
									});
									assert.equal(sha(untrusted.text), untrusted.sha256);
									assert(!operations.includes(id));
									operations.push(id);
									output = { id, text: untrusted.text };
									if (correction) {
										issue = await formatIssue(output.text);
										if (
											issue &&
											operations.length === 1 &&
											canFinish(ctx.remaining)
										)
											retry = "offered";
										ctx = {
											...ctx,
											recent: [
												JSON.stringify({
													formatIssue: issue,
													retryAllowed: retry === "offered",
												}),
											],
										};
									}
								}
								// Save the verified computer result before asking for a final decision.
								if (original && calls === 3) {
									assert(output && !issue);
									await db`insert into synthetic_meeting(task,artifact) values(${task},${JSON.stringify(output)})`;
								}
								const result = yield* model.stream(ctx, d);
								if (original && calls === 3) {
									assert(output && !issue);
									await d.guard();
									await capture(f, model, d, operations, output, result);
								}
								if (
									correction?.withdrawOnRetry &&
									issue &&
									result.decision.kind === "call"
								)
									await db`update identity_goal set work=false where goal_id=${execution.goalId}`;
								if (
									correction &&
									result.decision.kind !== "call" &&
									result.decision.kind !== "yield"
								)
									denied = "denied";
								if (!correction)
									assert.equal(
										result.decision.kind,
										calls === 1 ? "call" : "yield",
									);
								yielded = result.decision.kind === "yield";
								return result;
							},
						},
					}),
				},
				execution,
				{ ...f, computer: recovery ? undefined : computer },
			);
			const signal = new AbortController().signal;
			const result = await agent.dispatch(signal, "request").catch((error) => {
				if (resume && error instanceof ExecutionDenied)
					return { status: "denied" as const };
				throw error;
			});
			if (original)
				throw Error("Expected interruption after the corrected computation");
			const proof = resume?.matched();
			if (proof) {
				operations.push(...proof.operations);
				output = proof.output;
				yielded = result.status === "waiting";
			}
			const withheld =
				correction &&
				(result.status !== "waiting" || denied || !yielded || issue || !output);
			if (!withheld && !denied) {
				assert.equal(result.status, "waiting");
				assert(
					output && yielded && (resume || calls === operations.length + 1),
					"Missing artifact evidence",
				);
				const before = calls;
				assert.equal((await agent.dispatch(signal)).status, "idle");
				assert.equal(calls, before);
			}
			const effects =
				await db`select operation_id,f.capability,f.evidence,b.state,b.held::float8 as held,b.spent::float8 as spent,
 (b.state='settled' and not b.invalid and b.held=0 and b.resource='tokens'
 and b.person_id=${execution.personId} and b.workspace_id=${execution.workspaceId}
 and b.goal_id=${execution.goalId} and b.grant_revision=${execution.grantRevision}
 and b.spent is not null and b.spent>=0) as ok
 from (select * from commitment_effect where task=${task} and operation_id not like 'seed-skill:%') f
 full join (select * from billing_usage where person_id=${execution.personId}
 and workspace_id=${execution.workspaceId} and goal_id=${execution.goalId} and operation_id not like 'seed-skill:%') b using(operation_id)`;
			if (resume) {
				assert.equal(calls, 0, "Replacement entered the model stream");
				calls = effects.filter(
					(row: Usage) => row.capability === "compute",
				).length;
				assert.equal(calls, 3);
				assert.equal(effects.length, 5);
				assert.equal(
					effects.filter((row: Usage) => row.capability === "computer.run")
						.length,
					2,
				);
			}
			if (withheld) {
				const revisions =
					await db`select path from workspace_revision where project_id=${f.projectId} and path in ('comparison.xlsx','report.md')`;
				assert.equal(revisions.length, 0);
				const pending =
					result.status === "uncertain" ||
					effects.some((row: { ok: boolean }) => !row.ok);
				return {
					lookups: resume?.lookups(),
					status: pending ? ("pending" as const) : ("stopped" as const),
					reason:
						denied ?? (result.status === "waiting" ? "yield" : result.status),
					issue: issue as string | null,
					calls,
					usage: effects.map(
						({ capability, operation_id, state, held, spent }: Usage) => ({
							capability,
							operation_id,
							state,
							held,
							spent,
						}),
					),
				};
			}
			assert.deepEqual(
				effects.map((e: { capability: string }) => e.capability).sort(),
				[
					...Array(calls).fill("compute"),
					...operations.map(() => "computer.run"),
				].sort(),
			);
			assert(effects.every((e: { ok: boolean }) => e.ok));
			if (denied) throw Error("Computer input pins denied");
			if (proof) {
				const charge = effects.find(
					(e: Usage) => e.operation_id === proof.operation,
				);
				assert.equal(charge?.spent, proof.result.actual);
				assert.deepEqual(JSON.parse(charge.evidence), {
					decision: proof.result.decision,
				});
			}
			assert(output);
			for (const operation of operations) {
				const tool = effects.find(
					(e: { operation_id: string }) => e.operation_id === operation,
				);
				assert.equal(tool.capability, "computer.run");
				assert.equal(tool.spent, 1);
				assert.deepEqual(JSON.parse(JSON.parse(tool.evidence).evidence), {
					name: "computer.run",
					id: operation,
					status: "private",
				});
			}
			for (const [i, pin] of pins.entries()) {
				const source = await workspace.export(execution, pin.revisionId);
				assert.equal(source.revisionId, pin.revisionId);
				assert.equal(source.digest, pin.sha256);
				assert.equal(sha(source.content), pin.sha256);
				assert.equal(
					source.path,
					`v${job.sourceVersion}/${i === 0 ? "claims" : "proofs"}.xlsx`,
				);
			}
			const files = decode(output.text);
			const inputs = pins.map((p) => p.revisionId);
			const workbook = await publish(
				f,
				"comparison.xlsx",
				files.workbook,
				inputs,
				output.id,
			);
			const report = await publish(
				f,
				"report.md",
				files.report,
				inputs,
				output.id,
			);
			let restoredId: string | undefined;
			if (edit) {
				const download = await workspace.download(
					execution,
					workbook.revisionId,
				);
				assert(download.equals(workbook.content));
				const edited = await edit(download);
				assert(!edited.equals(workbook.content));
				const change = await publish(
					f,
					workbook.path,
					edited,
					[workbook.revisionId],
					"Synthetic editor",
					workbook.revisionId,
				);
				const restored = await workspace.restore(
					execution,
					workbook.revisionId,
					change.revisionId,
				);
				assert.equal(restored.status, "published");
				restoredId = restored.revision.revisionId;
				assert.equal(restored.revision.baseId, change.revisionId);
				const history = await workspace.history(
					execution,
					f.projectId,
					workbook.path,
				);
				assert.deepEqual(
					history.filter((row) => row.current).map((row) => row.revisionId),
					[restoredId],
				);
				assert(
					(await workspace.download(execution, restoredId)).equals(
						workbook.content,
					),
				);
				assert(
					(await workspace.download(execution, change.revisionId)).equals(
						edited,
					),
				);
			}
			return {
				lookups: resume?.lookups(),
				status: "published" as const,
				operations,
				calls,
				restoredId,
				evidence: {
					sourceVersion: job.sourceVersion,
					goalVersion: job.goalVersion,
					workbook: workbook.content,
					report: report.content.toString("utf8"),
				},
				inputs,
				operation: output.id,
				outputs: [workbook.revisionId, report.revisionId],
				spent: effects.reduce(
					(sum: number, e: { spent: number }) => sum + e.spent,
					0,
				),
			};
		},
		{
			async prepare({ execution, workspace, projectId }) {
				const version = `v${job.sourceVersion}`;
				const paths = [];
				for (const name of ["claims.xlsx", "proofs.xlsx"] as const) {
					const path = `${version}/${name}`;
					const bytes = job.files[name];
					const { revision, status } = await workspace.importFile(
						execution,
						projectId,
						path,
						bytes,
					);
					assert.equal(status, "published");
					assert.equal(revision.digest, sha(bytes));
					paths.push(path);
					pins.push({
						revisionId: revision.revisionId,
						sha256: revision.digest,
					});
				}
				return {
					outcome: job.request,
					success: "Editable comparison and source-linked report",
					stop: correction
						? "Compute once. On format failure, choose one retry with the same inputs or yield. Otherwise yield."
						: "Run one computation, then yield",
					audience: "owner",
					capabilities: ["compute", "computer.run"],
					inputs: {
						now: job.now,
						deadline: job.deadline,
						sourceVersion: String(job.sourceVersion),
						goalVersion: String(job.goalVersion),
						paths: JSON.stringify(paths),
						pins: JSON.stringify(pins),
					},
				};
			},
		},
	);
}
