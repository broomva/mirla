import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createAgent } from "../../../apps/agent";
import type { Computer } from "../../../apps/agent/computer";
import { type Fixture, withFixture } from "../../../apps/agent/fixture";
import type { EveModel } from "../../../packages/runtime";
import { meeting } from "../fixtures/meeting";

type Pin = { revisionId: string; sha256: string };
const sha = (bytes: string | Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");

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
	f: Fixture,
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

// The host witnesses transient feedback before forwarding it to the model.
// Only the two pinned input files are made available to the sandbox.
export async function runMeeting(
	scenario: "initial" | "changed",
	computer: Computer,
	model: EveModel,
	edit?: (download: Buffer) => Promise<Buffer>,
) {
	const job = await meeting(scenario);
	const pins: Pin[] = [];
	return withFixture(
		async (f) => {
			const { execution, db, task, workspace } = f;
			let output: { id: string; text: string } | undefined;
			let calls = 0;
			let yielded = false;
			let denied = false;
			const agent = createAgent(
				{
					db,
					key: () => new Uint8Array(32),
					clock: () => new Date(),
					leaseMs: 60000,
					start: () => ({
						identity: f.identity,
						profile: model.profile,
						lookup: async () => null,
						async policy(p) {
							if (p.kind === "model") return denied ? "deny" : "allow";
							if (p.kind === "call" && p.name === "computer.run" && !output) {
								try {
									if (isDeepStrictEqual(JSON.parse(p.input).inputs, pins))
										return "allow";
								} catch {
									/* Invalid JSON cannot select inputs. */
								}
								denied = true;
							}
							return "deny";
						},
						model: {
							profile: model.profile,
							levels: model.levels,
							async *stream(ctx, d) {
								calls++;
								assert(calls <= 2);
								if (calls === 2) {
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
									output = { id, text: untrusted.text };
								}
								const result = yield* model.stream(ctx, d);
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
				{ ...f, computer },
			);
			const signal = new AbortController().signal;
			const result = await agent.dispatch(signal, "request");
			if (!denied) {
				assert.equal(result.status, "waiting");
				assert(output && yielded && calls === 2, "Missing artifact evidence");
				assert.equal((await agent.dispatch(signal)).status, "idle");
				assert.equal(calls, 2);
			}
			const effects =
				await db`select f.operation_id,f.capability,f.evidence,b.spent::float8 as spent,
 (b.state='settled' and not b.invalid and b.held=0 and b.resource='tokens'
 and b.person_id=${execution.personId} and b.workspace_id=${execution.workspaceId}
 and b.goal_id=${execution.goalId} and b.grant_revision=${execution.grantRevision}
 and b.spent is not null and b.spent>=0) as ok
 from (select * from commitment_effect where task=${task} and operation_id not like 'seed-skill:%') f
 full join (select * from billing_usage where person_id=${execution.personId}
 and workspace_id=${execution.workspaceId} and goal_id=${execution.goalId} and operation_id not like 'seed-skill:%') b using(operation_id)`;
			assert.deepEqual(
				effects.map((e: { capability: string }) => e.capability).sort(),
				denied ? ["compute"] : ["compute", "compute", "computer.run"],
			);
			assert(effects.every((e: { ok: boolean }) => e.ok));
			if (denied) throw Error("Computer input pins denied");
			assert(output);
			const tool = effects.find(
				(e: { capability: string }) => e.capability === "computer.run",
			);
			assert.equal(tool.operation_id, output.id);
			assert.equal(tool.spent, 1);
			assert.deepEqual(JSON.parse(JSON.parse(tool.evidence).evidence), {
				name: "computer.run",
				id: output.id,
				status: "private",
			});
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
					stop: "Run one computation, then yield",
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
