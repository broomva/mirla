// Slow telemetry may finish late. Keep its slot until it actually settles.
// There is no queue and no retry. The limit is local to this process.
export function traceLimit(waitMs: number) {
	let pending = 0;
	return async function attempt<T>(work: () => Promise<T>): Promise<T | null> {
		if (pending >= 16) return null;
		pending++;
		const task = Promise.resolve()
			.then(work)
			.catch(() => null)
			.finally(() => {
				pending--;
			});
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				task,
				new Promise<null>((resolve) => {
					timer = setTimeout(() => resolve(null), waitMs);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	};
}
