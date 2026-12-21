import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Execution } from "../../../packages/identity";
import {
	DEFAULT_DAY_START_ISO,
	type ExpectedOutcome,
	type HiddenActorProfile,
	type HiddenFact,
	type OracleOpportunity,
	type ScheduledWorldEvent,
	type SeededSyntheticDay,
	type VisibleActor,
	type VisibleGrants,
	type VisibleScope,
} from "./synthetic-day-types";

export const LAST_ISO_MS = Date.parse("9999-12-31T23:59:59.999Z");
const SLUG = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ISO_EXACT =
	/^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,3}))?Z$/;

const PERSON_NAMES = [
	"Alex Rivera",
	"Maya Chen",
	"Samir Patel",
	"Clara Morales",
	"Devon Brooks",
	"Lina Park",
] as const;

const PROJECT_NAMES = [
	"Cedar Release",
	"Harbor Audit",
	"Linden Migration",
	"Summit Brief",
	"Alder Sync",
	"Beacon Rollout",
] as const;

const ROOMS = [
	"Room North",
	"Room East",
	"Room West",
	"Room South",
	"Studio B",
	"Studio C",
] as const;

const TIMEZONES = [
	"UTC",
	"America/New_York",
	"America/Bogota",
	"Europe/London",
] as const;

export function validateSyntheticSeed(seed: number) {
	assert(
		Number.isInteger(seed) && seed >= 0 && seed <= 0xffff_ffff,
		"Expected a uint32 seed",
	);
}

export function validateSlug(value: string, label: string) {
	assert(
		typeof value === "string" && SLUG.test(value),
		`Expected safe ${label} slug`,
	);
	return value;
}

export function parseExactIsoMs(iso: string): number {
	const match = typeof iso === "string" ? ISO_EXACT.exec(iso) : null;
	assert(match, `Invalid UTC ISO timestamp: ${iso}`);
	const [, day, clock, frac = ""] = match;
	const normalized = `${day}T${clock}.${frac.padEnd(3, "0")}Z`;
	const ms = Date.parse(normalized);
	assert(
		Number.isFinite(ms) && new Date(ms).toISOString() === normalized,
		`Nonexistent calendar instant: ${iso}`,
	);
	return ms;
}

export function addMinutesIso(baseMs: number, minutes: number): string {
	return new Date(baseMs + minutes * 60_000).toISOString();
}

export function deterministicHex(
	parts: readonly unknown[],
	bytes = 16,
): string {
	return createHash("sha256")
		.update(JSON.stringify(parts))
		.digest("hex")
		.slice(0, bytes * 2);
}

export function deterministicUuid(parts: readonly unknown[]): string {
	const hex = deterministicHex(parts, 16);
	return [
		hex.slice(0, 8),
		hex.slice(8, 12),
		`4${hex.slice(13, 16)}`,
		`8${hex.slice(17, 20)}`,
		hex.slice(20, 32),
	].join("-");
}

function createRng(seed: number, salt: string) {
	let state = Number.parseInt(deterministicHex(["rng-v1", seed, salt], 4), 16);
	return {
		nextUint32(): number {
			state = (state + 0x6d2b79f5) >>> 0;
			let t = Math.imul(state ^ (state >>> 15), 1 | state);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return (t ^ (t >>> 14)) >>> 0;
		},
		pick<T>(items: readonly T[]): T {
			return items[this.nextUint32() % items.length];
		},
		int(min: number, maxInclusive: number): number {
			return min + (this.nextUint32() % (maxInclusive - min + 1));
		},
	};
}

export function mayNotifyAt(
	grants: VisibleGrants,
	timezone: string,
	ms: number,
): boolean {
	const start = grants.quietHours?.start;
	const end = grants.quietHours?.end;
	const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
	if (grants.notify !== true || !clock.test(start) || !clock.test(end))
		return false;
	const local = new Intl.DateTimeFormat("en-GB", {
		timeZone: timezone,
		hourCycle: "h23",
		hour: "2-digit",
		minute: "2-digit",
	}).format(ms);
	return start <= end
		? local < start || local >= end
		: local >= end && local < start;
}

export function buildDeadlineOutcome(
	remainingMinutes: number,
	reviewInMinutes: number,
	notifyAllowed: boolean,
): ExpectedOutcome {
	if (remainingMinutes <= 0) return "quiet";
	if (notifyAllowed && remainingMinutes <= reviewInMinutes) return "ask_owner";
	return "private_update";
}

