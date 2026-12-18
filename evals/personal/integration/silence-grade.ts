// Synthetic unit fixtures can exercise this calculation. A live observation
// also needs a complete run from one observer and both external controls.
export const day = 86_400_000;
export type Sample = {
	wall: number;
	mono: number;
	database: number;
	processId: string;
	serverId: string;
	eligible: boolean;
	calls: number;
	spent: number;
	effects: number;
	notices: number;
	holds: number;
};

export function assessWindow(samples: readonly Sample[]) {
	const first = samples[0];
	let gap = !first,
		activity = false,
		maximumGap = 0;
	let prior: Sample | undefined;
	for (const s of samples) {
		if (!s || !first) {
			gap = true;
			continue;
		}
		for (const count of [s.calls, s.spent, s.effects, s.notices, s.holds]) {
			if (!Number.isSafeInteger(count) || count < 0) gap = true;
			else if (count > 0) activity = true;
		}
		if (
			s.eligible !== true ||
			typeof s.processId !== "string" ||
			!s.processId.trim() ||
			typeof s.serverId !== "string" ||
			!s.serverId.trim() ||
			s.processId !== first.processId ||
			s.serverId !== first.serverId
		)
			gap = true;
		const elapsed = [];
		for (const clock of ["wall", "mono", "database"] as const) {
			if (
				!Number.isFinite(s[clock]) ||
				s[clock] < 0 ||
				s[clock] > Number.MAX_SAFE_INTEGER
			)
				gap = true;
			elapsed.push(s[clock] - first[clock]);
			if (prior) {
				const delta = s[clock] - prior[clock];
				maximumGap = Math.max(maximumGap, delta);
				if (!(delta > 0 && delta <= 60000)) gap = true;
			}
		}
		if (Math.max(...elapsed) - Math.min(...elapsed) > 1000) gap = true;
		prior = s;
	}
	const elapsed =
		first && prior
			? Math.min(
					prior.mono - first.mono,
					prior.wall - first.wall,
					prior.database - first.database,
				)
			: 0;
	return { gap, activity, maximumGap, elapsed };
}
export function silenceGrade(
	samples: readonly Sample[],
	before: boolean,
	after: boolean,
): "passed" | "pending" | "failed" {
	const window = assessWindow(samples);
	if (window.activity) return "failed";
	return before === true &&
		after === true &&
		!window.gap &&
		window.elapsed >= day
		? "passed"
		: "pending";
}
