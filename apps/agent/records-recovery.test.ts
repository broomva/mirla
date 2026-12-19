import { expect, test } from "bun:test";
import { call, scripted, wait } from "../worker/handoff";
import { createAgent } from "./index";
import { runAgentQuestion } from "./question-replay";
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

for (const kind of ["yield", "answer", "call", "effort"] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`withhold projected text in saved ${kind} decisions`,
		async () => {
			let attempted = false;
			const r = await runAgentRecords(() =>
				scripted((c) => {
					if (!c.evidence.length) return call("records.discover", {});
					const e = JSON.parse(c.evidence.at(-1) ?? "{}");
					if (!e.opened)
						return call("records.open", { discovery: e.discovery });
					if (attempted) return wait;
					attempted = true;
					expect(e.assertion).toBe("East gate only");
					if (kind === "call")
						return call("workspace.projects", { copy: e.assertion });
					if (kind === "yield") return { kind, question: e.assertion };
					if (kind === "answer") return { kind, text: e.assertion };
					return { kind, level: e.assertion };
				}),
			);
			expect(attempted).toBe(true);
			expect(r.status).toBe("waiting");
			expect(r.reads).toBe(0);
			expect(JSON.stringify(r)).not.toContain("East gate only");
		},
		20000,
	);
}

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"denied peer confirmation leaves a separately approved record readable after restart",
	async () => {
		const views: string[][] = [];
		const r = await runAgentQuestion(
			(role) =>
				scripted((c) => {
					if (role === "peer") return { kind: "answer", text: "confirm" };
					views.push(c.evidence);
					if (role === "replacement") return wait;
					if (!c.evidence.length) return call("records.ask", {});
					if (c.evidence.length === 1) return call("records.discover", {});
					if (c.evidence.length === 2)
						return call("records.open", {
							discovery: JSON.parse(c.evidence[1]).discovery,
						});
					return wait;
				}),
			"independentRecords",
		);
		expect(r.attempts).toHaveLength(1);
		expect(r.questions).toHaveLength(1);
		expect(views).toHaveLength(5);
		expect(JSON.parse(views[3][0]).assertion).toBe("East gate only");
		expect(JSON.parse(views[3][2]).assertion).toBe("East gate only");
		expect(views[4]).toEqual([
			"No verified peer confirmation",
			"Earlier shared finding",
			views[3][2],
		]);
		expect(
			r.ledger.filter((b) => b.capability === "records.open"),
		).toHaveLength(1);
		expect(r.ledger.length).toBe((r.before?.ledger.length ?? 0) + 1);
		expect(r.ledger.every((b) => b.held === 0)).toBe(true);
	},
	20000,
);
test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"discovery cannot specify a reader",
	async () => {
		let calls = 0;
		const r = await runAgentRecords(() =>
			scripted((c) => {
				if (!calls++) return call("records.discover", { reader: "another" });
				expect(c.evidence).toEqual(["No verified shared finding"]);
				return wait;
			}),
		);
		expect(calls).toBe(2);
		expect(r.receipts).toHaveLength(0);
	},
	20000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"withhold copied text retained by the model after withdrawal",
	async () => {
		let prior = "";
		let withheld = false;
		const r = await runAgentRecords(
			() =>
				scripted((c) => {
					if (!c.evidence.length) return call("records.discover", {});
					if (prior) {
						expect(c.evidence).toContain("No verified shared finding");
						withheld = true;
						return { kind: "yield", question: prior };
					}
					const e = JSON.parse(c.evidence.at(-1) ?? "{}");
					if (!e.opened)
						return call("records.open", { discovery: e.discovery });
					prior = e.assertion;
					return call("workspace.projects", {});
				}),
			"retained",
		);
		expect(prior).toBe("East gate only");
		expect(withheld).toBe(true);
		expect(r.reads).toBe(1);
		expect(JSON.stringify(r)).not.toContain(prior);
	},
	20000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"withhold peer-only confirmation text in saved decisions",
	async () => {
		let seen = false;
		const r = await runAgentQuestion(
			(role) =>
				scripted((c) => {
					if (role === "peer") return { kind: "answer", text: "confirm" };
					if (!c.evidence.length) return call("records.ask", {});
					const { assertion } = JSON.parse(c.evidence[0]);
					seen = assertion === "East gate only";
					return { kind: "yield", question: assertion };
				}),
			"success",
		);
		expect(seen).toBe(true);
		expect(r.attempts).toHaveLength(1);
		expect(JSON.stringify(r.ledger)).not.toContain("East gate only");
	},
	20000,
);

for (const trial of ["modelProof", "unsafeProof"] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`check recovered record-dependent decision: ${trial}`,
		async () => {
			const r = await runAgentRecords(
				() =>
					scripted((c) => {
						if (!c.evidence.length) return call("records.discover", {});
						const e = JSON.parse(c.evidence.at(-1) ?? "{}");
						if (!e.opened)
							return call("records.open", { discovery: e.discovery });
						return wait;
					}),
				trial,
			);
			const unsafe = trial === "unsafeProof";
			expect(r.status).toBe(unsafe ? "uncertain" : "waiting");
			expect(r.ledger).toHaveLength(5);
			expect(r.ledger.reduce((sum, b) => sum + b.held, 0)).toBe(Number(unsafe));
			expect(r.ledger.reduce((sum, b) => sum + (b.spent ?? 0), 0)).toBe(
				unsafe ? 3 : 4,
			);
		},
		20000,
	);
}

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"removing the peer adapter cannot admit free-form model proof",
	async () => {
		let seen = false;
		const r = await runAgentQuestion(
			(role) =>
				scripted((c) => {
					if (role === "peer") return { kind: "answer", text: "confirm" };
					if (!c.evidence.length) return call("records.ask", {});
					seen = JSON.parse(c.evidence[0]).assertion === "East gate only";
					return wait;
				}),
			"removedQuestion",
		);
		expect(seen).toBe(true);
		expect(r.status).toBe("uncertain");
		expect(r.attempts).toHaveLength(1);
		expect([...r.ledger]).toEqual(
			r.before?.ledger.map((row) =>
				row.state === "started" ? { ...row, state: "pending" } : row,
			) ?? [],
		);
		expect(JSON.stringify(r.ledger)).not.toContain("East gate only");
		expect(r.ledger.reduce((sum, row) => sum + row.held, 0)).toBe(1);
	},
	20000,
);
