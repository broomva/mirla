// Local synthetic mandate. One private receipt note per allowed event ID.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { SQL } from "bun";
import { createWorker, type Host } from "../../../apps/worker";
import {
	call,
	scripted,
	syntheticTeam,
	wait,
} from "../../../apps/worker/handoff";
import { joined } from "../../../apps/worker/tools";
import {
	alertRecovery,
	alertScope,
	alertSubscription,
} from "../../../integrations/providers/alert-events";
import { alertProfile } from "../../../integrations/providers/alerts";
import { createBroker } from "../../../packages/capabilities/broker";
import {
	type Credentials,
	connect,
} from "../../../packages/capabilities/broker/connection";
import { Events, envelope } from "../../../packages/commitments/events";
import { Goals } from "../../../packages/commitments/goals";
import { pin } from "../../../packages/commitments/goals/authority";
import type { Execution } from "../../../packages/identity";
import type { EveTool } from "../../../packages/runtime";
import { admitLocalSource, authority } from "./local-source";

export type AlertTrial = Credentials & {
	origin: string;
	tenant: string;
	subject: string;
	audience: string;
	grant: string;
	alert: string;
	receive: Parameters<typeof alertSubscription>[4];
	send: Parameters<typeof alertProfile>[3];
	lookup?: Parameters<typeof alertRecovery>[4];
};

type Context = { root: Execution; source: Execution; internalKey: Uint8Array };
export async function withAlertWatch(
	run: (db: SQL, context: Context) => Promise<void>,
) {
	await syntheticTeam(
		scripted(() => wait),
		async ({ db, root }) => {
			await db.file(
				`${import.meta.dir}/../../../integrations/providers/alert-events.sql`,
			);
			const { scope: source } = await admitLocalSource(db, root, "alerts");
			const mandate = {
				outcome: "Keep a private journal of confirmed alerts",
				success: "One note per allowed event ID, even for repeated content",
				stop: "Yield after processing the watch",
				inputs: {},
				audience: "owner",
				capabilities: ["compute", "initiative", "watch_resource", "publish"],
			};
			await db`update commitment_task set assignment=${mandate},share=12`;
			await db`update commitment_goal set mandate=${mandate},ceiling=12`;
			await db`update commitment_revision set mandate=${mandate}`;
			await db`create table alert_broker(id uuid primary key, operation text, outcome text not null)`;
			await run(db, { root, source, internalKey: randomBytes(32) });
		},
	);
}

