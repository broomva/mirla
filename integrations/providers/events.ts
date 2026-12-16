import { createHmac, timingSafeEqual } from "node:crypto";
import type { Connection } from "../../packages/capabilities/broker/connection";
import {
	type Change,
	type Events,
	envelope,
} from "../../packages/commitments/events";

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
			body.length > 16384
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
					data.cursor !== data.revision ||
					typeof event.timestamp !== "string" ||
					new Date(event.timestamp).toISOString() !== event.timestamp
				)
					throw Error("Invalid change");
				const change: Change = {
					id,
					resource,
					version: data.cursor,
					occurredAt: new Date(event.timestamp),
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
