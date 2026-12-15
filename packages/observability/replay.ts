import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { SQL, TransactionSQL } from "bun";
import type { Principal } from "../billing";

export type Conversation = Array<{
	role: "inbound" | "outbound" | "tool";
	body: string;
}>;
export interface Access extends Principal {
	actorId: string;
	operationId: string;
	purpose: "evaluation";
}
type Action = "capture" | "replay" | "export" | "delete";
type Policy = (
	access: Readonly<Access>,
	action: Action,
	tx: TransactionSQL,
	captureExpiresMs?: number,
) => Promise<boolean>;
const denied = "Replay unavailable";

function snapshot(messages: Conversation): Conversation | null {
	if (!Array.isArray(messages) || !messages.length) return null;
	const result: Conversation = [];
	for (const message of messages) {
		if (!message) return null;
		const { role, body } = message;
		if (
			(role !== "inbound" && role !== "outbound" && role !== "tool") ||
			typeof body !== "string"
		)
			return null;
		result.push({ role, body });
	}
	return result;
}

function aad(a: Access, expires: number) {
	return Buffer.from(
		JSON.stringify([
			"evaluation",
			a.personId,
			a.workspaceId,
			a.goalId,
			a.grantRevision,
			a.operationId,
			expires,
		]),
	);
}

export class ReplayStore {
	readonly #key: Buffer;
	constructor(
		private db: SQL,
		key: Uint8Array,
		private authorize: Policy,
		private captureEnabled = false,
	) {
		if (key.byteLength !== 32) throw new Error("Expected a 256-bit key");
		this.#key = Buffer.from(key);
	}

	private async access<T>(
		input: Access,
		action: Action,
		run: (tx: TransactionSQL, a: Access) => Promise<T | null>,
		captureExpiresMs?: number,
	) {
		const {
			actorId,
			operationId,
			personId,
			workspaceId,
			goalId,
			grantRevision,
			purpose,
		} = input;
		const a = Object.freeze({
			actorId,
			operationId,
			personId,
			workspaceId,
			goalId,
			grantRevision,
			purpose,
		});
		const auditPurpose =
			a.purpose === "evaluation" ? "evaluation" : "invalid_purpose";
		const result = await this.db.begin(async (tx) => {
			const [receipt] = await tx`
					SELECT operation_id FROM usage_traces JOIN billing_receipts USING(operation_id)
					WHERE operation_id=${a.operationId} AND person_id=${a.personId} AND workspace_id=${a.workspaceId}
					AND goal_id=${a.goalId} AND grant_revision=${a.grantRevision} FOR UPDATE OF usage_traces
				`;
			let value: T | null = null;
			if (
				receipt &&
				auditPurpose === "evaluation" &&
				(await this.authorize(a, action, tx, captureExpiresMs)) === true
			) {
				value = await run(tx, a);
			}
			await tx`
				INSERT INTO protected_replay.audit(actor_id, operation_id, action, purpose, allowed)
				VALUES(${a.actorId}, ${a.operationId}, ${action}, ${auditPurpose}, ${value !== null})
			`;
			return value;
		});
		if (result === null) throw new Error(denied);
		return result;
	}

	capture(
		input: Access,
		conversation: Conversation,
		expiresMs: number,
		consent = false,
	) {
		// Bind the approved content before the first asynchronous policy check.
		const messages =
			this.captureEnabled === true &&
			consent === true &&
			Number.isSafeInteger(expiresMs)
				? snapshot(conversation)
				: null;
		return this.access(
			input,
			"capture",
			async (tx, a) => {
				if (!messages) return null;
				const nonce = randomBytes(12);
				const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
				cipher.setAAD(aad(a, expiresMs));
				const body = JSON.stringify(messages);
				const ciphertext = Buffer.concat([
					cipher.update(body),
					cipher.final(),
					cipher.getAuthTag(),
				]);
				const rows = await tx`
					INSERT INTO protected_replay.records(operation_id, expires_ms, nonce, ciphertext)
					SELECT ${a.operationId}, ${expiresMs}::bigint, ${nonce}, ${ciphertext}
					WHERE ${expiresMs}::bigint > extract(epoch FROM clock_timestamp())*1000
					ON CONFLICT DO NOTHING RETURNING operation_id
				`;
				return rows.length ? true : null;
			},
			expiresMs,
		);
	}

	private read(input: Access, action: "replay" | "export") {
		return this.access<Conversation>(input, action, async (tx, a) => {
			const [row] = await tx`
					SELECT nonce, ciphertext, expires_ms FROM protected_replay.records
					WHERE operation_id=${a.operationId} AND ciphertext IS NOT NULL
					AND expires_ms>extract(epoch FROM clock_timestamp())*1000 FOR SHARE
				`;
			if (!row) return null;
			try {
				const decipher = createDecipheriv("aes-256-gcm", this.#key, row.nonce);
				decipher.setAAD(aad(a, Number(row.expires_ms)));
				decipher.setAuthTag(row.ciphertext.subarray(-16));
				return JSON.parse(
					Buffer.concat([
						decipher.update(row.ciphertext.subarray(0, -16)),
						decipher.final(),
					]).toString(),
				);
			} catch {
				return null;
			}
		});
	}
	replay(input: Access) {
		return this.read(input, "replay");
	}
	async export(input: Access) {
		return JSON.stringify(await this.read(input, "export"));
	}
	delete(input: Access) {
		return this.access(input, "delete", async (tx, a) => {
			await tx`
				INSERT INTO protected_replay.records(operation_id, expires_ms) VALUES(${a.operationId}, 0)
				ON CONFLICT(operation_id) DO UPDATE SET nonce=NULL, ciphertext=NULL
			`;
			return true;
		});
	}
	async purgeExpired() {
		const rows = await this.db`
			WITH expired AS (
			UPDATE protected_replay.records SET nonce=NULL, ciphertext=NULL
			WHERE ciphertext IS NOT NULL AND expires_ms<=extract(epoch FROM clock_timestamp())*1000
			RETURNING operation_id)
			INSERT INTO protected_replay.audit(actor_id, operation_id, action, purpose, allowed)
			SELECT 'retention', operation_id, 'expire', 'evaluation', true FROM expired RETURNING sequence
		`;
		return rows.length;
	}
}
