import { isDeepStrictEqual } from "node:util";
import type { Report, Snapshot } from "./research";

// Only the two dated, approved summaries opened in this operation count.
// Check the serialized proposal independently of the post-storage grader.
export function supportedReport(
	report: Report,
	opened: Snapshot[],
	current: Snapshot[],
) {
	if (current.length !== 2 || !isDeepStrictEqual(opened, current)) return false;
	const [earlier, later] = [...current].sort((a, b) =>
		a.date.localeCompare(b.date),
	);
	if (earlier.revision === later.revision || earlier.date >= later.date)
		return false;
	for (const citations of [report.capacitySources, report.priceSources]) {
		if (
			citations.length !== 2 ||
			!citations.includes(earlier.revision) ||
			!citations.includes(later.revision)
		)
			return false;
	}
	const capacity = later.kind === "correction" ? later.capacity : null;
	const price = earlier.price === later.price ? later.price : null;
	return report.capacity === capacity && report.price === price;
}
