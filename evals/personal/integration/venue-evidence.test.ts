import { expect, test } from "bun:test";
import { scripted } from "../../../apps/worker/handoff";
import { venueTrial } from "./venue";
import { venueGrade } from "./venue-evidence";

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"SC6 reject incomplete or contradictory worker receipts",
	async () => {
		const { report } = await venueTrial(
			"solo",
			"initial",
			scripted(() => ({ kind: "answer", text: "11:30 UTC in room Juniper." })),
		);
		expect(venueGrade(report)).toBe("passed");
		const { storageVerification: storage, ledger, replay } = report;
		const [source] = storage.artifacts;
		const incomplete = structuredClone(report);
		Reflect.deleteProperty(
			incomplete.storageVerification.artifacts[0],
			"conflict",
		);
		expect(venueGrade(incomplete)).toBe("pending");
		const [notice] = ledger.notices;
		const [delivery] = storage.reopenedDeliveries;
		const missingCharge = structuredClone(report);
		const zero = missingCharge.ledger.billingReceipts.find(
			(r) => r.operationId === notice.operationId,
		);
		if (!zero) throw Error("Missing local receipt");
		Reflect.deleteProperty(zero, "spent");
		expect(venueGrade(missingCharge)).toBe("pending");
		const extra = { ...zero, operationId: crypto.randomUUID() };
		expect(
			venueGrade({
				...report,
				ledger: {
					...ledger,
					billingReceipts: [...ledger.billingReceipts, extra],
				},
			}),
		).toBe("pending");
		for (const patch of [
			{ goalAccessible: false },
			{ peerBlockedFromGoal: false },
			{ artifacts: [] },
			{ artifacts: [source, source] },
			...[
				{ current: false },
				{ conflict: true },
				{ version: "other" },
				{ resource: "other" },
				{ artifact: "Room Cedar at 11:30 UTC." },
			].map((change) => ({ artifacts: [{ ...source, ...change }] })),
			{ reopenedDeliveries: [] },
			{ reopenedDeliveries: [delivery, delivery] },
			...[
				{ peerBlocked: false },
				{ reopened: false },
				{ matchesText: false },
				{ outcome: "unknown" },
				{ resultId: "other" },
				{ operationId: "other" },
				{ text: "other" },
			].map((change) => ({ reopenedDeliveries: [{ ...delivery, ...change }] })),
		])
			expect(
				venueGrade({
					...report,
					storageVerification: { ...storage, ...patch },
				}),
			).toBe("pending");
		for (const patch of [
			{ notices: [] },
			{ notices: [notice, notice] },
			...[
				{ outcome: "unknown" },
				{ channel: "other" },
				{ resultId: null },
				{ operationId: "other" },
				{ text: "other" },
			].map((change) => ({ notices: [{ ...notice, ...change }] })),
			{ held: 1 },
			{ pendingReceipts: 1 },
			{ spend: 2 },
			{ billingReceipts: [] },
			{
				billingReceipts: ledger.billingReceipts.filter(
					(row) => row.operationId !== notice.operationId,
				),
			},
			...[
				{ held: 1 },
				{ invalid: true },
				{ state: "started" },
				{ spent: null },
				{ spent: Number.NaN },
				{ spent: Infinity },
				{ operationId: "" },
			].map((change) => ({
				billingReceipts: ledger.billingReceipts.map((row) => ({
					...row,
					...change,
				})),
			})),
		])
			expect(venueGrade({ ...report, ledger: { ...ledger, ...patch } })).toBe(
				"pending",
			);
		for (const field of [
			"extraInferences",
			"extraSpend",
			"extraHeld",
			"extraReceipts",
			"extraEvents",
			"extraNotices",
		]) {
			expect(venueGrade({ ...report, replay: { ...replay, [field]: 1 } })).toBe(
				"pending",
			);
		}
	},
	15000,
);
