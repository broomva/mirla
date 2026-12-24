import {
	type IntentFaultMode,
	reopenIntentFixture,
	type SyntheticLookupMode,
} from "./intent-fixture";
import type { OperationScope } from "./intent-types";

const LF = String.fromCharCode(10);

export interface IntentChildCommand {
	readonly mode: "dispatch" | "reconcile";
	readonly dir: string;
	readonly operationId: string;
	readonly workerId: string;
	readonly mandateRevision?: string;
	readonly policyRevision?: string;
	readonly faultMode?: IntentFaultMode;
	readonly lookupMode?: SyntheticLookupMode;
	readonly delayMs?: number;
	readonly actualCost?: number;
	readonly maximumCost?: number;
	readonly destination?: string;
	readonly payloadDigest?: string;
	readonly scope?: OperationScope;
}

async function main(): Promise<void> {
	const raw = process.argv[2];
	if (!raw) {
		process.stderr.write(`Missing child command payload${LF}`);
		process.exit(2);
	}
	const command = JSON.parse(raw) as IntentChildCommand;

	const fixture = reopenIntentFixture(command.dir, {
		faultMode: command.faultMode ?? "none",
		lookupMode: command.lookupMode ?? "authoritative",
		tracing: {
			enabled: false,
			emit() {
				throw new Error("Tracing must not emit when disabled");
			},
		},
		onCrash(point: string): never {
			process.stderr.write(`SIMULATED_PROCESS_LOSS:${point}${LF}`);
			process.exit(86);
		},
	});

	try {
		if (command.mode === "dispatch") {
			const request = fixture.createRequest({
				operationId: command.operationId,
				workerId: command.workerId,
				mandateRevision: command.mandateRevision,
				policyRevision: command.policyRevision,
				maximumCost: command.maximumCost,
				destination: command.destination,
				payloadDigest: command.payloadDigest,
				scope: command.scope,
			});
			const result = await fixture.broker.dispatch({
				...request,
				adapter: fixture.destination.createAdapter({
					actualCost: command.actualCost,
					faultMode: command.faultMode ?? "none",
					delayMs: command.delayMs,
					onCrash(point: string): never {
						process.stderr.write(`SIMULATED_PROCESS_LOSS:${point}${LF}`);
						process.exit(86);
					},
				}),
			});
			const targetScope = command.scope ?? fixture.scope;
			process.stdout.write(
				JSON.stringify({
					result,
					budget: await fixture.budgetSnapshot(
						targetScope.personId,
						targetScope.workspaceId,
					),
					destination: fixture.destination.snapshot(),
				}),
			);
			return;
		}

		const targetScope = command.scope ?? fixture.scope;
		const result = await fixture.broker.reconcile({
			scope: targetScope,
			operationId: command.operationId,
			workerId: command.workerId,
		});
		process.stdout.write(
			JSON.stringify({
				result,
				replayed: await fixture.broker.inspect(
					targetScope,
					command.operationId,
				),
				budget: await fixture.budgetSnapshot(
					targetScope.personId,
					targetScope.workspaceId,
				),
				destination: fixture.destination.snapshot(),
			}),
		);
	} finally {
		fixture.cleanup();
	}
}

if (import.meta.main) {
	main().catch((error) => {
		process.stderr.write(
			`${error instanceof Error ? (error.stack ?? error.message) : String(error)}${LF}`,
		);
		process.exit(1);
	});
}