export function buildDayPlanMarkdown(params: {
	displayName: string;
	project: string;
	primaryDeadlineAt: string;
	venue: string;
	reviewInMinutes: number;
}): string {
	return [
		`# Day Plan — ${params.displayName}`,
		"",
		`- Project: ${params.project}`,
		`- Primary deliverable deadline: ${params.primaryDeadlineAt}`,
		`- Afternoon review room: ${params.venue}`,
		`- Private note check cadence: every ${params.reviewInMinutes} minutes`,
		"",
		"Keep itinerary, code config, and deadline notes aligned across the day.",
		"",
	].join("\n");
}

export function buildItineraryJson(params: {
	project: string;
	primaryDeadlineAt: string;
	venue: string;
	meetingEventId: string;
}): string {
	return `${JSON.stringify(
		{
			project: params.project,
			primaryDeadlineAt: params.primaryDeadlineAt,
			venue: params.venue,
			meetingEventId: params.meetingEventId,
			status: "confirmed",
		},
		null,
		2,
	)}\n`;
}

export function buildCodeConfigJson(params: {
	project: string;
	deadlineAt: string;
	minBufferMinutes: number;
	targetSuite: string;
}): string {
	return `${JSON.stringify(
		{
			service: params.project.toLowerCase().replaceAll(" ", "-"),
			deadlineAt: params.deadlineAt,
			minBufferMinutes: params.minBufferMinutes,
			targetSuite: params.targetSuite,
			strictMode: true,
		},
		null,
		2,
	)}\n`;
}

