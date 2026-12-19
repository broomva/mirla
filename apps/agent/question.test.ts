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

for (const trial of [
	"fallback",
	"fallbackApproval",
	"resumeRead",
	"revokeRead",
] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`independent or checkpointed read ${trial}`,
		async () => {
			const fallback = trial === "fallback" || trial === "fallbackApproval";
			const seen: Context[] = [];
			const result = await runAgentQuestion(
				(role) =>
					scripted((c) => {
						if (role === "peer")
							return {
								kind: "answer",
								text: fallback ? "decline" : "confirm",
							};
						seen.push(c);
						if (seen.length === 1) return call("records.ask", {});
						if (seen.length === 2) return call("workspace.projects", {});
						return wait;
					}),
				trial,
			);
			expect(result.status).toBe(
				trial === "fallbackApproval" ? "approval" : "waiting",
			);
			expect(result.attempts).toHaveLength(1);
			expect(JSON.stringify(seen[1]?.evidence)).toContain(
				fallback ? "No verified peer confirmation" : "East gate only",
			);
			const allowed = trial === "fallback" || trial === "resumeRead";
			expect(result.reads).toBe(allowed ? 2 : 0);
			expect(
				result.ledger.filter((b) => b.capability === "workspace.projects"),
			).toHaveLength(Number(allowed));
			expect(result.ledger.reduce((n, b) => n + b.spent, 0)).toBe(
				allowed ? 5 : trial === "fallbackApproval" ? 3 : 4,
			);
			expect(result.ledger.every((b) => b.held === 0)).toBe(true);
		},
		20000,
	);
}

for (const trial of [
	"approveRead",
	"withdrawnApproval",
	"expiredApproval",
	"missingApproval",
	"deniedRead",
] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`fresh approval check ${trial}`,
		async () => {
			const planner: Context[] = [];
			const replacement: Context[] = [];
			const peer: Context[] = [];
			const result = await runAgentQuestion((role) => {
				if (role === "peer")
					return scripted((c) => {
						peer.push(c);
						return { kind: "answer", text: "confirm" };
					});
				if (role === "replacement")
					return scripted((c) => {
						replacement.push(c);
						return wait;
					});
				return scripted((c) => {
					planner.push(c);
					if (planner.length === 1) return call("records.ask", {});
					if (planner.length === 2) return call("workspace.projects", {});
					return wait;
				});
			}, trial);
			const projection = {
				subject: "entrance",
				revision: result.revision,
				assertion: "East gate only",
			};
			const stillApproved = trial === "approveRead";
			expect(result.status).toBe(stillApproved ? "approval" : "waiting");
			expect(result.reads).toBe(0);
			expect(result.prepared).toBe(1);
			expect(result.attempts).toHaveLength(1);
			expect(peer).toHaveLength(1);
			expect(peer[0]?.evidence).toEqual([JSON.stringify(projection)]);
			expect(result.questions).toHaveLength(1);
			const [q] = result.questions;
			expect(q).toMatchObject({
				requester: result.root,
				responder: result.peer,
				revision: result.revision,
				result: "answer",
			});
			expect(result.receipts).toHaveLength(1);
			expect(result.receipts[0]).toMatchObject({
				operation_id: q.operation_id,
				evidence: JSON.stringify({ asked: q.operation_id }),
			});
			expect(planner).toHaveLength(2);
			expect(planner[1]?.evidence).toEqual([
				JSON.stringify({ answered: q.operation_id, ...projection }),
			]);
			expect(replacement).toHaveLength(Number(!stillApproved));
			if (!stillApproved) {
				expect(replacement[0]?.recent).toContain("Denied: workspace.projects");
				if (trial === "deniedRead")
					expect(replacement[0]?.evidence).toEqual([
						JSON.stringify({ answered: q.operation_id, ...projection }),
					]);
				else {
					expect(replacement[0]?.evidence).toEqual([
						"No verified peer confirmation",
					]);
					expect(JSON.stringify(replacement)).not.toContain(
						projection.assertion,
					);
				}
			}
			const rows = Array.from(result.ledger);
			expect(rows.some((b) => b.capability === "notify")).toBe(false);
			expect(rows.some((b) => b.capability === "workspace.projects")).toBe(
				false,
			);
			expect(rows.filter((b) => b.capability === "records.ask")).toHaveLength(
				1,
			);
			expect(rows.find((b) => b.operation_id === q.operation_id)?.spent).toBe(
				0,
			);
			expect(JSON.stringify(rows)).not.toContain(projection.assertion);
			expect(
				rows.every((b) => b.held === 0 && b.state === "settled" && !b.invalid),
			).toBe(true);
			expect(rows.reduce((n, b) => n + b.spent, 0)).toBe(stillApproved ? 3 : 4);
			expect(
				rows.filter((b) => b.task !== result.task).map((b) => b.operation_id),
			).toEqual(result.attempts);
			expect(result.before).toBeDefined();
			if (result.before) {
				expect(result.before.questions).toHaveLength(1);
				expect(q.id).toBe(result.before.questions[0].id);
				expect(result.before.receipts).toHaveLength(1);
				const prior = Array.from(result.before.ledger);
				expect(prior.reduce((n, b) => n + b.spent, 0)).toBe(3);
				for (const b of prior) expect(rows).toContainEqual(b);
				const added = rows.filter(
					(b) => !prior.some((p) => p.operation_id === b.operation_id),
				);
				if (stillApproved) {
					expect(rows).toEqual(prior);
					expect(added).toHaveLength(0);
				} else {
					expect(added).toHaveLength(1);
					expect(added[0]).toMatchObject({
						task: result.task,
						capability: "compute",
						spent: 1,
						held: 0,
						state: "settled",
						invalid: false,
					});
					expect(JSON.parse(added[0].evidence)).toEqual({ decision: wait });
				}
			}
		},
		20000,
	);
}
