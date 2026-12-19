import { expect, test } from "bun:test";
import { call, scripted, wait } from "../worker/handoff";
import { createAgent } from "./index";
import { runAgentRecords } from "./records-replay";

for (const trial of [
	"lost",
	"lostMissing",
	"lostCorrupt",
	"lostMismatch",
	"afterOpen",
	"denyOpen",
	"approval",
	"withdrawApproval",
	"supersedeApproval",
	"removedApproval",
	"execute",
	"revokeUse",
	"during",
	"guard",
	"reply",
] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`reopen shared finding: ${trial}`,
		async () => {
			let answered = false;
			const exposures: string[] = [];
			const review =
				trial.endsWith("Approval") ||
				trial === "approval" ||
				trial === "execute" ||
				trial === "revokeUse";
			const r = await runAgentRecords(
				(role) =>
					scripted((c) => {
						if (!c.evidence.length) return call("records.discover", {});
						const entry = c.evidence.find((item) =>
							item.startsWith('{"discovery":'),
						);
						if (!entry) return wait;
						const e = JSON.parse(entry);
						if (!e.opened)
							return call("records.open", { discovery: e.discovery });
						expect(e.assertion).toBe("East gate only");
						exposures.push(role);
						if (role === "planner" && review)
							return call("workspace.projects", {});
						if (trial === "reply" && !answered) {
							answered = true;
							return { kind: "answer", text: "Must stay local" };
						}
						return wait;
					}),
				trial,
			);
			const pending = trial.startsWith("lost") && trial !== "lost";
			expect(r.status).toBe(
				pending
					? "uncertain"
					: trial === "approval"
						? "approval"
						: trial === "guard"
							? "denied"
							: "waiting",
			);
			const opened = r.ledger.filter(
				(row) => row.capability === "records.open",
			);
			expect(opened).toHaveLength(1);
			const [op] = opened;
			expect(op.spent).toBe(pending ? null : 1);
			expect(r.ledger.reduce((sum, row) => sum + row.held, 0)).toBe(
				Number(pending),
			);
			expect(r.reads).toBe(trial === "execute" ? 2 : 0);
			expect(
				r.ledger.filter((row) => row.capability === "workspace.projects"),
			).toHaveLength(Number(trial === "execute"));
			expect(r.ledger.some((row) => row.capability === "notify")).toBe(false);
			if (r.before) {
				const original = r.before.ledger.find(
					(b) => b.operation_id === op.operation_id,
				);
				expect(original?.held).toBe(Number(trial.startsWith("lost")));
			}
			if (trial === "guard" || pending) expect(exposures).toEqual([]);
			if (trial === "lost") expect(exposures).toEqual(["replacement"]);
			if (trial === "afterOpen" || trial === "execute")
				expect(exposures).toEqual(["planner", "replacement"]);
			if (review || trial === "denyOpen") {
				expect(JSON.parse(r.checkpoint.progress).decision?.name).toBe(
					trial === "approval" ? "workspace.projects" : undefined,
				);
				if (trial !== "execute") expect(exposures).toEqual(["planner"]);
			}
			if (trial === "during")
				expect(JSON.stringify(r.checkpoint)).toContain(
					"Shared finding unavailable",
				);
		},
		20000,
	);
}
test("record tools cannot accompany an isolated file service", () => {
	expect(() =>
		createAgent(
			{} as never,
			{} as never,
			{
				file: {
					export: async () => {
						throw Error("unused");
					},
				},
				records: {},
			} as never,
		),
	).toThrow("Expected an isolated file reader");
});
