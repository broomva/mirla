import {
	type IntentFaultMode,
	reopenIntentFixture,
	type SyntheticLookupMode,
} from "./intent-fixture";
import type { OperationScope } from "./intent-types";

export interface IntentChildCommand {
	readonly mode: "dispatch" | "reconcile";
	readonly dir: string;
	readonly operationId: string;
	readonly workerId: string;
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
		process.stderr.write("Missing child command payload\n");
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
			process.stderr.write(`SIMULATED_PROCESS_LOSS:${point}\n`);
			process.exit(86);
		},
	});

	if (command.mode === "dispatch") {
		const request = fixture.createRequest({
			operationId: command.operationId,
			workerId: command.workerId,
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
					process.stderr.write(`SIMULATED_PROCESS_LOSS:${point}\n`);
					process.exit(86);
				},
			}),
		});
		process.stdout.write(
			JSON.stringify({
				result,
				budget: fixture.budget.snapshot(),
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
			replayed: await fixture.broker.inspect(targetScope, command.operationId),
			budget: fixture.budget.snapshot(),
			destination: fixture.destination.snapshot(),
		}),
	);
}

if (import.meta.main) {
	main().catch((error) => {
		process.stderr.write(
			`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
		);
		process.exit(1);
	});
}
