import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import { connect, withDialogue } from "./dialogue";

const local = test.skipIf(!process.env.MIRLA_TEST_SOCKET);
const options = { free: true, itinerary: true, portable: true };
type Entry = { role: "user" | "assistant"; text: string };
type Row = {
	operation_id: string;
	capability: string;
	evidence: string | null;
	spent: number;
	ok: boolean;
};

local(
	"Portable itinerary correction, silent yield, replay, withdrawal and ledger",
	async () => {
		await withDialogue(async (s) => {
			const source = s.source;
			if (!source) throw Error("Missing fixture");
			let calls = 0;
			const revisions: string[] = [];
			const readIds: string[] = [];
			const seen: Entry[][] = [];
			const send = (turn: number, message: string) =>
				connect(
					s,
					scripted((ctx) => {
						calls++;
						expect(ctx.capabilities).toEqual(["workspace.read"]);
						seen.push(JSON.parse(ctx.recent.at(-1) ?? "{}").dialogue);
						if (ctx.assignment.outcome === "Quiet") return wait;
						const revisionId = ctx.assignment.inputs.itinerary;
						if (!ctx.evidence.length) {
							revisions.push(revisionId);
							return call("workspace.read", { revisionId });
						}
						expect(ctx.evidence).toHaveLength(1);
						const marker = JSON.parse(ctx.evidence[0]);
						const fb = JSON.parse(ctx.recent.at(-2) ?? "{}");
						expect(marker).toEqual({
							name: "workspace.read",
							id: fb.id,
							status: "private",
						});
						expect(ctx.evidence[0]).not.toContain("Venue Hall");
						expect(fb.name).toBe("workspace.read");
						expect(fb.untrusted.revisionId).toBe(revisionId);
						readIds.push(marker.id);
						return { kind: "answer", text: fb.untrusted.text };
					}),
				)(turn, message);
			const base = {
				session: s.session,
				grade: "pending",
				turnGrade: "pending",
				held: 0,
				pending: 0,
			};
			const h1: Entry[] = [{ role: "user", text: "Check the itinerary" }];
			const first = await send(1, "Check the itinerary");
			expect(first).toMatchObject({
				...base,
				turn: 1,
				text: "Venue Hall B, 09:00 UTC.",
				readId: readIds[0],
				history: h1,
				spent: 3,
			});
			expect(first.readId && first.operation).toBeTruthy();
			const h2: Entry[] = [
				...h1,
				{ role: "assistant", text: first.text ?? "" },
				{ role: "user", text: "Quiet" },
			];
			const quiet = await send(2, "Quiet");
			expect(quiet).toMatchObject({
				...base,
				turn: 2,
				text: null,
				readId: null,
				operation: null,
				history: h2,
				spent: 4,
			});
			await source.correct();
			const h3: Entry[] = [...h2, { role: "user", text: "Check again" }];
			const second = await send(3, "Check again");
			expect(second).toMatchObject({
				...base,
				turn: 3,
				text: "Venue Hall D, 11:30 UTC.",
				readId: readIds[1],
				history: h3,
				spent: 7,
			});
			expect(second.readId && second.readId !== first.readId).toBe(true);
			expect(second.operation && second.operation !== first.operation).toBe(
				true,
			);
			expect(revisions[1] && revisions[1] !== revisions[0]).toBe(true);
			expect(seen).toEqual([h1, h1, h2, h3, h3]);
			expect(calls).toBe(5);
			for (const [turn, message, receipt] of [
				[1, "Check the itinerary", first],
				[2, "Quiet", quiet],
				[3, "Check again", second],
			] as const)
				expect(await send(turn, message)).toEqual({
					...receipt,
					spent: 7,
					events: [
						"request.replayed",
						"ledger.checked",
						receipt.text === null ? "silence.checked" : "delivery.opened",
					],
				});
			expect(calls).toBe(5);
			await source.withdraw();
			for (const [turn, message] of [
				[2, "Quiet"],
				[3, "Check again"],
				[4, "Check again"],
			] as const)
				await expect(send(turn, message)).rejects.toThrow();
			expect(calls).toBe(5);
			const effects: Row[] =
				await s.db`select f.operation_id,f.capability,f.evidence,b.spent::int as spent,
 (b.state='settled' and not b.invalid and b.held=0) as ok
 from dialogue d join identity_execution x on x.execution_id=d.execution join commitment_goal g using(person_id,workspace_id,goal_id)
 join commitment_task t on t.goal=g.id and t.parent is null join commitment_effect f on f.task=t.id
 join billing_usage b on b.operation_id=f.operation_id and b.person_id=x.person_id and b.workspace_id=x.workspace_id and b.goal_id=x.goal_id and b.grant_revision=x.grant_revision
 where d.session=${s.session} and x.person_id=${s.owner.personId} and x.workspace_id=${s.owner.workspaceId} and b.resource='tokens' order by d.turn,f.capability,f.operation_id`;
			expect(effects).toHaveLength(9);
			expect(effects.every((r) => r.ok)).toBe(true);
			const byCap = (cap: string) =>
				effects.filter((r) => r.capability === cap);
			expect(byCap("compute").map((r) => r.spent)).toEqual([1, 1, 1, 1, 1]);
			const reads = byCap("workspace.read");
			expect(reads.map((r) => [r.operation_id, r.spent])).toEqual([
				[first.readId ?? "", 1],
				[second.readId ?? "", 1],
			]);
			for (const r of reads)
				expect(JSON.parse(r.evidence ?? "")).toEqual({
					evidence: JSON.stringify({
						name: "workspace.read",
						id: r.operation_id,
						status: "private",
					}),
				});
			expect(byCap("notify").map((r) => [r.operation_id, r.spent])).toEqual([
				[first.operation ?? "", 0],
				[second.operation ?? "", 0],
			]);
			const [charges] =
				await s.db`select count(*)::int as rows,coalesce(sum(b.spent),0)::int as spent,coalesce(sum(b.held),0)::int as held
 from dialogue d join identity_execution x on x.execution_id=d.execution join billing_usage b on b.person_id=x.person_id and b.workspace_id=x.workspace_id and b.goal_id=x.goal_id
 where d.session=${s.session} and x.person_id=${s.owner.personId} and x.workspace_id=${s.owner.workspaceId}`;
			expect(charges).toEqual({ rows: 9, spent: 7, held: 0 });
			const deliveries =
				await s.db`select r.operation_id,r.outcome from dialogue d join identity_execution x on x.execution_id=d.execution
 join commitment_goal g using(person_id,workspace_id,goal_id) join delivery_receipt r on r.goal=g.id
 where d.session=${s.session} and x.person_id=${s.owner.personId} and x.workspace_id=${s.owner.workspaceId} order by d.turn`;
			expect(deliveries).toEqual([
				{ operation_id: first.operation, outcome: "accepted" },
				{ operation_id: second.operation, outcome: "accepted" },
			]);
			const checkpoints: Array<{ checkpoint: string }> =
				await s.db`select t.checkpoint::text as checkpoint
 from dialogue d join identity_execution x on x.execution_id=d.execution join commitment_goal g using(person_id,workspace_id,goal_id)
 join commitment_task t on t.goal=g.id and t.parent is null where d.session=${s.session} and x.person_id=${s.owner.personId} and x.workspace_id=${s.owner.workspaceId} order by d.turn`;
			expect(checkpoints).toHaveLength(3);
			// These successful turns have no runtime diagnostics. Only the
			// transient model context should contain feedback in recent.
			function verifyCheckpoint(raw: string) {
				const state = JSON.parse(JSON.parse(raw).progress);
				assert.deepEqual(state.recent, [], "Unexpected persisted history");
				assert(!raw.includes("itinerary.txt") && !raw.includes("untrusted"));
			}
			for (const { checkpoint } of checkpoints) verifyCheckpoint(checkpoint);
			const altered = JSON.parse(checkpoints[0].checkpoint);
			const state = JSON.parse(altered.progress);
			state.recent.push(
				JSON.stringify({ untrusted: { text: "private excerpt" } }),
			);
			altered.progress = JSON.stringify(state);
			expect(() => verifyCheckpoint(JSON.stringify(altered))).toThrow(
				"Unexpected persisted history",
			);
			expect(JSON.parse(checkpoints[1].checkpoint).evidence).toEqual([]);
		}, options);
	},
	20000,
);

