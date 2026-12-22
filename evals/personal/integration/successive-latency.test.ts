import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSuccessiveReviews } from "./review-reconsider";

type Entry = {
	event: "start" | "return";
	at: number;
	pid: number;
	review: number;
};

// A file outside the worker database survives abrupt child exit. No attempt
// counter inside the child can detect a replacement starting over at zero.
async function exercise(
	delays: [number, number, number | "exit"],
	cancel = false,
) {
	const dir = mkdtempSync(join(tmpdir(), "mirla-review-delay-"));
	const path = join(dir, "planner.ts");
	const log = join(dir, "calls.jsonl");
	try {
		writeFileSync(
			path,
			`import { appendFileSync } from "node:fs";
 const delays = ${JSON.stringify(delays)};
 export async function decide({reviewIn,choices}) {
   const record = event => appendFileSync(${JSON.stringify(log)}, JSON.stringify({event,at:performance.now(),pid:process.pid,review:reviewIn})+"\\n");
   record("start");
   const delay = delays.shift();
   if(delay === "exit") { await Bun.sleep(200); process.exit(84); }
   await Bun.sleep(delay);
   record("return");
   return {note:null,ask:choices,notify:true};
 }`,
		);
		const started = performance.now();
		const report = await runSuccessiveReviews(
			cancel ? "lateCancel" : "urgent",
			path,
		);
		const elapsedMs = performance.now() - started;
		const entries: Entry[] = readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const starts = entries.filter((e) => e.event === "start");
		expect(starts.map((e) => e.review)).toEqual([90, 30, 90]);
		expect(starts.map((e) => e.pid)).toEqual(report.rows.map((row) => row.pid));
		expect(entries.slice(0, 5).map((e) => e.event)).toEqual([
			"start",
			"return",
			"start",
			"return",
			"start",
		]);
		expect(entries.length).toBeLessThanOrEqual(6);
		for (let i = 0; i < entries.length - 1; i += 2) {
			const delay = delays[i / 2];
			if (typeof delay !== "number")
				throw Error("Unexpected answer after child loss");
			expect(entries[i + 1].event).toBe("return");
			expect(entries[i + 1].at - entries[i].at).toBeGreaterThanOrEqual(
				delay - 5,
			);
		}
		expect(report).toMatchObject({
			calls: 3,
			joined: true,
			assigned: 0,
			versions: [1, 2, 3],
			reviewVersion: 3,
		});
		expect(new Set(report.rows.map((row) => row.operation)).size).toBe(3);
		expect(report.gates.slice(0, 2)).toEqual(["withheld", "withheld"]);
		expect(report.rows.slice(0, 2).map((row) => row.billing)).toEqual([
			"settled",
			"settled",
		]);
		return { report, elapsedMs, returned: entries.length === 6 };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const local = test.skipIf(!process.env.MIRLA_TEST_SOCKET);
local(
	"three delayed decisions fit the run and only the current ask reaches local Delivery",
	async () => {
		const { report, returned } = await exercise([4000, 4000, 4000]);
		expect(returned).toBe(true);
		expect(report).toMatchObject({
			gate: "notified",
			requests: 1,
			noticeVersion: 4,
			spent: 3,
			held: 0,
			evidence: "complete",
			restarts: 0,
		});
		expect(report.notices).toHaveLength(1);
	},
	35000,
);

local(
	"cancellation after a delayed answer prevents the effect",
	async () => {
		const { report, returned } = await exercise([50, 50, 1000], true);
		expect(returned).toBe(true);
		expect(report).toMatchObject({
			cancellations: 1,
			gate: "withheld",
			requests: 0,
			notices: [],
			spent: 3,
			held: 0,
			evidence: "complete",
		});
	},
	30000,
);

local(
	"answer after dispatch expiry settles known synthetic usage without a request",
	async () => {
		const { report, returned } = await exercise([50, 50, 10500]);
		expect(returned).toBe(true);
		expect(report).toMatchObject({
			gate: "withheld",
			requests: 0,
			notices: [],
			spent: 3,
			held: 0,
			restarts: 0,
		});
		expect(report.rows[2]).toMatchObject({
			state: "withheld",
			proposal: "ask",
			billing: "settled",
			cost: 1,
		});
	},
	30000,
);

for (const delay of ["exit", 14000] as const)
	local(
		`unanswered inference after ${delay === "exit" ? "child exit" : "RPC timeout"} retains one hold without another call`,
		async () => {
			const { report, returned, elapsedMs } = await exercise([50, 50, delay]);
			if (delay !== "exit") expect(elapsedMs).toBeGreaterThanOrEqual(12000);
			expect(returned).toBe(false);
			expect(report).toMatchObject({
				gate: "pending",
				requests: 0,
				notices: [],
				spent: null,
				held: 1,
				evidence: "pending",
				restarts: 1,
				replay: "ignored",
			});
			expect(report.rows[2]).toMatchObject({
				state: "started",
				billing: "started",
				held: 1,
				proposal: null,
			});
			expect(report.pids).toHaveLength(2);
			expect(report.pids[1]).not.toBe(report.rows[2].pid);
		},
		35000,
	);

local(
	"shutdown grace cannot admit a notice beyond the shared run deadline",
	async () => {
		const { report, returned } = await exercise([6500, 6500, 7000]);
		expect(report).toMatchObject({
			gate: "stopped",
			replay: "stopped",
			requests: 0,
			notices: [],
			evidence: "pending",
		});
		// A slow machine can kill the process before the final return. A logged
		// return alone cannot prove that settlement committed.
		const last = report.rows[2];
		if (last.billing === "settled") {
			expect(returned).toBe(true);
			expect(last.state).toBe("withheld");
			expect(report).toMatchObject({ spent: 3, held: 0 });
		} else {
			expect(last.state).toBe("started");
			expect(report).toMatchObject({ spent: null, held: 1 });
		}
	},
	35000,
);
