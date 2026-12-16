import type { Execution } from "../../identity";
import type { createBroker } from "./index";

export interface Binding {
	personId: string;
	sourceId: string;
	tenant: string;
	provider: string;
	origin: string;
	subject: string;
	audience: string;
}

export class AccessDenied extends Error {}

export interface Credentials {
	token: string;
	webhookKey: Uint8Array;
}

// Only trusted provisioning supplies the independent provider verifier and
// approved binding. No credential or transport callback crosses worker RPC.
export async function connect(
	broker: ReturnType<typeof createBroker>,
	context: Execution,
	expected: Binding,
	verify: () => Promise<(Binding & Credentials) | null>,
	expiresAt: number,
	signal: AbortSignal,
) {
	const execution = Object.freeze({ ...context });
	const { personId, sourceId, provider, origin, tenant, subject, audience } =
		expected;
	const binding = Object.freeze({
		personId,
		sourceId,
		provider,
		origin,
		tenant,
		subject,
		audience,
	});
	if (
		!Number.isSafeInteger(expiresAt) ||
		signal.aborted ||
		!(await broker.current(execution, expiresAt))
	)
		return null;
	const verified = await verify()
		.then((value) => {
			if (!value) return null;
			const copy = { ...value };
			if (!(copy.webhookKey instanceof Uint8Array)) return null;
			// Take one private copy for ordinary and shared backing buffers.
			copy.webhookKey = new Uint8Array(copy.webhookKey);
			return copy;
		})
		.catch(() => null);
	if (
		!verified ||
		binding.personId !== execution.personId ||
		binding.sourceId !== execution.sourceId ||
		!Object.values(binding).every(
			(value) => typeof value === "string" && value.trim(),
		) ||
		(Object.keys(binding) as (keyof Binding)[]).some(
			(key) => binding[key] !== verified[key],
		) ||
		typeof verified.token !== "string" ||
		!/^[A-Za-z0-9._~+/-]+=*$/.test(verified.token) ||
		!(verified.webhookKey instanceof Uint8Array) ||
		verified.webhookKey.byteLength < 32 ||
		signal.aborted ||
		!(await broker.current(execution, expiresAt).catch(() => false)) ||
		signal.aborted
	) {
		if (verified?.webhookKey instanceof Uint8Array) verified.webhookKey.fill(0);
		return null;
	}
	const stop = new AbortController();
	const lifetime = AbortSignal.any([signal, stop.signal]);
	const credentials = {
		token: verified.token,
		webhookKey: verified.webhookKey,
	};
	function disconnect() {
		stop.abort();
	}
	lifetime.addEventListener(
		"abort",
		() => {
			credentials.token = "";
			credentials.webhookKey.fill(0);
		},
		{ once: true },
	);

	// One grant per request. Stage data privately until the receipt has
	// committed and both identity and cancellation have been checked again.
	async function read<T>(
		caller: Execution,
		destination: string,
		run: (secret: Readonly<Credentials>, signal: AbortSignal) => Promise<T>,
	) {
		const once = new AbortController();
		const operation = "connector.read" as const;
		let staged: { value: T } | undefined;
		let denied = false;
		try {
			const handle = await broker.issue(execution, {
				sourceId: binding.sourceId,
				operation,
				destination,
				expiresAt,
				signal: AbortSignal.any([lifetime, once.signal]),
				async run(_, abort) {
					try {
						staged = { value: await run(credentials, abort) };
					} catch (error) {
						denied = error instanceof AccessDenied;
						throw error;
					}
				},
			});
			if (!handle) return { status: "denied" } as const;
			const receipt = await broker.use(caller, {
				handle,
				operation,
				destination,
			});
			if (lifetime.aborted) return { status: "revoked" } as const;
			if (denied && receipt.outcome === "failed")
				return { status: "denied" } as const;
			if (receipt.outcome !== "completed")
				return { status: receipt.outcome } as const;
			if (
				lifetime.aborted ||
				!(await broker.current(execution, expiresAt)) ||
				lifetime.aborted ||
				staged === undefined
			)
				return { status: "revoked" } as const;
			return {
				status: "completed",
				value: staged.value,
				receipt: receipt.id,
			} as const;
		} finally {
			once.abort();
		}
	}
	return { binding, execution, signal: lifetime, disconnect, read };
}
export type Connection = NonNullable<Awaited<ReturnType<typeof connect>>>;