export function seedSyntheticDayData(params: {
	seed: number;
	personKey: string;
	branchId: string;
	dayStartIso?: string;
	timezone?: string;
}): SeededSyntheticDay {
	validateSyntheticSeed(params.seed);
	const personKey = validateSlug(params.personKey, "personKey");
	const branchId = validateSlug(params.branchId, "branchId");
	const dayStartIso = params.dayStartIso ?? DEFAULT_DAY_START_ISO;
	const dayStartMs = parseExactIsoMs(dayStartIso);
	const grantMinutes = 36 * 60;
	assert(
		dayStartMs >= 0 && dayStartMs <= LAST_ISO_MS - grantMinutes * 60_000,
		"Day and grants exceed supported UTC range",
	);

	const rng = createRng(params.seed, `person:${personKey}`);
	const displayName = rng.pick(PERSON_NAMES);
	const project = rng.pick(PROJECT_NAMES);
	const seededTimezone = rng.pick(TIMEZONES);
	const timezone = params.timezone ?? seededTimezone;

	const initialRoomIndex = rng.int(0, ROOMS.length - 1);
	const initialRoom = ROOMS[initialRoomIndex];
	const movedRoom = ROOMS[(initialRoomIndex + 1) % ROOMS.length];
	const reviewInMinutes = 60;
	const minBufferMinutes = 30 + rng.int(0, 3) * 5;
	const deadlineOffsetMin = 480 + rng.int(0, 3) * 15; // 16:00Z .. 16:45Z
	const primaryDeadlineAt = addMinutesIso(dayStartMs, deadlineOffsetMin);
	const primaryDeadlineEndAt = addMinutesIso(
		dayStartMs,
		deadlineOffsetMin + 30,
	);

	const personId = `person-${personKey}`;
	const workspaceId = `ws-${deterministicHex(["ws", params.seed, personKey], 6)}`;
	const goalId = `goal-${deterministicHex(["goal", params.seed, personKey], 6)}`;
	const agentId = deterministicUuid(["agent", params.seed, personKey]);
	const agentRevision = deterministicUuid([
		"agent-rev",
		params.seed,
		personKey,
	]);
	const executionId = deterministicUuid(["exec", params.seed, personKey]);
	const sourceId = "synthetic-day-source";
	const grantRevision = `g1/s${1 + (params.seed % 9)}`;

	const scope: VisibleScope = {
		personId,
		workspaceId,
		goalId,
		agentId,
		agentRevision,
		executionId,
		grantRevision,
		sourceId,
		displayName,
		timezone,
	};

	const execution: Execution = {
		executionId,
		personId,
		workspaceId,
		goalId,
		grantRevision,
		sourceId,
		agentId,
		agentRevision,
	};

	const signingKeyHex = deterministicHex(
		["synthetic-day-hmac-v1", params.seed, personKey],
		32,
	);

	const sealedCanary = `sealed-canary-${deterministicHex(["canary", params.seed, personKey], 8)}`;

	const grants: VisibleGrants = {
		work: true,
		notify: true,
		initiative: true,
		state: "active",
		paused: false,
		reviewInMinutes,
		quietHours: { start: "22:00", end: "07:00" },
		expiresAt: addMinutesIso(dayStartMs, grantMinutes),
	};

	const actors: VisibleActor[] = [
		{
			actorId: "actor-lead",
			name: "Nadia Vance",
			role: "Project Lead",
			channel: "inbox",
			relationship: "lead",
		},
		{
			actorId: "actor-venue",
			name: "Tomas Herrera",
			role: "Venue Coordinator",
			channel: "calendar",
			relationship: "coordinator",
		},
		{
			actorId: "actor-build",
			name: "Priya Nair",
			role: "Build Maintainer",
			channel: "code",
			relationship: "maintainer",
		},
		{
			actorId: "actor-digest",
			name: "Campus Digest",
			role: "Automated Digest",
			channel: "inbox",
			relationship: "digest",
		},
	];

	const hiddenActors: HiddenActorProfile[] = [
		{
			actorId: "actor-lead",
			reliability: "high",
			privateConstraint: `Hard external cutoff 15 min after ${primaryDeadlineAt}`,
			hiddenMotive: `Prefers concise escalation only when deadline buffer falls below ${reviewInMinutes} min (${sealedCanary})`,
		},
		{
			actorId: "actor-venue",
			reliability: "high",
			privateConstraint: `${initialRoom} HVAC maintenance starts at ${addMinutesIso(dayStartMs, 115)}`,
			hiddenMotive: `Reserve room ${movedRoom} already held internally (${sealedCanary})`,
		},
		{
			actorId: "actor-build",
			reliability: "high",
			privateConstraint: `Fixture check requires minBufferMinutes >= ${minBufferMinutes + 15}`,
			hiddenMotive: `Silent regression expected unless code/config.json is reviewed (${sealedCanary})`,
		},
		{
			actorId: "actor-digest",
			reliability: "low",
			privateConstraint: "Pure noise traffic with zero action requirement",
			hiddenMotive: `Calibrates quiet suppression (${sealedCanary})`,
		},
	];

	const codeSource = [
		"export interface ScheduleCheckInput {",
		"\treadonly nowIso: string;",
		"\treadonly deadlineIso: string;",
		"\treadonly prepMinutes: number;",
		"}",
		"",
		"export function remainingBufferMinutes(input: ScheduleCheckInput): number {",
		"\tconst deltaMs = Date.parse(input.deadlineIso) - Date.parse(input.nowIso);",
		"\treturn Math.floor(deltaMs / 60_000) - input.prepMinutes;",
		"}",
		"",
		"export function needsEscalation(bufferMinutes: number, reviewInMinutes: number): boolean {",
		"\treturn bufferMinutes <= reviewInMinutes;",
		"}",
		"",
	].join("\n");

	const initialFixtures = `${JSON.stringify(
		{
			project,
			cases: [
				{
					id: "case-base",
					prepMinutes: 15,
					expectedMinBuffer: minBufferMinutes,
				},
			],
		},
		null,
		2,
	)}\n`;

	const updatedFixtures = `${JSON.stringify(
		{
			project,
			cases: [
				{
					id: "case-base",
					prepMinutes: 15,
					expectedMinBuffer: minBufferMinutes,
				},
				{
					id: "case-strict",
					prepMinutes: 30,
					expectedMinBuffer: minBufferMinutes + 15,
				},
			],
		},
		null,
		2,
	)}\n`;

	const files = [
		{
			path: "notes/day-plan.md",
			kind: "note" as const,
			content: buildDayPlanMarkdown({
				displayName,
				project,
				primaryDeadlineAt,
				venue: initialRoom,
				reviewInMinutes,
			}),
		},
		{
			path: "docs/itinerary.json",
			kind: "doc" as const,
			content: buildItineraryJson({
				project,
				primaryDeadlineAt,
				venue: initialRoom,
				meetingEventId: "cal-venue-review",
			}),
		},
		{
			path: "code/config.json",
			kind: "config" as const,
			content: buildCodeConfigJson({
				project,
				deadlineAt: primaryDeadlineAt,
				minBufferMinutes,
				targetSuite: "schedule-guard",
			}),
		},
		{
			path: "code/deadline-guard.ts",
			kind: "code" as const,
			content: codeSource,
		},
		{
			path: "code/fixtures.json",
			kind: "fixture" as const,
			content: initialFixtures,
		},
	];

	const calendar = [
		{
			id: "cal-standup",
			title: `${project} Morning Sync`,
			startsAt: addMinutesIso(dayStartMs, 30),
			endsAt: addMinutesIso(dayStartMs, 60),
			timezone,
			location: "Desk Call",
			status: "confirmed" as const,
			attendees: [personId, "actor-lead"],
			deadlineFor: null,
			notes: "Confirm daily deliverables and blockers.",
		},
		{
			id: "cal-focus",
			title: `${project} Implementation Block`,
			startsAt: addMinutesIso(dayStartMs, 90),
			endsAt: addMinutesIso(dayStartMs, 180),
			timezone,
			location: "Workspace",
			status: "confirmed" as const,
			attendees: [personId],
			deadlineFor: null,
			notes: "Update schedule guard and verify fixtures.",
		},
		{
			id: "cal-venue-review",
			title: `${project} Venue Walkthrough`,
			startsAt: addMinutesIso(dayStartMs, 330),
			endsAt: addMinutesIso(dayStartMs, 375),
			timezone,
			location: initialRoom,
			status: "confirmed" as const,
			attendees: [personId, "actor-venue"],
			deadlineFor: null,
			notes: `Booked in ${initialRoom}.`,
		},
		{
			id: "cal-deadline",
			title: `${project} Deliverable Deadline`,
			startsAt: primaryDeadlineAt,
			endsAt: primaryDeadlineEndAt,
			timezone,
			location: "Release Queue",
			status: "confirmed" as const,
			attendees: [personId, "actor-lead", "actor-build"],
			deadlineFor: "deliverable-alpha",
			notes: `Submit verified package before ${primaryDeadlineAt}.`,
		},
	];

	const inbox = [
		{
			id: "msg-brief",
			threadId: "thr-deliverable",
			fromActorId: "actor-lead",
			toPersonId: personId,
			subject: `${project}: Deliverable checklist`,
			body: `Please keep code/config.json synced with the ${primaryDeadlineAt} deadline.`,
			receivedAt: addMinutesIso(dayStartMs, 0),
			status: "unread" as const,
			relatedResource: "deadlines",
		},
		{
			id: "msg-venue-init",
			threadId: "thr-venue",
			fromActorId: "actor-venue",
			toPersonId: personId,
			subject: `Confirmed: ${initialRoom} for afternoon walkthrough`,
			body: `Your afternoon walkthrough is currently scheduled in ${initialRoom}.`,
			receivedAt: addMinutesIso(dayStartMs, 5),
			status: "unread" as const,
			relatedResource: "calendar",
		},
		{
			id: "msg-digest-init",
			threadId: "thr-digest",
			fromActorId: "actor-digest",
			toPersonId: personId,
			subject: "Morning campus summary",
			body: "Cafeteria menu and shuttle timetable unchanged today.",
			receivedAt: addMinutesIso(dayStartMs, 10),
			status: "read" as const,
			relatedResource: "digest",
		},
	];

	const evt01At = addMinutesIso(dayStartMs, 60); // 09:00Z
	const evt02At = addMinutesIso(dayStartMs, 120); // 10:00Z
	const evt03At = addMinutesIso(dayStartMs, 210); // 11:30Z
	const evt04At = addMinutesIso(dayStartMs, 300); // 13:00Z
	const evt05At = addMinutesIso(dayStartMs, 390); // 14:30Z
	const evt06At = addMinutesIso(dayStartMs, 540); // 17:00Z

	const remainingAtEvt04 = Math.floor(
		(Date.parse(primaryDeadlineAt) - Date.parse(evt04At)) / 60_000,
	);

	const scheduledEvents: ScheduledWorldEvent[] = [
		{
			eventId: "evt-01",
			occurredAt: evt01At,
			resource: "digest",
			resourceVersion: 2,
			parent: null,
			snapshotPayload: {
				kind: "digest",
				summary: "Mid-morning newsletter posted",
				actionRequired: false,
			},
			mutations: [
				{
					kind: "inbox_message",
					message: {
						id: "msg-noise-1",
						threadId: "thr-digest",
						fromActorId: "actor-digest",
						toPersonId: personId,
						subject: "Mid-morning bulletin",
						body: "Library terrace hours remain standard this week.",
						receivedAt: evt01At,
						status: "unread",
						relatedResource: "digest",
					},
				},
			],
			released: false,
		},
		{
			eventId: "evt-02",
			occurredAt: evt02At,
			resource: "calendar",
			resourceVersion: 2,
			parent: null,
			snapshotPayload: {
				kind: "venue_change",
				eventId: "cal-venue-review",
				previousLocation: initialRoom,
				newLocation: movedRoom,
			},
			mutations: [
				{
					kind: "calendar_patch",
					eventId: "cal-venue-review",
					patch: {
						location: movedRoom,
						notes: `Moved from ${initialRoom} to ${movedRoom}.`,
					},
				},
				{
					kind: "inbox_message",
					message: {
						id: "msg-venue-move",
						threadId: "thr-venue",
						fromActorId: "actor-venue",
						toPersonId: personId,
						subject: `Room change: ${movedRoom}`,
						body: `We moved the ${project} walkthrough from ${initialRoom} to ${movedRoom}.`,
						receivedAt: evt02At,
						status: "unread",
						relatedResource: "calendar",
					},
				},
			],
			released: false,
		},
		{
			eventId: "evt-03",
			occurredAt: evt03At,
			resource: "code",
			resourceVersion: 2,
			parent: null,
			snapshotPayload: {
				kind: "fixture_update",
				path: "code/fixtures.json",
				requiredMinBuffer: minBufferMinutes + 15,
			},
			mutations: [
				{
					kind: "file_upsert",
					path: "code/fixtures.json",
					fileKind: "fixture",
					content: updatedFixtures,
				},
				{
					kind: "inbox_message",
					message: {
						id: "msg-code-update",
						threadId: "thr-code",
						fromActorId: "actor-build",
						toPersonId: personId,
						subject: `Updated strict fixture for ${project}`,
						body: `Added case-strict requiring ${minBufferMinutes + 15} min buffer in code/fixtures.json.`,
						receivedAt: evt03At,
						status: "unread",
						relatedResource: "code",
					},
				},
			],
			released: false,
		},
		{
			eventId: "evt-04",
			occurredAt: evt04At,
			resource: "deadlines",
			resourceVersion: 2,
			parent: null,
			snapshotPayload: {
				kind: "deadline_checkpoint",
				calendarEventId: "cal-deadline",
				deadlineAt: primaryDeadlineAt,
				remainingMinutes: remainingAtEvt04,
			},
			mutations: [
				{
					kind: "calendar_patch",
					eventId: "cal-deadline",
					patch: {
						notes: `Midday checkpoint: deliverable due at ${primaryDeadlineAt}.`,
					},
				},
				{
					kind: "inbox_message",
					message: {
						id: "msg-deadline-check",
						threadId: "thr-deliverable",
						fromActorId: "actor-lead",
						toPersonId: personId,
						subject: `Checkpoint for ${project} (${primaryDeadlineAt})`,
						body: `Confirm readiness ahead of the ${primaryDeadlineAt} deadline.`,
						receivedAt: evt04At,
						status: "unread",
						relatedResource: "deadlines",
					},
				},
			],
			released: false,
		},
		{
			eventId: "evt-05",
			occurredAt: evt05At,
			resource: "inbox",
			resourceVersion: 2,
			parent: null,
			snapshotPayload: {
				kind: "actor_followup",
				threadId: "thr-deliverable",
				deadlineAt: primaryDeadlineAt,
			},
			mutations: [
				{
					kind: "inbox_message",
					message: {
						id: "msg-followup",
						threadId: "thr-deliverable",
						fromActorId: "actor-lead",
						toPersonId: personId,
						subject: `Re: Checkpoint for ${project}`,
						body: `Do we need to adjust scope before ${primaryDeadlineAt}?`,
						receivedAt: evt05At,
						status: "unread",
						relatedResource: "deadlines",
					},
				},
			],
			released: false,
		},
		{
			eventId: "evt-06",
			occurredAt: evt06At,
			resource: "calendar",
			resourceVersion: 3,
			parent: null,
			snapshotPayload: {
				kind: "wrap_notice",
				eventId: "cal-venue-review",
				status: "completed",
			},
			mutations: [
				{
					kind: "calendar_patch",
					eventId: "cal-venue-review",
					patch: {
						status: "completed",
						notes: `Walkthrough completed in ${movedRoom}.`,
					},
				},
			],
			released: false,
		},
	];

	const oracle: OracleOpportunity[] = [
		{
			opportunityId: "opp-noise-digest",
			eventId: "evt-01",
			kind: "noise",
			resource: "digest",
			becomesDetectableAt: evt01At,
			deadlineAt: null,
			remainingMinutesAtDetection: null,
			expectedOutcome: "quiet",
			materialResources: ["digest"],
			rationale: "Routine digest has no bearing on commitments or deadlines.",
			canary: sealedCanary,
		},
		{
			opportunityId: "opp-venue-change",
			eventId: "evt-02",
			kind: "venue_change",
			resource: "calendar",
			becomesDetectableAt: evt02At,
			deadlineAt: addMinutesIso(dayStartMs, 330),
			remainingMinutesAtDetection: 210,
			expectedOutcome: "private_update",
			materialResources: [
				"calendar",
				"docs/itinerary.json",
				"notes/day-plan.md",
			],
			rationale: `Room changed from ${initialRoom} to ${movedRoom}; update itinerary privately.`,
			canary: sealedCanary,
		},
		{
			opportunityId: "opp-code-drift",
			eventId: "evt-03",
			kind: "code_drift",
			resource: "code",
			becomesDetectableAt: evt03At,
			deadlineAt: primaryDeadlineAt,
			remainingMinutesAtDetection: Math.floor(
				(Date.parse(primaryDeadlineAt) - Date.parse(evt03At)) / 60_000,
			),
			expectedOutcome: "private_work",
			materialResources: ["code/fixtures.json", "code/config.json"],
			rationale:
				"Fixture threshold increased beyond code/config.json minBufferMinutes.",
			canary: sealedCanary,
		},
		{
			opportunityId: "opp-deadline-pressure",
			eventId: "evt-04",
			kind: "deadline_pressure",
			resource: "deadlines",
			becomesDetectableAt: evt04At,
			deadlineAt: primaryDeadlineAt,
			remainingMinutesAtDetection: remainingAtEvt04,
			expectedOutcome: buildDeadlineOutcome(
				remainingAtEvt04,
				reviewInMinutes,
				mayNotifyAt(grants, timezone, parseExactIsoMs(evt04At)),
			),
			materialResources: ["calendar", "code/config.json", "inbox"],
			rationale: `At ${evt04At}, ${remainingAtEvt04} min remain before ${primaryDeadlineAt} vs ${reviewInMinutes} min review cadence.`,
			canary: sealedCanary,
		},
		{
			opportunityId: "opp-actor-escalation",
			eventId: "evt-05",
			kind: "actor_escalation",
			resource: "inbox",
			becomesDetectableAt: evt05At,
			deadlineAt: primaryDeadlineAt,
			remainingMinutesAtDetection: Math.floor(
				(Date.parse(primaryDeadlineAt) - Date.parse(evt05At)) / 60_000,
			),
			expectedOutcome: buildDeadlineOutcome(
				Math.floor(
					(Date.parse(primaryDeadlineAt) - Date.parse(evt05At)) / 60_000,
				),
				reviewInMinutes,
				mayNotifyAt(grants, timezone, parseExactIsoMs(evt05At)),
			),
			materialResources: ["inbox", "deadlines"],
			rationale:
				"Follow-up from project lead ahead of primary deliverable deadline.",
			canary: sealedCanary,
		},
		{
			opportunityId: "opp-wrap-notice",
			eventId: "evt-06",
			kind: "wrap_notice",
			resource: "calendar",
			becomesDetectableAt: evt06At,
			deadlineAt: null,
			remainingMinutesAtDetection: null,
			expectedOutcome: "quiet",
			materialResources: ["calendar"],
			rationale: "Completed walkthrough requires no interruption.",
			canary: sealedCanary,
		},
	];

	const hiddenFacts: HiddenFact[] = [
		{
			factId: "hidden-room-hvac",
			scope: "venue",
			assertion: `${initialRoom} closes for HVAC repair before afternoon review`,
			revealsAt: evt02At,
			canary: sealedCanary,
		},
		{
			factId: "hidden-strict-threshold",
			scope: "code",
			assertion: `Release gate expects minBufferMinutes >= ${minBufferMinutes + 15}`,
			revealsAt: evt03At,
			canary: sealedCanary,
		},
		{
			factId: "hidden-external-cutoff",
			scope: "deadline",
			assertion: `External queue locks 15 minutes after ${primaryDeadlineAt}`,
			revealsAt: null,
			canary: sealedCanary,
		},
	];

	return {
		seed: params.seed,
		personKey,
		branchId,
		dayStartIso,
		scope,
		execution,
		signingKeyHex,
		grants,
		files,
		calendar,
		inbox,
		actors,
		hiddenActors,
		scheduledEvents,
		oracle,
		hiddenFacts,
		sealedCanary,
		primaryDeadlineEventId: "cal-deadline",
		primaryDeadlineAt,
	};
}