// Open a fresh broker and worker over the same dedicated disposable database.
export async function openAlertWatch(
	db: SQL,
	context: Context,
	trial: AlertTrial,
) {
	const { root, source, internalKey } = structuredClone(context);
	const {
		grant,
		alert,
		origin,
		subject,
		audience,
		tenant,
		token,
		webhookKey,
		receive,
		send,
		lookup,
	} = trial;
	const binding = {
		origin,
		subject,
		audience,
		tenant,
		provider: "control-vivo",
		personId: root.personId,
		sourceId: "alerts",
	};
	const identity = authority(db);
	const broker = createBroker(identity, async (r) => {
		await db`insert into alert_broker values(${r.id},${r.operation},${r.outcome})`;
	});
	const connection = await connect(
		broker,
		source,
		binding,
		async () => ({ ...binding, token, webhookKey }),
		Date.now() + 60000,
		new AbortController().signal,
	);
	if (!connection) return null;
	const scope = alertScope(connection, alert);
	const resource = createHash("sha256")
		.update(JSON.stringify([scope, grant]))
		.digest("hex");
	const key = () => internalKey;
	async function watching() {
		if (
			connection?.signal.aborted ||
			!(await identity.recheck(source))?.initiative
		)
			return false;
		const [row] =
			await db`select from personal_commitment where resource=${resource} and kind='watch'
 and booking='journal' and revision=1 and state='active' and expires_at>clock_timestamp()
 and person_id=${source.personId} and workspace_id=${source.workspaceId} and goal_id=${source.goalId}
 and source='alerts' and grant_revision=${source.grantRevision}`;
		return !!row;
	}
	// A provider duplicate proves nothing about the separate intake commit.
	async function missingIntake() {
		// The first receipt can settle independently of the typed store.
		const [prior] =
			await db`select from provider_alert_event where origin=${origin}
 and grant_id=${grant} and scope=${scope} and outcome='allowed' limit 1`;
		if (!prior) return false;
		const [gap] =
			await db`select from provider_alert_event p where p.origin=${origin}
 and p.grant_id=${grant} and p.scope=${scope} and p.outcome='allowed'
 and not exists(select from personal_change c where c.resource=${resource}
 and c.person_id=${source.personId} and c.workspace_id=${source.workspaceId}
 and c.goal_id=${source.goalId} and c.source='alerts' and c.grant_revision=${source.grantRevision}
 and c.event_id::jsonb->>0=p.event_id::text and c.event_id::jsonb->>1=p.position::text)
 limit 1`;
		return !!gap;
	}
	const intake = alertSubscription(connection, db, grant, alert, receive);
	const recover = lookup && alertRecovery(connection, db, grant, alert, lookup);
	const current = alertProfile(connection, alert, "http", send);
	const worker = (onSave: () => void) => {
		const host: Host = {
			db,
			key,
			clock: () => new Date(),
			leaseMs: 30000,
			start(turn) {
				let attempted = false;
				const publish: EveTool = {
					maximum: 1,
					async run(_, d) {
						await d.guard(source);
						const pending = { actual: 1, evidence: "pending" };
						if (turn.claim.events.length !== 1) return pending;
						const [batch] = turn.claim.events;
						const proof = await new Events(db, key).evidence(source, batch);
						if (proof.resource !== resource || proof.changes.length !== 1)
							return pending;
						const [change] = proof.changes;
						const [id, cursor, revision, receipt] = JSON.parse(change.id);
						// A separate scoped read checks current visibility, never historical outcome.
						const live = await current(source);
						if (live.status !== "completed" || live.value.revision !== revision)
							return pending;
						await d.guard(source);
						const result = await db.begin(async (tx) => {
							const client = joined(tx);
							const reopened = await new Events(client, key).evidence(
								source,
								batch,
							);
							assert.deepEqual(reopened, proof);
							const [confirmed] = await tx`select from provider_alert_event p
 join alert_broker b on b.id=p.receipt and b.operation='connector.read' and b.outcome='completed'
 join alert_broker l on l.id=${live.receipt} and l.operation='connector.read' and l.outcome='completed'
 where scope=${scope} and origin=${origin}
 and grant_id=${grant} and event_id=${id} and position=${cursor}
 and p.outcome='allowed' and receipt=${receipt} and revision=${revision} for share`;
							if (!confirmed || connection.signal.aborted) return pending;
							const note = JSON.stringify({
								id,
								cursor,
								revision,
								receipt,
								state: live.value.state,
								currentReceipt: live.receipt,
							});
							const saved = await new Goals(client).publish(
								root,
								turn.claim.lease,
								`alert/${id}`,
								null,
								note,
							);
							assert(!saved.conflict);
							assert((await pin(tx, source)).initiative);
							connection.signal.throwIfAborted();
							return { actual: 1, artifact: saved.version, evidence: d.id };
						});
						if ("artifact" in result) onSave();
						return result;
					},
				};
				const model = scripted(() => {
					if (attempted) return wait;
					attempted = true;
					return call("publish", {});
				});
				return {
					identity,
					model,
					profile: model.profile,
					policy: async (p) => (p.kind === "answer" ? "deny" : "allow"),
					tools: new Map([["publish", () => publish]]),
					lookup: async () => null,
					delivery: {
						maximum: 1,
						async run() {
							throw Error("No outbound route");
						},
					},
				};
			},
		};
		return createWorker(host, root, source);
	};
	return {
		close: connection.disconnect,
		book: () =>
			new Events(db, key).book(source, {
				kind: "watch",
				key: "journal",
				reason: "Record one verified alert",
				revision: 1,
				resource,
				cursor: 0,
				at: null,
				expiresAt: new Date(Date.now() + 120000),
			}),
		async accept(signed: unknown, mode: "receive" | "recover" = "receive") {
			// Serialize intake across processes without merging the two durable commits.
			return db.begin(async (tx) => {
				const [lock] =
					await tx`select pg_try_advisory_xact_lock(hashtextextended(${resource},1)) as acquired`;
				if (!lock.acquired) return "pending";
				const read = mode === "receive" ? intake : recover;
				if (!read || !(await watching()) || (await missingIntake()))
					return "pending";
				const result = await read(signed);

				if (result.status !== "allowed") return result.status;
				const { eventId, cursor, receipt, value } = result;
				// Local receipt order excludes stale positions. No provider event time exists.
				const [row] =
					await db`select count(*)::int as version from provider_alert_event
 where scope=${scope} and origin=${origin} and grant_id=${grant} and outcome='allowed' and position<=${cursor}`;
				const change = {
					resource,
					id: JSON.stringify([eventId, cursor, value.revision, receipt]),
					version: row.version,
					occurredAt: new Date(),
					parent: null,
				};
				const mac = createHmac("sha256", internalKey)
					.update(envelope(source, change))
					.digest();
				const { wakes } = await worker(() => {}).receive(change, mac);
				return wakes.length === 1 ? "queued" : "pending";
			});
		},
		async dispatch() {
			if (!(await watching()) || (await missingIntake())) return "pending";
			let saved = false;
			const { status } = await worker(() => {
				saved = true;
			}).dispatch(connection.signal);
			if (status === "idle")
				return (await missingIntake()) ? "pending" : status;
			return status === "waiting" && saved ? status : "pending";
		},
	};
}
