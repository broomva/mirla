import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { call, scripted } from "../../../apps/worker/handoff";
import {
	connect,
	type ModelReceipt,
	reconcileDialogue,
	withDialogue,
} from "./dialogue";

const local = test.skipIf(!process.env.MIRLA_TEST_SOCKET);
const options = { free: true, itinerary: true, portable: true };
const question = "Check the itinerary";
const pending = { status: "pending" } as const;
const before = {
	effects: 3,
	held: 1,
	spent: 2,
	pending: 1,
	deliveries: 0,
	reads: 1,
	models: 2,
};

type Session = Parameters<Parameters<typeof withDialogue>[0]>[0];

async function interruptPortable(s: Session) {
	const source = s.source;
	if (!source) throw Error("Missing source");
	let calls = 0;
	const open = source.export;
	let exports = 0;
	source.export = async (id) => {
		exports++;
		return open(id);
	};
	let feedback = "";
	let marker = "";
	let digest = "";
	const receipts = new Map<string, ModelReceipt>();
	const model = scripted(() => {
		throw Error("unexpected inference");
	});
	model.stream = async function* (ctx, d) {
		await d.guard();
		yield "";
		calls++;
		if (!ctx.evidence.length)
			return {
				actual: 1,
				decision: call("workspace.read", {
					revisionId: ctx.assignment.inputs.itinerary,
				}),
			};
		const [readEvidence] = ctx.evidence;
		marker = readEvidence;
		feedback = ctx.recent.at(-2) ?? "";
		const parsed = JSON.parse(feedback);
		expect(parsed.untrusted.text).toBe("Venue Hall B, 09:00 UTC.");
		expect(JSON.parse(readEvidence)).toEqual({
			name: "workspace.read",
			id: parsed.id,
			status: "private",
		});
		digest = createHash("sha256").update(feedback, "utf8").digest("hex");
		receipts.set(d.id, {
			operation: d.id,
			profile: model.profile,
			readEvidence,
			feedbackDigest: digest,
			history: JSON.parse(ctx.recent.at(-1) ?? "").dialogue,
			actual: 1,
			decision: { kind: "answer", text: parsed.untrusted.text },
		});
		throw Error("Synthetic disconnect");
	};
	const send = connect(s, model);
	await expect(send(1, question)).rejects.toThrow("Unsettled dialogue turn");
	await expect(send(1, question)).rejects.toThrow(
		"Conflicting or unfinished request",
	);
	const [proof] = receipts.values();
	if (!proof || !marker || !digest) throw Error("Missing synthetic receipt");
	expect(digest).toMatch(/^[0-9a-f]{64}$/);
	const [read] =
		await s.db`select operation_id from commitment_effect where capability='workspace.read'`;
	const ledger = async () =>
		(
			await s.db`select count(*)::int as effects,sum(held)::int as held,sum(spent)::int as spent,
 count(*) filter(where state='pending')::int as pending,
 (select count(*)::int from delivery_receipt) as deliveries,
 (select count(*)::int from commitment_effect where capability='workspace.read') as reads,
 (select count(*)::int from commitment_effect where capability='compute') as models from billing_usage`
		)[0];
	expect(await ledger()).toEqual(before);
	return {
		source,
		send,
		proof,
		marker,
		digest,
		feedback,
		readId: read.operation_id as string,
		receipts,
		calls: () => calls,
		exports: () => exports,
		ledger,
		resume: (lookup: Parameters<typeof reconcileDialogue>[2]) =>
			reconcileDialogue(s, 1, lookup),
	};
}

local(
	"portable read disconnect rejects missing or tampered receipts",
	async () => {
		await withDialogue(async (s) => {
			const {
				send,
				proof,
				marker,
				digest,
				feedback,
				readId,
				calls,
				exports,
				ledger,
				resume,
			} = await interruptPortable(s);
			const changedDigest = (digest[0] === "0" ? "1" : "0") + digest.slice(1);
			const badReceipts: Array<ModelReceipt | null> = [
				null,
				{ ...proof, feedbackDigest: undefined },
				{ ...proof, feedbackDigest: "" },
				{ ...proof, feedbackDigest: changedDigest },
				{ ...proof, readEvidence: undefined },
				{ ...proof, readEvidence: "{}" },
				{
					...proof,
					readEvidence: marker.replace(readId, crypto.randomUUID()),
				},
				{ ...proof, readEvidence: feedback },
				{ ...proof, operation: readId },
				{ ...proof, history: [] },
				{
					...proof,
					history: [{ role: "user" as const, text: "Different request" }],
				},
				{ ...proof, profile: "other" },
				{ ...proof, actual: 2 },
				{ ...proof, decision: { kind: "answer" as const, text: "" } },
			];
			if (/[a-f]/.test(digest))
				badReceipts.push({ ...proof, feedbackDigest: digest.toUpperCase() });
			for (const bad of badReceipts) {
				const lookups: string[] = [];
				expect(
					await resume(async (id) => {
						lookups.push(id);
						return bad;
					}),
				).toEqual(pending);
				expect(lookups).toEqual([proof.operation]);
				expect(await ledger()).toEqual(before);
			}
			await expect(send(1, question)).rejects.toThrow(
				"Conflicting or unfinished request",
			);
			expect(calls()).toBe(2);
			expect(exports()).toBe(2);
			expect(await ledger()).toEqual(before);
			const recovered = await resume(async (id) =>
				id === proof.operation ? proof : null,
			);
			expect(recovered.status).toBe("reconciled");
			expect(calls()).toBe(2);
			expect(exports()).toBe(2);
			expect(await ledger()).toEqual({
				...before,
				effects: 4,
				held: 0,
				pending: 0,
				spent: 3,
				deliveries: 1,
			});
		}, options);
	},
	20000,
);

for (const change of ["correct", "revoke", "withdraw"] as const) {
	local(
		`portable read disconnect stops after ${change} during lookup`,
		async () => {
			await withDialogue(async (s) => {
				const {
					source,
					send,
					proof,
					receipts,
					calls,
					exports,
					ledger,
					resume,
				} = await interruptPortable(s);
				const attempts: string[] = [];
				expect(
					await resume(async (id) => {
						attempts.push(id);
						if (change === "revoke")
							await s.db`update identity_link set revoked_at=clock_timestamp() where link_id=${s.link}`;
						else await source[change]();
						return receipts.get(id) ?? null;
					}),
				).toEqual(pending);
				expect(attempts).toEqual([proof.operation]);
				expect(
					await resume(async (id) => {
						attempts.push(id);
						return proof;
					}),
				).toEqual(pending);
				expect(attempts).toEqual([proof.operation]);
				await expect(send(1, question)).rejects.toThrow(
					{
						correct: "Conflicting or unfinished request",
						revoke: "Dialogue no longer available",
						withdraw: "Itinerary withdrawn",
					}[change],
				);
				expect(calls()).toBe(2);
				expect(exports()).toBe(2);
				expect(await ledger()).toEqual(before);
			}, options);
		},
		20000,
	);
}
