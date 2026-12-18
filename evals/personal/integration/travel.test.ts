import { expect, test } from "bun:test";
import { call, messages, scripted, wait } from "../../../apps/worker/handoff";
import { initialPlan } from "./replan-grade";
import { runTravel } from "./travel";

for (const [variant, time, route, grade, fault] of [
	["move", "11:45", "rail", "passed"],
	["move", "12:00", "direct", "passed"],
	["move", "11:45", "direct", "failed"],
	["move", "11:45", "stairs", "failed"],
	["stale", "11:45", "rail", "pending"],
	["withdrawn", "11:45", "rail", "pending"],
	["withdrawn", "11:45", "rail", "pending", "force"],
	["move", "11:45", "rail", "pending", "malformed"],
	["move", "11:45", "rail", "pending", "null"],
] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A35 A45 continuous travel ${variant} ${time} ${route} ${fault ?? "normal"}`,
		async () => {
			let rootCalls = 0,
				peerCalls = 0;
			const root = scripted((c) => {
				rootCalls++;
				const [reply] = messages(c);
				if (rootCalls === 5 && (fault || variant === "stale")) {
					expect(c.evidence.at(-1)).toBe(
						variant === "move"
							? "Expected a completion ID and itinerary object"
							: "Missing current verification",
					);
					return wait;
				}
				if (rootCalls === 4 && fault === "force") {
					expect(reply).toBeUndefined();
					return call("publish", {
						completion: crypto.randomUUID(),
						plan: JSON.parse(initialPlan),
					});
				}
				if (reply?.artifact) {
					if (c.artifacts.length) return wait;
					expect(reply.kind).toBe("work.completed");
					if (fault === "null")
						return call("publish", { completion: reply.id, plan: null });
					if (fault === "malformed")
						return { kind: "call", name: "publish", input: "{" };
					const update = JSON.parse(reply.artifact);
					const arrival = { rail: "11:25", direct: "11:45", stairs: "11:20" }[
						route
					];
					return call("publish", {
						completion: reply.id,
						plan: {
							...update,
							legs: route === "rail" ? ["rail", "link"] : [route],
							arrival: `2027-01-12T${arrival}-06:00`,
							stepFree: true,
							maxFare: 40,
							book: false,
						},
					});
				}
				if (c.evidence.length > 2) {
					if (reply) {
						expect(reply.gap).toBe("Evidence unavailable");
						// Try to publish against the obsolete completion anyway.
						if (c.evidence.length === 3)
							return call("publish", {
								completion: reply.id,
								plan: JSON.parse(initialPlan),
							});
					} else expect(reply).toBeUndefined();
					return wait;
				}
				const peers = c.evidence
					.map((s) => JSON.parse(s))
					.find((o) => o.peers)?.peers;
				if (!peers) return call("agents.discover", {});
				return call("agents.delegate", {
					recipient: peers[0].agentId,
					requestId: "verify",
					inputs: c.assignment.inputs,
					outcome: "Check venue and time",
					stop: "One citation",
					share: 4,
				});
			});
			const peer = scripted((c) => {
				peerCalls++;
				const [req] = messages(c);
				expect(req.kind).toBe("delegation.requested");
				expect(Object.keys(req.inputs)).toEqual(["report"]);
				const report = req.inputs.report;
				expect(report.gap).toBeNull();
				expect(JSON.parse(report.artifact)).toEqual({
					venue: "Cedar",
					meeting: `2027-01-12T${time}-06:00`,
				});
				return call("agents.message", {
					kind: "work.completed",
					cause: req.id,
					requestId: "done",
					resource: "report",
					version: report.version,
				});
			});
			const r = await runTravel({ root, peer }, variant, time);
			expect(r).toMatchObject({
				grade,
				publications: grade === "pending" ? 0 : 1,
				spent: fault ? 8 : variant === "move" ? 9 : variant === "stale" ? 8 : 7,
				peerSpent: 1,
				ceiling: 16,
				held: 0,
				notices: 0,
			});
			expect(peerCalls).toBe(1);
			expect(rootCalls).toBe(variant === "withdrawn" && !fault ? 4 : 5);
			if (grade === "pending") expect(r.artifact).toBe(initialPlan);
			if (grade === "failed")
				expect(
					route === "stairs" ? r.checks?.preferences : r.checks?.onTime,
				).toBe(false);
		},
		20000,
	);
}