for (const kind of ["unknown", "stale"] as const)
	local(
		`Portable workspace read rejects forged ${kind} revision`,
		async () => {
			await withDialogue(async (s) => {
				let prior = "";
				if (kind === "stale") {
					const first = await connect(
						s,
						scripted((ctx) => {
							prior = ctx.assignment.inputs.itinerary;
							return ctx.evidence.length
								? {
										kind: "answer",
										text: JSON.parse(ctx.recent.at(-2) ?? "{}").untrusted.text,
									}
								: call("workspace.read", { revisionId: prior });
						}),
					)(1, "Check the itinerary");
					expect(first.readId).toBeTruthy();
					if (!s.source) throw Error("Missing fixture");
					await s.source.correct();
				}
				const forged = kind === "stale" ? prior : crypto.randomUUID();
				const turn = kind === "stale" ? 2 : 1;
				const source = s.source;
				if (!source) throw Error("Missing fixture");
				const open = source.export;
				let attempts = 0;
				source.export = async (id) => {
					attempts++;
					return open(id);
				};
				const current = await s.db.begin((tx) => source.pin(tx));
				expect(current).not.toBe(forged);
				const proposals: { capabilities: string[]; pin: string }[] = [];
				await expect(
					connect(
						s,
						scripted((ctx) => {
							const proposal = call("workspace.read", { revisionId: forged });
							proposals.push({
								capabilities: [...ctx.capabilities],
								pin: ctx.assignment.inputs.itinerary,
							});
							return proposal;
						}),
					)(turn, "Look up the itinerary"),
				).rejects.toThrow();
				expect(attempts).toBe(0);
				expect(proposals).toEqual([
					{ capabilities: ["workspace.read"], pin: current },
				]);
				const [summary] =
					await s.db`select count(*) filter(where d.turn=${turn} and f.capability='workspace.read')::int as turn_reads,
 count(*) filter(where d.turn=${turn} and f.capability='compute')::int as turn_compute,
 count(*) filter(where d.turn=${turn} and f.capability='compute' and exists (
 select from billing_usage b where b.operation_id=f.operation_id and b.goal_id=x.goal_id
 and b.person_id=x.person_id and b.workspace_id=x.workspace_id and b.grant_revision=x.grant_revision
 and b.resource='tokens' and b.state='settled' and not b.invalid and b.spent=1 and b.held=0))::int as settled,
 count(*) filter(where f.capability='workspace.read')::int as total_reads,
 (select count(*)::int from dialogue d2 join identity_execution x2 on x2.execution_id=d2.execution join commitment_goal g2 using(person_id,workspace_id,goal_id)
  join delivery_receipt r on r.goal=g2.id where d2.session=${s.session} and x2.person_id=${s.owner.personId} and x2.workspace_id=${s.owner.workspaceId}) as deliveries,
 (select status from dialogue where session=${s.session} and turn=${turn}) as turn_status
 from dialogue d join identity_execution x on x.execution_id=d.execution join commitment_goal g using(person_id,workspace_id,goal_id)
 join commitment_task t on t.goal=g.id and t.parent is null left join commitment_effect f on f.task=t.id
 where d.session=${s.session} and x.person_id=${s.owner.personId} and x.workspace_id=${s.owner.workspaceId}`;
				expect(summary).toEqual({
					turn_reads: 0,
					turn_compute: 1,
					settled: 1,
					total_reads: kind === "stale" ? 1 : 0,
					deliveries: kind === "stale" ? 1 : 0,
					turn_status: null,
				});
			}, options);
		},
		20000,
	);
