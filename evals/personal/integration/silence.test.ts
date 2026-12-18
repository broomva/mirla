import { describe, expect, test } from "bun:test";
import { observeSilence } from "./silence";
import { day } from "./silence-grade";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"Elapsed standing silence",
	() => {
		for (const arm of ["solo", "team"] as const)
			test(`${arm} has live controls and a quiet short window only`, async () => {
				const report = await observeSilence(
					arm,
					60,
					(point) => {
						point.mono = 0;
					},
					async (db) => {
						const [state] = await db`select count(distinct d.grant_id)=2 and
 bool_and(least(g.deadline,a.expires_at,ig.expires_at,s."expiresAt",sub.expires_at,v.expires_at,d.expires_at,m.expires_at)>clock_timestamp()+interval '24 hours') as valid
 from commitment_goal g cross join identity_authority a cross join identity_goal ig
 cross join "session" s cross join agent_finding_subscription sub
 cross join agent_finding_event v
 join memory_disclosure d on v.revision=d.grant_id and d.current join memory_record m on m.revision=d.summary`;
						expect(state.valid).toBeTrue();
					},
				);
				expect(report).toMatchObject({
					before: true,
					after: true,
					gap: false,
					activity: false,
					stopped: false,
					grade: "pending",
				});
				expect(report.status).toBe("short");
				expect(new Set(report.controls).size).toBe(2);
				expect(report.controlTimes[0]).toBeLessThan(report.samples[0].database);
				expect(report.controlTimes[1]).toBeGreaterThan(
					report.samples.at(-1)?.database ?? Infinity,
				);
				expect(report.elapsed).toBeGreaterThanOrEqual(60);
				expect(report.elapsed).toBeLessThan(day);
				for (const s of report.samples)
					expect(s).toMatchObject({
						eligible: true,
						spent: 0,
						holds: 0,
						calls: 0,
						effects: 0,
						notices: 0,
					});
			}, 15000);

		test("lost observer evidence stays pending", async () => {
			const report = await observeSilence("team", 20, () => {
				throw Error("observer unavailable");
			});
			expect(report).toMatchObject({
				before: true,
				after: false,
				status: "stopped",
				grade: "pending",
			});
		}, 15000);
		test("transient change of eligibility stays pending", async () => {
			const report = await observeSilence("team", 20, undefined, async (db) => {
				await db`update commitment_goal set status='paused'`;
				await db`update commitment_goal set status='active'`;
			});
			expect(report).toMatchObject({
				before: true,
				after: false,
				gap: true,
				grade: "pending",
			});
		}, 15000);
		test("expired subscription cannot earn quiet credit", async () => {
			const report = await observeSilence("team", 20, undefined, async (db) => {
				await db`update agent_finding_subscription set expires_at=clock_timestamp()`;
			});
			expect(report).toMatchObject({
				before: true,
				after: false,
				grade: "pending",
				status: "ineligible",
			});
		}, 15000);
		test("expired credential cannot earn quiet credit", async () => {
			const report = await observeSilence("solo", 20, undefined, async (db) => {
				await db`update "session" set "expiresAt"=now()`;
			});
			expect(report).toMatchObject({
				before: true,
				after: false,
				stopped: true,
				grade: "pending",
			});
		}, 15000);
		for (const revoke of [false, true])
			test(`released hold breaks silence even after expiry=${revoke}`, async () => {
				const report = await observeSilence(
					"team",
					20,
					undefined,
					async (db) => {
						// billing_usage is a view over billing_receipts. Observe the hold
						// through the view before releasing it between samples.
						await db`insert into billing_receipts(operation_id,person_id,workspace_id,goal_id,grant_revision,resource,maximum,state)
 select 'transient',person_id,workspace_id,goal_id,grant_revision,resource,1,'reserved' from billing_receipts`;
						const [row] =
							await db`select held::int from billing_usage where operation_id='transient'`;
						expect(row.held).toBe(1);
						await db`update billing_receipts set state='cancelled' where operation_id='transient'`;
						if (revoke) await db`update "session" set "expiresAt"=now()`;
					},
				);
				expect(report).toMatchObject({
					before: true,
					after: false,
					stopped: revoke,
					grade: "failed",
					activity: true,
					status: "activity",
				});
				if (!revoke)
					expect(report.samples.at(-1)).toMatchObject({
						holds: 0,
						spent: 0,
						effects: 2,
					});
			}, 15000);
		test("restored artifact still records an effect", async () => {
			const report = await observeSilence("team", 20, undefined, async (db) => {
				await db`update commitment_artifact set artifact='Changed'`;
				await db`update commitment_artifact set artifact='Synthetic citation'`;
			});
			expect(report.grade).toBe("failed");
			expect(report.samples.at(-1)?.effects).toBe(2);
		}, 15000);
		test("a removed notice still breaks silence", async () => {
			const report = await observeSilence("solo", 20, undefined, async (db) => {
				await db`insert into delivery_receipt(operation_id,goal,outcome) select operation_id,goal,'denied' from commitment_effect f join commitment_task t on t.id=f.task`;
				await db`delete from delivery_receipt`;
			});
			expect(report.grade).toBe("failed");
			expect(report.samples.at(-1)?.notices).toBe(2);
		}, 15000);
	},
);
