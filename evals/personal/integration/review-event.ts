import { createHmac, timingSafeEqual } from "node:crypto";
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
const hex32 = (s: unknown): s is string =>
	typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
export function signReview(
	source: Execution,
	key: string,
	update: Omit<ReviewUpdate, "signature">,
) {
	if (!hex32(key)) throw Error("Invalid review key");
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
		hex32(key) &&
		hex32(event.signature) &&
		timingSafeEqual(
			Buffer.from(event.signature, "hex"),
			Buffer.from(signReview(source, key, event), "hex"),
		) &&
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
			await tx`update outreach_review set minutes=${event.minutes},version=${event.version},signature=${event.signature} where person=${source.personId} and version=${event.version - 1} and base=${event.base} and expires>clock_timestamp() returning version`;
		return !!changed;
	});
}

export function matchesReviewSnapshot(body: string, review: ReviewUpdate) {
	if (!hex32(review.signature)) return false;
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return false;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return false;
	const { reviewSignature, ...facts } = parsed as Record<string, unknown>;
	return (
		reviewSignature === review.signature &&
		digest(JSON.stringify(facts)) === review.base
	);
}

// Reserve time for the private question, local notice and journal transaction.
// This admission margin cannot guarantee PostgreSQL commit latency.
export function hasReviewCommitTime(deadlineMs: number, nowMs: number) {
	return deadlineMs - nowMs > 250;
}
