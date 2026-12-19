import { expect, test } from "bun:test";
import type { Context } from "../../packages/runtime";
import { call, scripted, wait } from "../worker/handoff";
import { createAgent } from "./index";
import { runAgentQuestion } from "./question-replay";

for (const trial of [
	"default",
	"invalid",
	"malformed",
	"success",
	"repeat",
	"answer",
	"recover",
	"missing",
	"expired",
	"withdraw",
	"policy",
	"guard",
	"during",
	"budget",
] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`portable peer question ${trial}`,
		async () => {
			const planner: Context[] = [];
			const peer: Context[] = [];
			const r = await runAgentQuestion((role) => {
				if (role === "peer") {
					const model = scripted((c) => {
						peer.push(c);
						return { kind: "answer", text: "confirm" };
					});
					if (trial === "budget") model.levels = new Map([["default", 50]]);
					return model;
				}
				return scripted((c) => {
					planner.push(c);
					if (planner.length === 2 && trial === "answer")
						return { kind: "answer", text: "Never send" };
					if (planner.length === 2 && trial === "repeat")
						return call("records.ask", {});
					if (trial === "default" || c.evidence.length) return wait;
					if (trial === "malformed")
						return { kind: "call", name: "records.ask", input: "\u00a0{}" };
					if (trial === "success")
						return { kind: "call", name: "records.ask", input: " \r\n{\t}\n" };
					return call(
						"records.ask",
						trial === "invalid" ? { peer: "other" } : {},
					);
				});
			}, trial);
			expect(r.status).toBe(trial === "guard" ? "denied" : "waiting");
			expect(planner[0]?.capabilities.includes("records.ask")).toBe(
				trial !== "default",
			);
			if (trial === "answer") {
				expect(planner[0]?.assignment.capabilities).toContain("notify");
				expect(planner[2]?.recent).toContain("Denied: notify");
			}
			const asked = !["default", "invalid", "malformed"].includes(trial);
			const executed = asked && trial !== "budget";
			const confirmed =
				executed && !["missing", "withdraw", "expired"].includes(trial);
			const received = confirmed && trial !== "policy" && trial !== "guard";
			expect(r.questions).toHaveLength(Number(asked));
			expect(r.prepared).toBe(Number(asked));
			expect(r.attempts).toHaveLength(Number(executed));
			expect(peer).toHaveLength(Number(executed));
			const projection = {
				subject: "entrance",
				revision: r.revision,
				assertion: "East gate only",
			};
			if (executed)
				expect(peer[0]?.evidence).toEqual([JSON.stringify(projection)]);
			const [q] = r.questions;
			if (asked)
				expect(q).toMatchObject({
					requester: r.root,
					responder: r.peer,
					revision: r.revision,
					result: confirmed ? "answer" : trial === "missing" ? null : "gap",
				});
			expect(r.receipts).toHaveLength(Number(confirmed));
			if (confirmed)
				expect(r.receipts[0]).toMatchObject({
					operation_id: q.operation_id,
					evidence: JSON.stringify({ asked: q.operation_id }),
				});
			expect(planner).toHaveLength(
				["default", "guard"].includes(trial)
					? 1
					: ["repeat", "answer"].includes(trial)
						? 3
						: 2,
			);
			if (received)
				expect(planner[1]?.evidence).toEqual([
					JSON.stringify({ answered: q.operation_id, ...projection }),
				]);
			else expect(JSON.stringify(planner)).not.toContain(projection.assertion);
			const rows = Array.from(r.ledger);
			expect(rows.some((b) => b.capability === "notify")).toBe(false);
			expect(JSON.stringify(rows)).not.toContain(projection.assertion);
			expect(
				rows.every((b) => b.held === 0 && b.state === "settled" && !b.invalid),
			).toBe(true);
			expect(rows.reduce((n, b) => n + b.spent, 0)).toBe(
				planner.length + Number(executed),
			);
			expect(
				rows.filter((b) => b.task !== r.task).map((b) => b.operation_id),
			).toEqual(r.attempts);
			expect(rows.filter((b) => b.capability === "records.ask")).toHaveLength(
				Number(trial !== "default") + Number(trial === "repeat"),
			);
			if (asked)
				expect(rows.find((b) => b.operation_id === q.operation_id)?.spent).toBe(
					0,
				);
			if (r.before) {
				expect(q.id).toBe(r.before.questions[0].id);
				for (const b of r.before.ledger) expect(rows).toContainEqual(b);
			}
			if (trial === "during")
				expect(JSON.stringify(rows)).toContain("Peer confirmation unavailable");
		},
		20000,
	);
}

test("isolated file reader rejects a mixed question service", () => {
	const bad = {
		file: {
			export: async () => {
				throw Error("unexpected");
			},
		},
		question: {},
	};
	expect(() => createAgent({} as never, {} as never, bad as never)).toThrow(
		"Expected an isolated file reader",
	);
});

for (const trial of ["fallback", "resumeRead", "revokeRead"] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`independent or checkpointed read ${trial}`,
		async () => {
			const seen: Context[] = [];
			const result = await runAgentQuestion(
				(role) =>
					scripted((c) => {
						if (role === "peer")
							return {
								kind: "answer",
								text: trial === "fallback" ? "decline" : "confirm",
							};
						seen.push(c);
						if (seen.length === 1) return call("records.ask", {});
						if (seen.length === 2) return call("workspace.projects", {});
						return wait;
					}),
				trial,
			);
			expect(result.status).toBe("waiting");
			expect(result.attempts).toHaveLength(1);
			expect(JSON.stringify(seen[1]?.evidence)).toContain(
				trial === "fallback"
					? "No verified peer confirmation"
					: "East gate only",
			);
			const allowed = trial !== "revokeRead";
			expect(result.reads).toBe(allowed ? 2 : 0);
			expect(
				result.ledger.filter((b) => b.capability === "workspace.projects"),
			).toHaveLength(Number(allowed));
			expect(result.ledger.reduce((n, b) => n + b.spent, 0)).toBe(
				allowed ? 5 : 4,
			);
			expect(result.ledger.every((b) => b.held === 0)).toBe(true);
		},
		20000,
	);
}
