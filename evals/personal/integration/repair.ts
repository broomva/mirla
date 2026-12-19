import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { createAgent } from "../../../apps/agent";
import type { Computer } from "../../../apps/agent/computer";
import { type Fixture, withFixture } from "../../../apps/agent/fixture";
import { Billing } from "../../../packages/billing";
import type { EveModel } from "../../../packages/runtime";
import { digest } from "../../../packages/sandbox";
import { broken } from "./repair-examples";
import {
	gradeGenerated,
	pendingFamilies,
	validateSeed,
} from "./repair-generated";
import { checkProgram, observeProgram, visible } from "./repair-grade";

const outcome =
	"Repair the standalone CommonJS module. Assign the synchronous parse(text) function directly to module.exports so module.exports is callable. Use no imports or Node globals. Accept an optional ASCII + or - then ASCII digits, allowing single underscores between adjacent digits. Accept leading zeros. Return a safe integer, normalizing negative zero to 0, or null for malformed or unsafe inputs. Preserve plain base-ten integer inputs. Use computer.run with the exact input pins. Read /input/0 and write only the repaired source to /stage/0.";
type Pin = { revisionId: string; sha256: string };

type Options = { budget?: number; withdrawBeforePublish?: boolean };

export async function runRepair(
	computer: Computer,
	model: EveModel,
	options: Options = {},
) {
	return exercise(computer, model, options);
}

// Keep the fixed verdict separate. The seed never enters an assignment or tool call.
export async function runSeededRepair(
	computer: Computer,
	model: EveModel,
	seed: number,
	options: Options = {},
) {
	validateSeed(seed);
	let families = pendingFamilies();
	const fixed = await exercise(
		computer,
		model,
		options,
		async (fixture, id, hash) => {
			families = await gradeGenerated(seed, (inputs) =>
				observeProgram(fixture, computer, id, hash, inputs),
			);
		},
	);
	return { ...fixed, generated: { seed, ...families } };
}

