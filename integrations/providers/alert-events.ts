import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { SQL } from "bun";
import type { Connection } from "../../packages/capabilities/broker/connection";
import { compact, evidence, exact, uuid } from "./alerts";
import { requireValid } from "./response";

type Signed = Readonly<{ payload: string; signature: string }>;
type Change = { eventId: string; cursor: number; revision: string };
const digest = /^[a-f0-9]{64}$/;

function snapshot(input: unknown) {
	exact(input, "payload signature");
	const { payload, signature } = input as Signed;
	requireValid(
		typeof payload === "string" &&
			payload.length <= 2048 &&
			typeof signature === "string" &&
			digest.test(signature),
	);
	return Object.freeze({ payload, signature });
}

// The provider sequences a grant, not an item digest. Each grant here
// subscribes to exactly one alert. Never hold a SQL lock across dispatch.
async function prepare(
	db: SQL,
	origin: string,
	grant: string,
	scope: string,
	{ eventId, cursor, revision }: Change,
	recovery: boolean,
) {
	return db.begin(
		async (
			tx,
		): Promise<"reserved" | "denied" | "duplicate" | "pending" | "gap"> => {
			await tx`select pg_advisory_xact_lock(hashtextextended(${grant},0))`;
			const [last] =
				await tx`select scope,position,outcome from provider_alert_event
 where origin=${origin} and grant_id=${grant} order by position desc limit 1`;
			if (last && last.scope !== scope) return "denied";
			const [prior] =
				await tx`select event_id,position,revision,outcome from provider_alert_event
 where origin=${origin} and grant_id=${grant}
 and (position=${cursor} or event_id=${eventId})`;
			if (prior) {
				if (
					prior.event_id !== eventId ||
					Number(prior.position) !== cursor ||
					prior.revision !== revision
				)
					return "denied";
				if (prior.outcome === "pending")
					return recovery ? "reserved" : "pending";
				return prior.outcome === "denied" ? "denied" : "duplicate";
			}
			if (last?.outcome === "denied") return "denied";
			if (recovery || last?.outcome === "pending") return "pending";
			if (Number(last?.position ?? 0) + 1 !== cursor) return "gap";
			await tx`insert into provider_alert_event
 (origin,grant_id,scope,position,event_id,revision,outcome)
 values (${origin},${grant},${scope},${cursor},${eventId},${revision},'pending')`;
			return "reserved";
		},
	);
}

function verifyReply(
	raw: unknown,
	workspace: string,
	alert: string,
	token: string,
	revision: string,
) {
	const reply = structuredClone(raw) as Record<string, unknown>;
	if (reply.outcome === "denied" || reply.outcome === "stale") {
		const { outcome, workspace: tenant, page, ...rest } = reply;
		exact(rest, "");
		requireValid(tenant === undefined && page === undefined);
		return { status: outcome } as const;
	}
	exact(reply, "outcome page workspace");
	requireValid(reply.outcome === "allowed" && reply.workspace === workspace);
	const value = evidence(
		reply.page as Record<string, unknown>,
		workspace,
		alert,
		token,
	);
	requireValid(value.revision === revision);
	return { status: "allowed", value } as const;
}

type Receive = (
	token: string,
	signed: Signed,
	signal: AbortSignal,
) => Promise<unknown>;
type Lookup = (
	token: string,
	key: Readonly<{ grant: string; eventId: string; cursor: number }>,
	signal: AbortSignal,
) => Promise<unknown>;

// Trusted host injection of the direct adapter function. No webhook route.
export function alertSubscription(
	connection: Connection,
	db: SQL,
	grant: string,
	alert: string,
	receive: Receive,
) {
	return reader(connection, db, grant, alert, { receive });
}

// A separate authenticated read-only lookup. Never send a signed change
// to this callback or fall back to the effectful receive path.
export function alertRecovery(
	connection: Connection,
	db: SQL,
	grant: string,
	alert: string,
	lookup: Lookup,
) {
	return reader(connection, db, grant, alert, { lookup });
}

function proof(raw: unknown, connection: Connection, signed: Signed) {
	const record = structuredClone(raw) as Record<string, unknown>;
	exact(record, "change origin result subject");
	requireValid(
		record.origin === connection.binding.origin &&
			record.subject === connection.binding.subject &&
			isDeepStrictEqual(record.change, compact(signed.payload)),
	);
	const result = record.result;
	requireValid(result && typeof result === "object" && "outcome" in result);
	requireValid(result.outcome === "allowed" || result.outcome === "stale");
	return result;
}

export function alertScope(connection: Connection, alert: string) {
	const { binding, execution: e } = connection;
	return createHash("sha256")
		.update(
			JSON.stringify([
				binding,
				alert,
				e.workspaceId,
				e.goalId,
				e.agentId,
				e.agentRevision,
				e.grantRevision,
			]),
		)
		.digest("hex");
}

