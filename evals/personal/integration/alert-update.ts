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
	alertReplay,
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
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import type { EveTool } from "../../../packages/runtime";
import { fundingJournal, fundingPending } from "./alert-funding";
import { intakeState, journal, typedId } from "./alert-intake";
import {
	publicationJournal,
	publicationStatus,
	trackPublication,
} from "./alert-publication";
import { queueResume, resumeProof } from "./alert-resume";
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
	// Synthetic interruption after commit and before the worker receives proof.
	afterPublication?: () => void;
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
			await journal(db);
			await publicationJournal(db);
			await fundingJournal(db);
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
	const { inspect, confirmed } = intakeState(
		db,
		source,
		resource,
		scope,
		origin,
		grant,
	);
	const verify = alertReplay(connection, grant, alert);
	const intake = alertSubscription(connection, db, grant, alert, receive);
	const recover = lookup && alertRecovery(connection, db, grant, alert, lookup);
	const current = alertProfile(connection, alert, "http", send);
	const worker = (onSave: () => void, clientDb = db) => {
		const host: Host = {
			db: clientDb,
			key,
			clock: () => new Date(),
			leaseMs: 30000,
			start(turn) {
				// A reclaimed checkpoint without a new event may only finish the turn.
				let attempted = turn.claim.events.length === 0;
				const publish: EveTool = {
					maximum: 1,
					async run(_, d) {
						// A budget checkpoint can already contain the publish decision.
						attempted = true;
						await d.guard(source);
						const pending = { actual: 1, evidence: "pending" };
						if (turn.claim.events.length !== 1) return pending;
						const [wake] = turn.claim.events;
						const resume =
							wake.startsWith("fund/") || wake.startsWith("resume/");
						const prior = resume
							? await db.begin((tx) => resumeProof(tx, resource, wake))
							: null;
						if (resume && !prior) return pending;
						const batch = prior?.batch ?? wake;
						const proof = await new Events(db, key).evidence(source, batch);
						if (proof.resource !== resource || proof.changes.length !== 1)
							return pending;
						const [change] = proof.changes;
						if (prior && prior.change_id !== change.id) return pending;
						const [id, cursor, revision, receipt] = JSON.parse(change.id);
						// A separate scoped read checks current visibility, never historical outcome.
						const live = await current(source);
						if (live.status !== "completed" || live.value.revision !== revision)
							return pending;
						await d.guard(source);
						const result = await db.begin(async (tx) => {
							const record = await trackPublication(
								db,
								tx,
								d.id,
								resource,
								change.id,
							);
							const client = joined(tx);
							const reopened = await new Events(client, key).evidence(
								source,
								batch,
							);
							assert.deepEqual(reopened, proof);
							if (resume) {
								const old = await resumeProof(tx, resource, wake);
								if (old?.batch !== batch || old.change_id !== change.id)
									return pending;
							}
							if (
								!(await confirmed(
									tx,
									{
										eventId: id,
										cursor,
										revision,
										receipt,
									},
									live.receipt,
								))
							)
								return pending;
							connection.signal.throwIfAborted();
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
							await record(saved.version, note);
							assert((await pin(tx, source)).initiative);
							connection.signal.throwIfAborted();
							return { actual: 1, artifact: saved.version, evidence: d.id };
						});
						if ("artifact" in result) {
							trial.afterPublication?.();
							onSave();
						}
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
		async resume(signed: unknown) {
			if (!(await watching())) return "pending";
			const input = await verify(signed);
			if (!input) return "pending";
			return db
				.begin(async (tx) => {
					const [lock] =
						await tx`select pg_try_advisory_xact_lock(hashtextextended(${resource},1)) as acquired`;
					if (!lock.acquired || (await inspect("dispatch"))) return "pending";
					const [row] =
						await tx`select receipt from alert_settlement where event_id=${input.eventId} and outcome='allowed'`;
					if (!row) return "pending";
					const allowance = { ...input, receipt: row.receipt };
					if (
						!(await confirmed(tx, allowance)) ||
						!(await queueResume(tx, root, resource, typedId(allowance)))
					)
						return "pending";
					if (!(await pin(tx, source)).initiative || connection.signal.aborted)
						throw new ExecutionDenied("Resume withheld");
					return "queued" as const;
				})
				.catch((error) => {
					if (error instanceof ExecutionDenied) return "pending" as const;
					throw error;
				});
		},
		async accept(signed: unknown, mode: "receive" | "recover" = "receive") {
			// Serialize intake across processes without merging the two durable commits.
			return db
				.begin(async (tx) => {
					const [lock] =
						await tx`select pg_try_advisory_xact_lock(hashtextextended(${resource},1)) as acquired`;
					if (!lock.acquired) return "pending";
					const read = mode === "receive" ? intake : recover;
					if (!read || !(await watching())) return "pending";
					let currentReceipt: string | undefined;
					let allowance = await inspect("accept");
					if (allowance === "invalid") return "pending";
					const [busy] = await tx`select from commitment_event ev
 left join alert_turn a on a.fence=ev.observed_by and a.wake=ev.event_id
 where not ev.processed or a.fence is null
 union all select from commitment_task where fence is not null
 union all select from alert_turn where stage='budget' and not requeued
 union all select from commitment_effect where capability='publish' and evidence is null limit 1`;
					if (allowance || busy) {
						const signedChange = await verify(signed);
						if (!signedChange) return "pending";
						if (busy) {
							const [prior] =
								await tx`select from alert_settlement where event_id=${signedChange.eventId} and position=${signedChange.cursor} and revision=${signedChange.revision} and outcome='allowed'`;
							return prior && !allowance ? "duplicate" : "pending";
						}
						if (
							!allowance ||
							signedChange.eventId !== allowance.eventId ||
							signedChange.cursor !== allowance.cursor ||
							signedChange.revision !== allowance.revision
						)
							return "pending";
						const prior = allowance;
						if (!(await db.begin((t) => confirmed(t, prior)))) return "pending";
						const live = await current(source);
						if (
							live.status !== "completed" ||
							live.value.revision !== allowance.revision
						)
							return "pending";
						currentReceipt = live.receipt;
					} else {
						const result = await read(signed);
						if (result.status !== "allowed") return result.status;
						allowance = await inspect("accept");
						if (
							!allowance ||
							allowance === "invalid" ||
							allowance.eventId !== result.eventId ||
							allowance.cursor !== result.cursor ||
							allowance.receipt !== result.receipt ||
							allowance.revision !== result.value.revision
						)
							return "pending";
					}
					if (
						!(await watching()) ||
						!(await confirmed(tx, allowance, currentReceipt))
					)
						return "pending";
					const change = {
						resource,
						id: typedId(allowance),
						version: allowance.version,
						occurredAt: new Date(),
						parent: null,
					};
					const mac = createHmac("sha256", internalKey)
						.update(envelope(source, change))
						.digest();
					const { wakes } = await worker(() => {}, joined(tx)).receive(
						change,
						mac,
					);
					if (
						wakes.length !== 1 ||
						!(await pin(tx, source)).initiative ||
						connection.signal.aborted
					)
						throw new ExecutionDenied("Intake withheld");
					return "queued" as const;
				})
				.catch((error) => {
					if (error instanceof ExecutionDenied) return "pending" as const;
					throw error;
				});
		},
		async dispatch() {
			if (!(await watching()) || (await inspect("dispatch"))) return "pending";
			const outstanding = await publicationStatus(db, resource);
			if (outstanding) return outstanding;
			let saved = false;
			const { status } = await worker(() => {
				saved = true;
			}).dispatch(connection.signal);
			if (status === "idle") {
				if (await fundingPending(db, resource)) return "pending";
				return (await inspect("dispatch"))
					? "pending"
					: ((await publicationStatus(db, resource, true)) ?? status);
			}
			return status === "waiting" && saved ? status : "pending";
		},
	};
}
