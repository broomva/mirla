import assert from "node:assert/strict";
import { Billing } from "../../packages/billing";
import { Goals } from "../../packages/commitments/goals";

import type { Context, Decision } from "../../packages/runtime";
import type { Computer } from "./computer";
import { withFixture } from "./fixture";
import { type AgentHost, createAgent } from "./index";

export function synthetic(computer?: Computer) {
	return withFixture(async (f) => {
		const { execution, db, projectId, revisionId, sha256 } = f;
		const original = await f.workspace.export(execution, revisionId);
		const contexts: Context[] = [];
		const first = new Date(Date.now() + 120000).toISOString();
		const corrected = new Date(Date.now() + 150000).toISOString();
		const steps: Decision[] = [];
		function call(name: string, input: object) {
			steps.push({ kind: "call", name, input: JSON.stringify(input) });
		}
		call("workspace.projects", {});
		call("workspace.history", { projectId });
		call("workspace.read", { revisionId, workspaceId: "elsewhere" });
		call("workspace.read", { revisionId });
		call("memory.search", { text: "itinerary" });
		call("skills.discover", {});
		call("skills.load", { subject: "Missing procedure" });
		call("skills.load", { subject: f.skillSubject });
		if (computer)
			call("computer.run", {
				code: "cat /input/0 > /stage/0",
				inputs: [{ revisionId, sha256 }],
			});
		const reads = steps.length;
		call("schedule_followup", {
			action: "create",
			reason: "Review itinerary",
			key: "review",
			at: first,
			expiresAt: new Date(Date.now() + 240000).toISOString(),
		});
		let withdrawAfterRead = false;
		const host: AgentHost = {
			db,
			clock: () => new Date(),
			leaseMs: 60000,
			key: () => new Uint8Array(32),
			start: () => ({
				profile: "synthetic",
				identity: f.identity,
				policy: async (proposal, context) => {
					if (
						withdrawAfterRead &&
						proposal.kind === "call" &&
						proposal.name === "workspace.read" &&
						JSON.parse(context.evidence.at(-1) ?? "{}").name ===
							"workspace.read"
					)
						return "deny";
					return "allow";
				},
				lookup: async () => null,
				model: {
					profile: "synthetic",
					levels: new Map([["default", 1]]),
					async *stream(c, d) {
						await d.guard();
						contexts.push(c);
						yield "";
						const decision: Decision = steps.shift() ?? {
							kind: "yield",
							question: "Await review",
						};
						return { decision, actual: 1 };
					},
				},
			}),
		};
		const restart = () => createAgent(host, execution, { ...f, computer });
		const signal = new AbortController().signal;
		const request = async () =>
			assert.equal(
				(await restart().dispatch(signal, "request")).status,
				"waiting",
			);
		await request();
		assert.equal(contexts.length, reads + 2);
		const result = (index: number) =>
			JSON.parse(contexts[index].recent.at(-1) ?? "{}");
		assert(JSON.stringify(result(1).untrusted).includes(projectId));
		assert(JSON.stringify(result(2).untrusted).includes(revisionId));
		assert.equal(
			JSON.parse(contexts[3].evidence.at(-1) ?? "{}").status,
			"unavailable",
		);
		assert.equal(result(4).untrusted.text, original.content.toString());
		assert.equal(result(5).untrusted.status, "found");
		assert.equal(result(5).untrusted.items[0].revision, f.memoryRevision);
		assert.equal(result(6).untrusted[0].id, f.skillId);
		assert.equal(result(7).untrusted, null);
		assert.equal(result(8).untrusted.version, f.skillId);
		assert(result(8).untrusted.advice);
		if (computer) assert.equal(result(reads).untrusted.sha256, sha256);
		assert.equal(contexts[0].capabilities.includes("computer.run"), !!computer);
		assert(!contexts[0].capabilities.includes("watch_resource"));
		const [booking] = await restart().next();
		assert.equal(booking.at?.toISOString(), first);
		call("schedule_followup", {
			action: "edit",
			id: booking.id,
			at: corrected,
		});
		assert(await new Goals(db).wake(execution, f.task, 1, "correct-time"));
		await request();
		const after = await restart().next();
		assert.equal(after.length, 1);
		assert.equal(after[0].id, booking.id);
		assert.equal(after[0].at?.toISOString(), corrected);
		// Revoke the tool after its receipt settles but before the next inference.
		withdrawAfterRead = true;
		call("workspace.read", { revisionId });
		assert(await new Goals(db).wake(execution, f.task, 1, "reopen-file"));
		await request();
		const last = contexts.length - 1;
		assert.equal(
			JSON.parse(contexts[last].evidence.at(-1) ?? "{}").status,
			"private",
		);
		assert.equal(result(last).status, "unavailable");
		assert(!("untrusted" in result(last)));
		const calls = contexts.length;
		assert.equal((await restart().dispatch(signal)).status, "idle");
		assert.equal(contexts.length, calls);
		const [task] =
			await db`select state,fence,checkpoint from commitment_task where id=${f.task}`;
		const effects =
			await db`select capability,evidence from commitment_effect where task=${f.task} and operation_id not like 'seed-skill:%'`;
		assert.equal(task.state, "waiting");
		assert.equal(task.fence, null);
		assert(
			effects.length === calls + reads + 3 &&
				effects.every((row: { evidence: string | null }) => row.evidence),
		);
		// These fragments survive repeated JSON encoding, including the file's trailing newline.
		for (const [index, marker] of [
			[4, "Synthetic itinerary: Venue Hall B"],
			[5, "Saved itinerary lists Venue Hall B"],
			[8, "Read the published workspace revision"],
		] as const) {
			const feedback = JSON.stringify(result(index));
			assert(feedback.includes(marker));
			const checkPrivacy = (records: unknown) =>
				assert(
					!JSON.stringify(records).includes(marker),
					"Private feedback persisted",
				);
			// A deliberately leaked copy must fail without writing it to the database.
			const leaked = { evidence: JSON.stringify({ evidence: feedback }) };
			assert.throws(
				() => checkPrivacy([task, [...effects, leaked]]),
				/Private feedback persisted/,
			);
			checkPrivacy([task, effects]);
		}
		const { receipts } = await new Billing(db).inspect(execution);
		const spent = receipts.reduce((sum, r) => sum + (r.spent ?? 0), 0);
		const held = receipts.reduce((sum, r) => sum + r.held, 0);
		assert.equal(held, 0);
		assert.equal(spent, calls + reads + 1);
		return {
			calls,
			spent,
			held,
			computer: computer ? "verified" : "skipped",
			skill: "loaded",
			withdrawn: true,
			corrected: true,
			idle: true,
		};
	});
}

export function localComputer(): Computer | undefined {
	const socket = process.env.MIRLA_DOCKER_SOCKET,
		image = process.env.MIRLA_TEST_IMAGE;
	if (socket && image) return { socket, image, seconds: 10, bytes: 16384 };
}

if (import.meta.main)
	console.log(JSON.stringify(await synthetic(localComputer())));