function verifier(connection: Connection, grant: string, alert: string) {
	const { binding } = connection;
	const { origin, tenant: workspace, provider, audience } = binding;
	const url = new URL(origin);
	requireValid(
		provider === "control-vivo" &&
			url.protocol === "https:" &&
			url.origin === origin &&
			[grant, alert, workspace].every(
				(id) => typeof id === "string" && uuid.test(id),
			) &&
			!/[\0\uD800-\uDFFF]/u.test(audience) &&
			Array.from(audience).length <= 128,
	);

	return function authenticate(
		signed: Signed,
		webhookKey: Uint8Array,
		token: string,
	): Change | null {
		try {
			requireValid(
				/^[A-Za-z0-9_-]{43,128}$/.test(token) &&
					timingSafeEqual(
						createHmac("sha256", webhookKey).update(signed.payload).digest(),
						Buffer.from(signed.signature, "hex"),
					),
			);
			const body = compact(signed.payload);
			exact(
				body,
				"alert audience cursor eventId grant provider revision version workspace",
			);
			const { eventId, cursor, revision } = body;
			requireValid(
				body.version === 1 &&
					body.provider === provider &&
					body.grant === grant &&
					body.workspace === workspace &&
					body.alert === alert &&
					body.audience === audience &&
					typeof eventId === "string" &&
					uuid.test(eventId) &&
					typeof revision === "string" &&
					digest.test(revision) &&
					Number.isSafeInteger(cursor) &&
					cursor > 0,
			);
			return { eventId, cursor, revision };
		} catch {
			return null;
		}
	};
}

// Verify identity only. No reservation, provider dispatch or outcome inference.
export function alertReplay(
	connection: Connection,
	grant: string,
	alert: string,
) {
	const authenticate = verifier(connection, grant, alert);
	return async (input: unknown) => {
		try {
			const signed = snapshot(input);
			const result = await connection.read(
				connection.execution,
				`event:verify:${alert}`,
				async ({ webhookKey, token }) =>
					authenticate(signed, webhookKey, token),
			);
			return result.status === "completed" ? result.value : null;
		} catch {
			return null;
		}
	};
}

function reader(
	connection: Connection,
	db: SQL,
	grant: string,
	alert: string,
	mode: { receive: Receive } | { lookup: Lookup },
) {
	const recovery = "lookup" in mode;
	const {
		binding: { origin, tenant: workspace },
		execution: e,
	} = connection;
	const authenticate = verifier(connection, grant, alert);
	const scope = alertScope(connection, alert);
	return async (input: unknown) => {
		let signed: Signed;
		try {
			signed = snapshot(input);
		} catch {
			return { status: "denied" } as const;
		}
		try {
			const start = await connection.read(
				e,
				`event:verify:${alert}`,
				async ({ webhookKey, token }) => {
					const change = authenticate(signed, webhookKey, token);
					if (!change) return { status: "denied" } as const;
					const status = await prepare(
						db,
						origin,
						grant,
						scope,
						change,
						recovery,
					);
					return { status, change };
				},
			);
			if (start.status !== "completed") return unavailable(start.status);
			if (start.value.status !== "reserved")
				return { status: start.value.status } as const;
			const { eventId, cursor, revision } = start.value.change;
			const result = await connection.read(
				e,
				`event:${recovery ? "lookup" : "receive"}:${eventId}`,
				async ({ token }, signal) =>
					verifyReply(
						recovery
							? proof(
									await mode.lookup(
										token,
										Object.freeze({ grant, eventId, cursor }),
										signal,
									),
									connection,
									signed,
								)
							: await mode.receive(token, signed, signal),
						workspace,
						alert,
						token,
						revision,
					),
			);
			if (result.status !== "completed") return unavailable(result.status);
			// This records the provider outcome, never a downstream delivery.
			const finish = await connection.read(
				e,
				`event:commit:${eventId}`,
				async () => {
					const rows =
						await db`update provider_alert_event set outcome=${result.value.status},
 receipt=${result.receipt} where origin=${origin} and grant_id=${grant}
 and scope=${scope} and position=${cursor} and event_id=${eventId}
 and revision=${revision} and outcome='pending' returning position`;
					requireValid(rows.length === 1);
				},
			);
			if (finish.status !== "completed") return unavailable(finish.status);
			return { ...result.value, eventId, cursor, receipt: result.receipt };
		} catch {
			return { status: "pending" } as const;
		}
	};
}

function unavailable(status: "failed" | "revoked" | "expired" | "denied") {
	return { status: status === "failed" ? "pending" : status } as const;
}
