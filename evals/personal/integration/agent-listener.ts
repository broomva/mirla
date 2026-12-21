import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import type { SQL } from "bun";
import { envelope } from "../../../packages/commitments/events";
import { digest } from "../../../packages/sandbox";
import type { ListenerConfig } from "./agent-listener-child";
import { prepareOutreach } from "./agent-outreach";
import { bounded } from "./constraint-process";
import { withPickup } from "./discovery-fixture";

type Trial =
	"useful" | "quiet" | "noise" | "restart" | "revoked" | "stale" | "off";

async function launch(
	entry: string,
	config: ListenerConfig,
	input?: () => Promise<string>,
) {
	const child = Bun.spawn([process.execPath, "--no-env-file", entry], {
		env: {
			PATH: process.env.PATH,
			MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
			LISTENER_CONFIG: JSON.stringify(config),
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
	});
	return bounded(child, async () => {
		const lines = createInterface({ input: Readable.from(child.stdout) })[
			Symbol.asyncIterator
		]();
		const first = await lines.next();
		assert(!first.done, "Missing listener startup report");
		const ready = JSON.parse(first.value);
		if (input) {
			assert.deepEqual(ready, { startup: "idle", proposals: [] });
			child.stdin.write(`${await input()}\n`);
		}
		child.stdin.end();
		const result = await lines.next();
		assert.equal(await child.exited, config.interrupt ? 81 : 0);
		assert.equal(result.done === true, !input || config.interrupt);
		return {
			pid: child.pid,
			...ready,
			...(result.done ? {} : JSON.parse(result.value)),
		};
	});
}

async function observe(db: SQL) {
	const batches = await db`select id,claimed from personal_batch`;
	const work =
		await db`select batch,revision,operation,state,agent_id from worker_discovery`;
	const usage =
		await db`select operation_id,spent::int,held::int from billing_usage`;
	const receipts =
		await db`select operation_id,state,invalid from billing_receipts`;
	assert.deepEqual(
		[...receipts],
		usage.map((u: { operation_id: string }) => ({
			operation_id: u.operation_id,
			state: "settled",
			invalid: false,
		})),
	);
	const requests =
		await db`select batch,revision,choices from worker_owner_decision`;
	const notices = await db`select * from delivery_discovery_receipt`;
	const [counts] =
		await db`select (select count(*)::int from commitment_goal) goals,(select count(*)::int from commitment_task) tasks,(select count(*)::int from delivery_receipt) assigned`;
	assert.deepEqual({ ...counts }, { goals: 0, tasks: 0, assigned: 0 });
	return {
		batches: [...batches],
		work: [...work],
		usage: [...usage],
		requests: [...requests],
		notices: [...notices],
	};
}

export function runAgentListener(
	trial: Trial = "useful",
	entry = `${import.meta.dir}/agent-listener-child.ts`,
) {
	return withPickup(true, true, 1, async (db, source, reopen) => {
		const { key, direct, link } = await prepareOutreach(db, source, 1);
		const [{ database }] = await db`select current_database() as database`;
		const config = {
			database,
			direct,
			source,
			hex: key.toString("hex"),
			outreach: trial !== "off",
			interrupt: false,
		};
		const interrupt = ["restart", "revoked", "stale"].includes(trial);
		const choices = ["East", "West"];
		const body = JSON.stringify({
			current: trial === "quiet" ? "North" : "Closed",
			choices,
		});
		const id = digest(body);
		let message = "";
		const first = await launch(entry, { ...config, interrupt }, async () => {
			assert.deepEqual(await observe(db), {
				batches: [],
				work: [],
				usage: [],
				requests: [],
				notices: [],
			});
			await db`insert into snapshot values(${id},${body})`;
			await db`insert into catalog values(${id},${JSON.stringify(choices)}::text::jsonb)`;
			const change = {
				id,
				resource: trial === "noise" ? "other" : "holds",
				version: 2,
				occurredAt: new Date(),
				parent: null,
			};
			const signature = createHmac("sha256", key)
				.update(envelope(source, change))
				.digest("hex");
			message = JSON.stringify({ change, signature });
			return message;
		});
		const fresh = await reopen();
		const before = await observe(fresh);
		if (before.batches.length) {
			const evidence =
				await fresh`select e.batch,c.event_id,c.version from personal_evidence e
 join personal_commitment s on s.id=e.subscription
 join personal_change c on c.version=e.version and c.resource=s.resource and c.person_id=s.person_id and c.workspace_id=s.workspace_id and c.goal_id=s.goal_id and c.grant_revision=s.grant_revision and c.source=s.source`;
			assert.deepEqual(
				[...evidence],
				[{ batch: before.batches[0].id, event_id: id, version: 2 }],
			);
		}
		if (interrupt) {
			assert.equal(before.batches.length, 1);
			assert.equal(before.batches[0].claimed, false);
			assert.deepEqual(
				{ ...before, batches: [] },
				{ batches: [], work: [], usage: [], requests: [], notices: [] },
			);
		}
		if (trial === "revoked")
			await fresh`update identity_source set active=false`;
		if (trial === "stale")
			await fresh`update catalog set available='[]'::jsonb`;
		const recovery = interrupt ? await launch(entry, config) : null;
		const saved = await observe(await reopen());
		const replay = await launch(
			entry,
			config,
			trial === "revoked" ? undefined : async () => message,
		);
		assert.deepEqual(await observe(await reopen()), saved);
		const ids = [first.pid, replay.pid, ...(recovery ? [recovery.pid] : [])];
		assert.equal(new Set(ids).size, ids.length);
		const [batch] = saved.batches;
		if (batch) {
			assert.equal(batch.id, interrupt ? before.batches[0].id : first.wakes[0]);
		}
		for (const row of saved.work) {
			assert.equal(row.batch, batch.id);
			assert.equal(row.revision, id);
			assert.equal(row.agent_id, direct.agentId);
			assert.equal(row.operation, `discovery/${batch.id}`);
			assert.deepEqual(saved.usage, [
				{ operation_id: row.operation, spent: 1, held: 0 },
			]);
		}
		for (const notice of saved.notices) {
			assert.equal(saved.work[0].state, "done");
			assert.equal(notice.operation_id, saved.work[0].operation);
			assert.equal(notice.batch, batch.id);
			assert.equal(notice.revision, id);
			assert.equal(notice.version, 2);
			assert.equal(notice.agent_id, direct.agentId);
			assert.equal(notice.link, link.link_id);
			assert.equal(notice.suggestion_person, "owner");
			assert.equal(notice.channel, "local");
			assert.equal(
				notice.notice,
				"A decision is waiting. Review your private request.",
			);
			assert.deepEqual(saved.requests, [
				{ batch: batch.id, revision: id, choices },
			]);
		}
		return { first, before, recovery, saved, replay };
	});
}
