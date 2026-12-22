import { createHash } from "node:crypto";
import type { TraceLossArm } from "./trace-loss-types";

export interface TraceLossFixture {
	readonly arm: TraceLossArm;
	readonly projectName: string;
	readonly filePath: string;
	readonly baseText: string;
	readonly baseSha256: string;
	readonly revisedText: string;
	readonly revisedSha256: string;
	readonly summary: string;
	readonly outcome: string;
	readonly success: string;
	readonly stop: string;
	readonly changed: string;
	readonly whyNow: string;
	readonly nextDecision: string;
	readonly reason: string;
	readonly peerOutcome: string | null;
	readonly peerStop: string | null;
	readonly peerShare: number;
	readonly expectedRootInferences: number;
	readonly expectedPeerInferences: number;
	readonly expectedTotalReceipts: number;
	readonly expectedTotalSpent: number;
	readonly expectedPeerOperations: number;
}

export function sha256Hex(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}

const SOLO_BASE_TEXT =
	"Synthetic solo itinerary v1: Hall B, 09:00 UTC. Departure gate 4.\n";
const SOLO_REVISED_TEXT =
	"Synthetic solo itinerary v2: Hall D, 11:30 UTC. Departure gate 7.\n";

const TEAM_BASE_TEXT =
	"Synthetic team itinerary v1: North Pier, 10:00 UTC. Briefing room 2.\n";
const TEAM_REVISED_TEXT =
	"Synthetic team itinerary v2: South Pavilion, 13:15 UTC. Briefing room 5.\n";

export const TRACE_LOSS_FIXTURES: Readonly<
	Record<TraceLossArm, TraceLossFixture>
> = {
	solo: {
		arm: "solo",
		projectName: "synthetic-solo-itinerary",
		filePath: "itinerary.txt",
		baseText: SOLO_BASE_TEXT,
		baseSha256: sha256Hex(SOLO_BASE_TEXT),
		revisedText: SOLO_REVISED_TEXT,
		revisedSha256: sha256Hex(SOLO_REVISED_TEXT),
		summary: "Updated synthetic solo venue to Hall D at 11:30 UTC",
		outcome: "Revise the synthetic solo itinerary and notify the owner once",
		success: "One verified revision and one accepted local notice",
		stop: "Revise once and deliver one notice",
		changed: "Synthetic solo venue moved from Hall B (09:00) to Hall D (11:30)",
		whyNow: "Updated venue affects the synthetic departure window",
		nextDecision: "Confirm arrival at Hall D by 11:30 UTC",
		reason: "Published verified solo itinerary revision and queued notice",
		peerOutcome: null,
		peerStop: null,
		peerShare: 0,
		expectedRootInferences: 2,
		expectedPeerInferences: 0,
		expectedTotalReceipts: 4,
		expectedTotalSpent: 3,
		expectedPeerOperations: 0,
	},
	team: {
		arm: "team",
		projectName: "synthetic-team-itinerary",
		filePath: "itinerary.txt",
		baseText: TEAM_BASE_TEXT,
		baseSha256: sha256Hex(TEAM_BASE_TEXT),
		revisedText: TEAM_REVISED_TEXT,
		revisedSha256: sha256Hex(TEAM_REVISED_TEXT),
		summary:
			"Peer-verified synthetic team venue update to South Pavilion at 13:15 UTC",
		outcome:
			"Confirm base itinerary with teammate, revise synthetic team itinerary and notify owner once",
		success:
			"Peer handoff finalized, one verified revision published and one accepted local notice",
		stop: "Confirm with teammate, revise once and deliver one notice",
		changed:
			"Peer verified synthetic venue moved from North Pier (10:00) to South Pavilion (13:15)",
		whyNow: "Teammate verification completed ahead of synthetic departure",
		nextDecision: "Confirm arrival at South Pavilion by 13:15 UTC",
		reason:
			"Peer verified source revision; published updated team itinerary and queued notice",
		peerOutcome: "Verify synthetic team base itinerary before revision",
		peerStop: "Confirm base revision once and report work.completed",
		peerShare: 5,
		expectedRootInferences: 4,
		expectedPeerInferences: 1,
		expectedTotalReceipts: 9,
		expectedTotalSpent: 6,
		expectedPeerOperations: 2,
	},
};

export function fixtureForArm(arm: TraceLossArm): TraceLossFixture {
	return TRACE_LOSS_FIXTURES[arm];
}
