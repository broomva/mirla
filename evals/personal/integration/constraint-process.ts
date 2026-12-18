import type { Subprocess } from "bun";

async function within<T>(work: Promise<T>, ms: number) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(Error("Constraint worker timed out")),
					ms,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

// Cover the complete exchange, including an incomplete line or stalled planner.
// Only terminate the disposable child this invocation started.
export async function bounded<T>(
	child: Pick<Subprocess, "exited" | "exitCode" | "signalCode" | "kill">,
	exchange: () => Promise<T>,
	ms = 10000,
) {
	try {
		return await within(exchange(), ms);
	} finally {
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		await within(child.exited, 2000);
	}
}
