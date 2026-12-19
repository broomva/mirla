import { expect, test } from "bun:test";
import type { Context } from "../../packages/runtime";
import { call, scripted, wait } from "../worker/handoff";

import { runAgentRecords } from "./records-replay";

const secret = "Author private source only";
const assertion = "East gate only";
const superseded = "West gate only";
const unavailable = "No verified shared finding";
const redacted = "Earlier shared finding";
const unrelated = "00000000-0000-4000-8000-000000000000";

function parseJson(value: string | undefined) {
	if (!value?.startsWith("{")) return null;
	return JSON.parse(value) as Record<string, unknown>;
}

for (const trial of [
	"default",
	"metadata",
	"success",
	"resume",
	"withdraw",
	"supersede",
	"missing",
	"wrong",
	"repeat",
	"combined",
] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`portable shared records ${trial}`,
		async () => {
			const planner: Context[] = [];
			const replacement: Context[] = [];
			const paused = ["resume", "withdraw", "supersede", "missing"].includes(
				trial,
			);
			let discovery: string | undefined;

			const r = await runAgentRecords((role) => {
				if (role === "replacement") {
					return scripted((c) => {
						replacement.push(c);
						if (replacement.length === 1) {
							const meta = parseJson(c.evidence.at(-1));
							if (typeof meta?.discovery === "string" && !("opened" in meta)) {
								discovery = meta.discovery;
								return call("records.open", { discovery });
							}
						}
						return wait;
					});
				}
				return scripted((c) => {
					planner.push(c);
					if (trial === "default") return wait;
					if (planner.length === 1) return call("records.discover", {});
					if (trial === "metadata" || paused) return wait;
					if (planner.length === 2) {
						const meta = parseJson(c.evidence.at(-1));
						if (typeof meta?.discovery === "string") {
							discovery = meta.discovery;
							return call("records.open", {
								discovery: trial === "wrong" ? unrelated : discovery,
							});
						}
						return wait;
					}
					if (trial === "repeat" && planner.length === 3 && discovery)
						return call("records.open", { discovery });
					return wait;
				});
			}, trial);

			const discovered = trial !== "default";
			const opened = ["success", "resume", "repeat", "combined"].includes(
				trial,
			);
			const hasDiscoveryReceipt = discovered && trial !== "missing";
			const expectedPlanner =
				trial === "default"
					? 1
					: trial === "metadata" || paused
						? 2
						: trial === "repeat"
							? 4
							: 3;
			const expectedReplacement = paused ? (trial === "resume" ? 2 : 1) : 0;
			const totalCalls = expectedPlanner + expectedReplacement;

			expect(r.status).toBe("waiting");
			expect(r.reads).toBe(0);
			expect(planner).toHaveLength(expectedPlanner);
			expect(replacement).toHaveLength(expectedReplacement);
			expect(planner[0]?.capabilities.includes("records.discover")).toBe(
				discovered,
			);
			expect(planner[0]?.capabilities.includes("records.open")).toBe(
				discovered,
			);
			expect(planner[0]?.capabilities.includes("records.ask")).toBe(
				trial === "combined",
			);
			expect(planner[0]?.evidence).toEqual([]);

			const rows = r.ledger;
			const receipts = r.receipts;
			for (const row of rows) {
				expect({ ...row }).toMatchObject({
					operation_id: expect.any(String),
					capability: expect.any(String),
					spent: expect.any(Number),
					held: 0,
					state: "settled",
					invalid: false,
					evidence: expect.any(String),
				});
			}
			for (const receipt of receipts) {
				expect({ ...receipt }).toMatchObject({
					operation_id: expect.any(String),
					evidence: expect.any(String),
				});
			}

			const computeRows = rows.filter((row) => row.capability === "compute");
			const discoverRows = rows.filter(
				(row) => row.capability === "records.discover",
			);
			const openRows = rows.filter((row) => row.capability === "records.open");
			const paidOpens = openRows.filter((row) => row.spent === 1);
			const unpaidOpens = openRows.filter((row) => row.spent === 0);

			expect(computeRows).toHaveLength(totalCalls);
			expect(computeRows.every((row) => row.spent === 1)).toBe(true);
			expect(discoverRows).toHaveLength(Number(discovered));
			expect(discoverRows.every((row) => row.spent === 0)).toBe(true);
			expect(openRows).toHaveLength(trial === "repeat" ? 2 : Number(opened));
			expect(paidOpens).toHaveLength(Number(opened));
			expect(unpaidOpens).toHaveLength(Number(trial === "repeat"));
			expect(rows).toHaveLength(
				computeRows.length + discoverRows.length + openRows.length,
			);
			expect(rows.reduce((sum, row) => sum + (row.spent ?? 0), 0)).toBe(
				totalCalls + Number(opened),
			);
			expect(receipts).toHaveLength(
				Number(hasDiscoveryReceipt) + Number(opened),
			);

			const [discRow] = discoverRows;
			const [openRow] = paidOpens;
			const discReceipt = receipts.find(
				(item) => item.operation_id === discRow?.operation_id,
			);
			const openReceipt = receipts.find(
				(item) => item.operation_id === openRow?.operation_id,
			);

			if (discRow) {
				expect(planner[1]?.evidence).toHaveLength(1);
				expect(parseJson(planner[1]?.evidence[0])).toEqual({
					discovery: discRow.operation_id,
					subject: "entrance",
				});
				if (hasDiscoveryReceipt) {
					expect(discReceipt).toBeDefined();
					expect(parseJson(discReceipt?.evidence)).toEqual({
						discovery: discRow.operation_id,
						recordGrant: expect.any(String),
					});
					expect(parseJson(discRow.evidence)).toEqual({
						evidence: discReceipt?.evidence,
					});
				} else {
					expect(discReceipt).toBeUndefined();
					const removed = r.before?.receipts[0];
					expect(removed?.operation_id).toBe(discRow.operation_id);
					expect(parseJson(removed?.evidence)).toEqual({
						discovery: discRow.operation_id,
						recordGrant: expect.any(String),
					});
					expect(parseJson(discRow.evidence)).toEqual({
						evidence: removed?.evidence,
					});
				}
			}

			if (openRow && discRow) {
				expect(openReceipt).toBeDefined();
				expect(parseJson(openReceipt?.evidence)).toEqual({
					discovery: discRow.operation_id,
					opened: openRow.operation_id,
					recordGrant: parseJson(discReceipt?.evidence)?.recordGrant,
				});
				expect(parseJson(openRow.evidence)).toEqual({
					evidence: openReceipt?.evidence,
				});
				if (trial === "resume") {
					expect(replacement[0]?.evidence).toHaveLength(1);
					expect(parseJson(replacement[0]?.evidence[0])).toEqual({
						discovery: discRow.operation_id,
						subject: "entrance",
					});
				}
				const openedContext = trial === "resume" ? replacement[1] : planner[2];
				expect(openedContext?.evidence).toHaveLength(2);
				expect(openedContext?.evidence[0]).toBe(redacted);
				expect(openedContext?.evidence[0]).not.toContain(discRow.operation_id);
				expect(parseJson(openedContext?.evidence[1])).toEqual({
					opened: openRow.operation_id,
					discovery: discRow.operation_id,
					subject: "entrance",
					assertion,
				});
			}

			if (trial === "repeat" && discRow && openRow) {
				const [duplicateOpen] = unpaidOpens;
				expect(duplicateOpen).toBeDefined();
				expect(
					receipts.some(
						(item) => item.operation_id === duplicateOpen?.operation_id,
					),
				).toBe(false);
				expect(parseJson(duplicateOpen?.evidence)).toEqual({
					evidence: unavailable,
				});
				expect(planner[3]?.evidence).toHaveLength(3);
				expect(planner[3]?.evidence[0]).toBe(redacted);
				expect(parseJson(planner[3]?.evidence[1])).toEqual({
					opened: openRow.operation_id,
					discovery: discRow.operation_id,
					subject: "entrance",
					assertion,
				});
				expect(planner[3]?.evidence[2]).toBe(unavailable);
			}

			if (trial === "wrong" && discRow) {
				expect(planner[2]?.recent).toContain("Denied: records.open");
				expect(planner[2]?.evidence).toHaveLength(1);
				expect(parseJson(planner[2]?.evidence[0])).toEqual({
					discovery: discRow.operation_id,
					subject: "entrance",
				});
			}

			if (["withdraw", "supersede", "missing"].includes(trial)) {
				expect(replacement[0]?.evidence).toEqual([unavailable]);
				expect(JSON.stringify(replacement)).not.toContain("entrance");
			}

			if (paused) {
				expect(r.before).toBeDefined();
				expect(r.before?.receipts).toHaveLength(1);
				for (const prior of r.before?.ledger ?? [])
					expect(rows).toContainEqual(prior);
			} else {
				expect(r.before).toBeUndefined();
			}

			const seen = JSON.stringify({ planner, replacement });
			expect(seen).not.toContain(secret);
			expect(seen).not.toContain(superseded);
			if (!opened) expect(seen).not.toContain(assertion);

			const durable = JSON.stringify({
				ledger: rows,
				receipts,
				beforeLedger: r.before?.ledger,
				beforeReceipts: r.before?.receipts,
			});
			for (const forbidden of [secret, assertion, superseded, "entrance"])
				expect(durable).not.toContain(forbidden);
		},
		20000,
	);
}
