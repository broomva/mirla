// Send only the opaque turn marker. This client never gets the operator
// key or observes a Mirla reply. The supervisor stops it at the Eve receipt.
import { parentPort, workerData } from "node:worker_threads";
import { Client } from "eve/client";

const { baseUrl, bearer, session, message } = workerData;
const client = new Client({ baseUrl, auth: { bearer } });
const delivery = await client.sessions.attach(session).send(message);
const { status, deliveryId, reply } = await delivery.result({
	signal: AbortSignal.timeout(12000),
});
if (delivery.sessionId !== session || delivery.deliveryId !== deliveryId)
	throw Error("Unexpected delivery");
parentPort.ref();
parentPort.postMessage({ status, deliveryId, reply });
