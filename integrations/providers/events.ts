import { createHmac, timingSafeEqual } from "node:crypto";
import type { Connection } from "../../packages/capabilities/broker/connection";
import {
	type Change,
	type Events,
	envelope,
} from "../../packages/commitments/events";

// The ledger compares exact millisecond instants on replay. Never round a change.
function eventTime(value: unknown) {
	const match =
		typeof value === "string" &&
		/^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,3})0*)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(
			value,
		);
	if (!match) throw Error("Invalid event timestamp");
	const [, day, clock, fraction = "", zone] = match;
	// Date can roll a nonexistent calendar day into the next month.
	if (new Date(day).toISOString().slice(0, 10) !== day)
		throw Error("Invalid event date");
	return new Date(
		`${day}T${clock}.${fraction.padEnd(3, "0")}${zone.toUpperCase()}`,
	);
}

// Standard Webhooks v1. This profile uses one contiguous numeric revision
// per resource as its cursor. Retries can change the delivery timestamp.
export function subscription(
	connection: Connection,
	events: Events,
	internalKey: Uint8Array,
	resource: string,
) {
	const { binding, execution } = connection;
	return async (headers: Headers, body: string) => {
		const id = headers.get("webhook-id");
		const time = headers.get("webhook-timestamp");
		const signatures = headers.get("webhook-signature")?.split(" ") ?? [];
		if (
			!id ||
			!/^[a-zA-Z0-9_-]{1,128}$/.test(id) ||
			!time ||
			!/^\d{10}$/.test(time) ||
			typeof body !== "string" ||
			Buffer.byteLength(body, "utf8") > 16384
		)
			return { status: "denied" } as const;
		return connection.read(
			execution,
			"event",
			async ({ webhookKey }, signal) => {
				const expected = createHmac("sha256", webhookKey)
					.update(`${id}.${time}.${body}`)
					.digest("base64");
				if (
					Math.abs(Date.now() / 1000 - Number(time)) > 300 ||
					!signatures.some((s) => {
						const candidate = Buffer.from(s);
						const target = Buffer.from(`v1,${expected}`);
						return (
							candidate.length === target.length &&
							timingSafeEqual(candidate, target)
						);
					})
				)
					throw Error("Invalid delivery");
				const event = JSON.parse(body);
				const data = event.data;
				if (
					event.type !== "resource.changed" ||
					data.provider !== binding.provider ||
					data.tenant !== binding.tenant ||
					data.subject !== binding.subject ||
					data.audience !== binding.audience ||
					data.source !== binding.sourceId ||
					data.resource !== resource ||
					!Number.isSafeInteger(data.cursor) ||
					data.cursor < 1 ||
					data.cursor !== data.revision
				)
					throw Error("Invalid change");
				const change: Change = {
					id,
					resource,
					version: data.cursor,
					occurredAt: eventTime(event.timestamp),
					parent: null,
				};
				const mac = createHmac("sha256", internalKey)
					.update(envelope(execution, change))
					.digest();
				signal.throwIfAborted();
				return events.ingest(execution, change, mac);
			},
		);
	};
}
