import { describe, expect, test } from "bun:test";
import { withFindings } from "./finding-fixture";
import {
	dispatchFinding,
	type FindingModel,
	subscribeFinding,
} from "./findings";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"Standing claim methods",
	() => {
		for (const mode of [
			"direct",
			"linked",
			"peer",
			"yield",
			"competing",
			"same value successor",
			"mutated",
			"late",
		] as const) {
			test(mode, async () => {
				await withFindings(
					async ({ db, root, peer, task, version, publish }) => {
						const initial = await publish("item", "Draft");
						const dependency = await publish("finish", "Matte");
						const until = new Date(Date.now() + 60000);
						await subscribeFinding(
							db,
							root,
							task,
							initial.revision,
							"report",
							until,
							{
								revisions: [dependency.revision],
								confirm: mode === "linked" || mode === "peer",
							},
						);
						const updated = await publish(
							"item",
							"Final",
							initial,
							mode === "linked" ? dependency : undefined,
						);
						const [{ id }] =
							await db`select id from agent_finding_event where revision=${updated.revision}`;
						let retained: Parameters<FindingModel["decide"]>[3];
						const model: FindingModel = {
							maximum: 1,
							async decide(input, _, ask, read) {
								if (!read) throw Error("Missing read");
								retained = read;
								if (mode === "yield")
									return { actual: 1, decision: { kind: "yield" } };
								const source =
									mode === "peer"
										? await ask?.()
										: mode === "late"
											? dependency
											: (await read())[0];
								if (!source) throw Error("Missing evidence");
								if (mode === "competing") await publish("finish", "Gloss");
								if (mode === "same value successor")
									await publish("finish", "Matte", dependency);
								if (mode === "mutated")
									Object.assign(source, { assertion: "Gloss" });
								const assertion = mode === "mutated" ? "Gloss" : "Matte";
								return {
									actual: 1,
									decision: {
										kind: "publish",
										artifact: `${input.assertion} | ${assertion}`,
										claim: {
											subject: "finish",
											assertion,
											revisions: [source.revision],
										},
									},
								};
							},
						};
						const outcome = await dispatchFinding(
							db,
							root,
							task,
							id,
							model,
							30000,
							mode === "peer"
								? {
										peer,
										revision: dependency.revision,
										deadline: until,
										async respond() {
											return "answer";
										},
									}
								: undefined,
						);
						expect(await retained?.()).toEqual([]);
						const ok = ["direct", "linked", "peer"].includes(mode);
						expect(outcome).toBe(
							ok ? "published" : mode === "yield" ? "yielded" : "stale",
						);
						const [turn] =
							await db`select version,support from agent_finding_turn where event=${id}`;
						const [plan] =
							await db`select version,artifact,base from commitment_artifact where current`;
						if (ok) {
							expect(plan.base).toBe(version);
							expect(plan.version).toBe(turn.version);
							expect(plan.artifact).toBe("Final | Matte");
							expect(turn.support).toEqual({
								revisions: [dependency.revision],
								confirmed: mode === "direct" ? null : dependency.revision,
							});
						} else {
							expect(turn.support).toBeNull();
							expect(turn.version).toBeNull();
							expect(plan.version).toBe(version);
						}
						expect(await dispatchFinding(db, root, task, id, model)).toBe(
							"idle",
						);
					},
					{ questions: mode === "peer" },
				);
			}, 15000);
		}
	},
);
