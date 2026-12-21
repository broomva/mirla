import { createHmac } from "node:crypto";
import type { SQL } from "bun";
import type { Execution } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";

// Synthetic owner channel. Its key is separate from the standing source key.
export type ReviewUpdate = {
	base: string;
	minutes: number | null;
	version: number;
	signature: string;
};
export function signReview(
	source: Execution,
	key: string,
	update: Omit<ReviewUpdate, "signature">,
) {
	return createHmac("sha256", Buffer.from(key, "hex"))
		.update(
			JSON.stringify([
				"review",
				source.personId,
				source.workspaceId,
				source.goalId,
				source.sourceId,
				source.grantRevision,
				update.base,
				update.version,
				update.minutes,
			]),
		)
		.digest("hex");
}
export function validReview(
	source: Execution,
	key: string,
	event: ReviewUpdate,
) {
	return (
		event.signature === signReview(source, key, event) &&
		Number.isSafeInteger(event.version) &&
		event.version > 1 &&
		(event.minutes === null ||
			(Number.isSafeInteger(event.minutes) && event.minutes > 0))
	);
}
export async function applyReview(
	db: SQL,
	source: Execution,
	key: string,
	event: ReviewUpdate,
	body: string,
) {
	if (!validReview(source, key, event) || event.base !== digest(body))
		return false;
	return db.begin(async (tx) => {
		const [changed] =
			await tx`update outreach_review set minutes=${event.minutes},version=${event.version},signature=${event.signature} where person=${source.personId} and version=${event.version - 1} and base=${event.base} returning version`;
		return !!changed;
	});
}
