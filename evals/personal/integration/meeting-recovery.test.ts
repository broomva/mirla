import { expect, test } from "bun:test";
import { grade } from "../fixtures/grade";
import { runMeetingRecovery } from "./meeting";

const socket = process.env.MIRLA_DOCKER_SOCKET;
const image = process.env.MIRLA_TEST_IMAGE;
const local = test.skipIf(!process.env.MIRLA_TEST_SOCKET || !socket || !image);
for (const [scenario, maximum, mode] of [
	["initial", 1, "resume"],
	["initial", 2, "resume"],
	["changed", 1, "resume"],
	["changed", 2, "resume"],
	["initial", 1, "missing"],
	["changed", 2, "artifact"],
	["changed", 1, "decision"],
	["initial", 2, "withdraw"],
	["initial", 1, "budget"],
] as const) {
	local(
		`A2 final decision after exit: ${scenario} / ${maximum} / ${mode}`,
		async () => {
			if (!socket || !image) throw Error();
			let ids: string[] = [];
			let operation = "";
			const r = await runMeetingRecovery(
				scenario,
				{ socket, image, seconds: 15, bytes: 16384 },
				{
					worker: `${import.meta.dir}/meeting-interrupt.ts`,
					profile: "synthetic",
					maximum,
					budget: 2 * maximum + 3,
					async afterExit({ db, task, execution, projectId }) {
						const [row] =
							await db`select receipt from synthetic_meeting where task=${task}`;
						const receipt = JSON.parse(row.receipt);
						ids = receipt.operations;
						operation = receipt.operation;
						expect(new Set(ids).size).toBe(2);
						const [usage] =
							await db`select count(*)::int as n,sum(held)::int as held,sum(spent)::int as spent from billing_usage where resource='tokens'`;
						expect({ ...usage }).toEqual({ n: 5, held: maximum, spent: 4 });
						expect(
							await db`select path from workspace_revision where project_id=${projectId} and path in ('comparison.xlsx','report.md')`,
						).toHaveLength(0);
						if (mode === "missing")
							await db`update synthetic_meeting set receipt=null`;
						if (mode === "artifact")
							await db`update synthetic_meeting set artifact=artifact||' '`;
						if (mode === "decision") {
							receipt.result.decision.question = "Another question";
							await db`update synthetic_meeting set receipt=${JSON.stringify(receipt)}`;
						}
						if (mode === "withdraw")
							await db`update identity_goal set work=false where goal_id=${execution.goalId}`;
						if (mode === "budget")
							await db`update billing_limits set ceiling=4 where kind='workspace' and resource='tokens'`;
					},
				},
			);
			expect(r.lookups).toBe(mode === "withdraw" ? 0 : 1);
			expect(r.calls).toBe(3);
			if (mode === "resume") {
				expect(r.status).toBe("published");
				if (r.status !== "published") throw Error("Missing publication");
				expect(r.operations).toEqual(ids);
				expect(new Set(r.outputs).size).toBe(2);
				expect(r.spent).toBe(5);
				expect((await grade(scenario, r.evidence)).passed).toBe(true);
			} else {
				expect(r.status).toBe("pending");
				if (r.status !== "pending") throw Error("Unverified outcome");
				expect(r.reason).toBe(mode === "withdraw" ? "denied" : "uncertain");
				expect(r.usage).toHaveLength(5);
				const held = r.usage.filter((u: { held: number }) => u.held > 0);
				expect(held).toHaveLength(1);
				expect(held[0]).toMatchObject({
					operation_id: operation,
					held: maximum,
					state: mode === "withdraw" ? "started" : "pending",
				});
				expect(
					r.usage
						.filter(
							(u: { capability: string }) => u.capability === "computer.run",
						)
						.map((u: { operation_id: string }) => u.operation_id)
						.sort(),
				).toEqual([...ids].sort());
				expect(
					r.usage.reduce((sum: number, u: { held: number }) => sum + u.held, 0),
				).toBe(maximum);
				expect(
					r.usage.reduce(
						(sum: number, u: { spent: number | null }) => sum + (u.spent ?? 0),
						0,
					),
				).toBe(4);
				expect("evidence" in r).toBe(false);
			}
		},
		30000,
	);
}