async function exercise(
	computer: Computer,
	model: EveModel,
	options: Options,
	afterFixed?: (fixture: Fixture, id: string, hash: string) => Promise<void>,
) {
	const pins: Pin[] = [];
	const budget = options.budget ?? 5;
	assert(Number.isSafeInteger(budget) && budget >= 1 && budget <= 5);
	return withFixture(
		async (f, observer) => {
			const { db, task, execution, workspace, projectId } = f;
			const [source] = pins;
			const baseline = await checkProgram(
				f,
				computer,
				source.revisionId,
				source.sha256,
			);
			assert(baseline.visible && !baseline.changed && !baseline.boundary);
			await new Billing(db).setLimit(
				"workspace",
				execution.workspaceId,
				"tokens",
				budget,
			);
			const charges = new Map<string, number>();
			let admitted = false,
				unfunded = false,
				denied = false,
				yielded = false;
			const capture: { output?: { text: string; id: string; sha256: string } } =
				{};
			const makeAgent = () =>
				createAgent(
					{
						db,
						clock: () => new Date(),
						key: () => new Uint8Array(32),
						leaseMs: 60000,
						start: () => ({
							identity: f.identity,
							profile: model.profile,
							lookup: async () => null,
							async policy(p, ctx) {
								if (p.kind === "model") return denied ? "deny" : "allow";
								if (
									p.kind === "call" &&
									p.name === "computer.run" &&
									!capture.output
								) {
									try {
										if (isDeepStrictEqual(JSON.parse(p.input).inputs, pins)) {
											// Later guards already include this operation's reservation.
											if (
												!admitted &&
												ctx.remaining <
													1 + (model.levels.get("default") ?? Infinity)
											) {
												unfunded = denied = true;
												return "deny";
											}
											admitted = true;
											return "allow";
										}
									} catch {}
								}
								denied = true;
								return "deny";
							},
							model: {
								profile: model.profile,
								levels: model.levels,
								async *stream(ctx, d) {
									assert(!charges.has(d.id) && charges.size < 2);
									assert.deepEqual(
										JSON.parse(ctx.assignment.inputs.pins),
										pins,
									);
									assert.equal(ctx.assignment.inputs.source, broken);
									if (charges.size === 1) {
										const { name, id, untrusted } = JSON.parse(
											ctx.recent.at(-1) ?? "{}",
										);
										assert(
											name === "computer.run" &&
												typeof id === "string" &&
												id &&
												typeof untrusted.text === "string",
										);
										assert.deepEqual(JSON.parse(ctx.evidence.at(-1) ?? "{}"), {
											name,
											id,
											status: "private",
										});
										assert.equal(digest(untrusted.text), untrusted.sha256);
										capture.output = {
											id,
											text: untrusted.text,
											sha256: untrusted.sha256,
										};
									}
									const result = yield* model.stream(ctx, d);
									charges.set(d.id, result.actual);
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
			const result = await makeAgent().dispatch(signal, "request");
			const output = capture.output;
			const ready =
				result.status === "waiting" && yielded && !denied && !!output;
			if (ready)
				assert.equal((await makeAgent().dispatch(signal)).status, "idle");
			const ledger = async () =>
				(
					await observer.query(
						`select operation_id,f.capability,f.evidence,b.spent::float8 as spent,b.held::float8 as held,b.state,b.invalid,
 b.person_id,b.workspace_id,b.goal_id,b.grant_revision,b.resource
 from (select * from commitment_effect where task=$1 and operation_id not like 'seed-skill:%') f
 full join (select * from billing_usage where operation_id not like 'seed-skill:%') b using(operation_id) order by operation_id`,
						[task],
					)
				).rows;
			const rows = await ledger();
			const calls = charges.size;
			const tools = rows.filter((row) => row.capability === "computer.run");
			assert(tools.length <= 1);
			assert.equal(rows.length, calls + tools.length);
			let spent = 0;
			for (const row of rows) {
				assert(
					row.state === "settled" &&
						!row.invalid &&
						row.held === 0 &&
						row.resource === "tokens" &&
						Number.isSafeInteger(row.spent) &&
						row.spent >= 0,
				);
				assert(
					row.person_id === execution.personId &&
						row.workspace_id === execution.workspaceId &&
						row.goal_id === execution.goalId &&
						row.grant_revision === execution.grantRevision,
				);
				if (row.capability === "compute") {
					assert(charges.has(row.operation_id));
					assert.equal(row.spent, charges.get(row.operation_id));
				} else {
					assert.equal(row.capability, "computer.run");
					assert.equal(row.spent, 1);
					assert.deepEqual(JSON.parse(JSON.parse(row.evidence).evidence), {
						name: "computer.run",
						id: row.operation_id,
						status: "private",
					});
				}
				spent += row.spent;
			}
			assert(spent <= budget);
			const receipts = {
				baseline,
				calls,
				operation: tools[0]?.operation_id as string | undefined,
				spent,
				budget,
				held: 0,
			};
			const revisions = async () =>
				(
					await observer.query(
						"select revision_id from workspace_revision where project_id=$1 and path='parser.cjs'",
						[projectId],
					)
				).rows;
			assert.equal((await revisions()).length, 1);
			if (!ready || !output) {
				return {
					...receipts,
					status: "stopped" as const,
					reason: unfunded ? "budget" : denied ? "denied" : result.status,
				};
			}
			assert.equal(calls, 2);
			assert.equal(output.id, receipts.operation);
			const {
				rows: [checkpoint],
			} = await observer.query(
				"select checkpoint from commitment_task where id=$1",
				[task],
			);
			const saved = JSON.parse(checkpoint.checkpoint.progress);
			assert.deepEqual(saved.recent, []);
			assert.deepEqual(
				checkpoint.checkpoint.evidence.map((e: string) => JSON.parse(e)),
				[{ name: "computer.run", id: output.id, status: "private" }],
			);
			const original = await workspace.export(execution, source.revisionId);
			assert.equal(digest(original.content), source.sha256);
			assert.equal(original.content.toString(), broken);
			if (options.withdrawBeforePublish) {
				await db`update identity_goal set work=false where goal_id=${execution.goalId}`;
			}
			const stage = () =>
				workspace.stage(execution, {
					projectId,
					path: "parser.cjs",
					baseId: source.revisionId,
					content: Buffer.from(output.text),
					provenance: {
						inputs: [source.revisionId],
						procedure: output.id,
						assumptions: [],
						limitations: ["Synthetic repair"],
					},
				});
			if (options.withdrawBeforePublish) {
				assert(!(await f.identity.recheck(execution))?.work);
				await assert.rejects(stage, /Workspace access denied/);
				assert.equal((await revisions()).length, 1);
				return { ...receipts, status: "stopped" as const, reason: "withdrawn" };
			}
			const { revisionId } = await stage();
			assert.equal(await workspace.publish(execution, revisionId), "published");
			const file = await workspace.export(execution, revisionId);
			assert.equal(file.digest, output.sha256);
			assert.equal(digest(file.content), output.sha256);
			const history = await workspace.history(
				execution,
				projectId,
				"parser.cjs",
			);
			assert.equal(history.length, 2);
			const current = history.filter((r) => r.current);
			assert.equal(current.length, 1);
			const [head] = current;
			assert(
				head.publishedAt &&
					head.revisionId === revisionId &&
					head.baseId === source.revisionId,
			);
			assert.deepEqual(head.provenance.inputs, [source.revisionId]);
			assert.equal(head.provenance.procedure, output.id);
			const grade = await checkProgram(f, computer, revisionId, file.digest);
			await afterFixed?.(f, revisionId, file.digest);
			assert.equal((await makeAgent().dispatch(signal)).status, "idle");
			assert.equal((await revisions()).length, 2);
			assert.deepEqual(await ledger(), rows);
			assert.equal(charges.size, calls);
			return {
				...receipts,
				status: grade.failures.length
					? ("failed" as const)
					: ("passed" as const),
				revisionId,
				source,
				sha256: file.digest,
				grade,
			};
		},
		{
			async prepare({ workspace, execution, projectId }) {
				const imported = await workspace.importFile(
					execution,
					projectId,
					"parser.cjs",
					Buffer.from(broken),
				);
				assert.equal(imported.status, "published");
				const { revisionId } = imported.revision;
				const file = await workspace.export(execution, revisionId);
				assert.equal(file.content.toString(), broken);
				pins.push({ revisionId, sha256: digest(file.content) });
				return {
					outcome,
					success: "Repair the parser without regressing valid inputs",
					stop: "Compute once and yield",
					audience: "owner",
					inputs: {
						pins: JSON.stringify(pins),
						source: file.content.toString(),
						visible: JSON.stringify(visible),
					},
					capabilities: ["compute", "computer.run"],
				};
			},
		},
	);
}
