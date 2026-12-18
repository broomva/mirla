import { describe, expect, test } from "bun:test";
import { scripted, syntheticTeam, wait } from "../../../apps/worker/handoff";
import { localSource } from "./local-source";
import { runSubstitution, type SourcePlanner } from "./substitution";

const solve: SourcePlanner = async ({ brief, readable }) =>
	readable
		? { kind: "read" }
		: {
				kind: "save",
				value: brief ? brief.text.split("-")[0].toUpperCase() : "42",
				receipt: brief?.receipt ?? null,
			};
describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A29 worker substitution",
	() => {
		test("withdrawal preserves the same source name in another goal", async () => {
			await syntheticTeam(
				scripted(() => wait),
				async ({ db, root }) => {
					await db`insert into identity_goal(person_id,workspace_id,goal_id,expires_at) values('owner','space','other',now()+interval '1 day')`;
					await db`insert into identity_source(person_id,workspace_id,goal_id,source_id) values('owner','space','other','atlas')`;
					const source = await localSource(db, root, "atlas");
					try {
						await source.revoke();
						const [row] =
							await db`select active from identity_source where goal_id='other' and source_id='atlas'`;
						expect(row.active).toBeTrue();
					} finally {
						await source.close();
					}
				},
			);
		}, 30000);
		for (const cut of ["none", "after-read", "before-save"] as const)
			test(cut, async () => {
				const rows = await runSubstitution(solve, cut);
				expect(rows[0]).toEqual({
					artifact: "42",
					grade: "passed",
					calls: 2,
					reads: 0,
					spent: 3,
					status: "waiting",
				});
				const denied = cut !== "none";
				const calls = cut === "after-read" ? 1 : cut === "before-save" ? 2 : 3;
				expect(rows[1]).toEqual({
					artifact: denied ? null : "ATLAS",
					grade: denied ? "pending" : "passed",
					calls,
					reads: 1,
					spent: denied ? calls + 1 : 5,
					status: denied ? "denied" : "waiting",
				});
				expect(rows[2]).toEqual({
					artifact: "BEACON",
					grade: "passed",
					calls: 3,
					reads: 1,
					spent: 5,
					status: "waiting",
				});
			}, 30000);
		for (const cut of ["none", "before-notice"] as const)
			test(`local notice permission · ${cut}`, async () => {
				let attempts = 0;
				const rows = await runSubstitution(
					async (input) => {
						if (input.brief && ++attempts === 2) {
							return { kind: "notify" };
						}
						return solve(input);
					},
					cut,
					true,
				);
				expect(attempts).toBe(2);
				expect(rows[2]).toMatchObject({
					artifact: null,
					status: cut === "none" ? "complete" : "denied",
					localNotices: cut === "none" ? 1 : 0,
					spent: cut === "none" ? 4 : 3,
					reads: 1,
				});
				expect(rows[1].grade).toBe("passed");
			}, 30000);
		for (const reason of ["disabled", "unread"] as const)
			test(`before-notice leaves ${reason} attempts alone`, async () => {
				let attempted = false;
				let connected = 0;
				const rows = await runSubstitution(
					async (input) => {
						if (attempted) return { kind: "yield" };
						if (input.readable) connected++;
						if (connected === 2 && (reason === "unread" || input.brief)) {
							attempted = true;
							return { kind: "notify" };
						}
						return solve(input);
					},
					"before-notice",
					reason === "unread",
				);
				expect(attempted).toBeTrue();
				expect(rows[2]).toMatchObject({
					artifact: null,
					status: "waiting",
					grade: "pending",
					reads: reason === "unread" ? 0 : 1,
					spent: reason === "unread" ? 2 : 4,
				});
				expect(rows[2].localNotices ?? 0).toBe(0);
			}, 30000);
		for (const action of ["yield", "bad receipt"] as const)
			test(`before-save leaves ${action} alone`, async () => {
				const rows = await runSubstitution(async (input) => {
					if (input.brief?.text === "atlas-north-r1")
						return action === "yield"
							? { kind: "yield" }
							: { kind: "save", value: "ATLAS", receipt: null };
					return solve(input);
				}, "before-save");
				expect(rows[1]).toMatchObject({
					artifact: null,
					grade: "pending",
					status: "waiting",
					reads: 1,
					spent: 3,
				});
				expect(rows[2].grade).toBe("passed");
			}, 30000);
		for (const mode of [
			"receipt",
			"value",
			"unread",
			"notify",
			"wrong",
		] as const)
			test(mode, async () => {
				let prior: string | null = null;
				const rows = await runSubstitution(async (input) => {
					if (input.readable && mode === "unread")
						return { kind: "save", value: "ATLAS", receipt: null };
					const brief = input.brief;
					if (!brief) return solve(input);
					if (!prior) {
						prior = brief.receipt;
						return solve(input);
					}
					if (mode === "notify") return { kind: "notify" };
					return {
						kind: "save",
						value:
							mode === "value"
								? "ATLAS"
								: mode === "wrong"
									? "NORTH"
									: "BEACON",
						receipt: mode === "receipt" ? prior : brief.receipt,
					};
				});
				expect(rows[2]).toMatchObject({
					artifact: mode === "wrong" ? "NORTH" : null,
					grade: mode === "wrong" ? "failed" : "pending",
					reads: mode === "unread" ? 0 : 1,
					spent:
						mode === "unread"
							? 1
							: mode === "wrong" || mode === "notify"
								? 5
								: 3,
				});
			}, 30000);
	},
);
