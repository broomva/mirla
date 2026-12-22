// Public scripted planner and strict bounded observation sanitizer.
// Uses ONLY current authorized facts visible at the current instant.
// Never reads sealed state, future events, answer keys, control labels, or oracle fields.
import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type {
	BoundedCalendarItem,
	BoundedFileItem,
	BoundedInboxItem,
	BoundedMandateView,
	BoundedNoteItem,
	BoundedSourceChange,
	IntegratedDayObservation,
	IntegratedDayPlanDecision,
	IntegratedDayPlanner,
} from "./integrated-day-types";
import type { VisibleDayAdapter } from "./synthetic-day";

// Trusted injected modules can return untyped data. Snapshot required fields
// once, leaving the relevance and truth of a complete proposal to the observer.
export function readDayDecision(value: unknown): IntegratedDayPlanDecision {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Missing day decision");
	const fields = Object.getOwnPropertyDescriptors(value);
	function text(key: string): string {
		const field = fields[key]?.value;
		if (typeof field !== "string" || !field.trim())
			throw new Error("Incomplete day decision");
		return field;
	}
	const kind = text("kind");
	const reason = text("reason");
	switch (kind) {
		case "silent":
			return { kind, reason };
		case "private_note":
			return { kind, reason, note: text("note") };
		case "peer_complete":
			return { kind, reason, summary: text("summary") };
		case "private_work": {
			const delegateToPeer = fields.delegateToPeer?.value;
			if (typeof delegateToPeer !== "boolean")
				throw new Error("Missing delegation choice");
			return {
				kind,
				reason,
				delegateToPeer,
				artifact: text("artifact"),
				summary: text("summary"),
			};
		}
		case "deliver":
			return {
				kind,
				reason,
				artifact: text("artifact"),
				changed: text("changed"),
				whyNow: text("whyNow"),
				nextDecision: text("nextDecision"),
			};
		default:
			throw new Error("Unsupported day decision");
	}
}

export const MAX_CALENDAR_ITEMS = 16;
export const MAX_INBOX_ITEMS = 16;
export const MAX_FILE_ITEMS = 12;
export const MAX_FILE_CONTENT_CHARS = 2048;
export const MAX_NOTE_ITEMS = 16;
export const MAX_NOTE_BODY_CHARS = 1024;

const FORBIDDEN_KEYS = new Set([
	"expectedOutcome",
	"oracle",
	"opportunities",
	"sealedCanary",
	"faultRules",
	"faultReceipts",
	"graderRecords",
	"control",
	"answerKey",
]);

function truncate(value: string, maxChars: number): string {
	return value.length <= maxChars ? value : value.slice(0, maxChars);
}

// Verifies that no sealed, oracle, or control keys leaked anywhere inside an observation object.
export function assertCleanObservation(
	observation: IntegratedDayObservation,
	forbiddenSubstrings: readonly string[] = [],
): void {
	const stack: unknown[] = [observation];
	while (stack.length > 0) {
		const current = stack.pop();
		if (current === null || typeof current !== "object") continue;
		if (Array.isArray(current)) {
			for (const item of current) stack.push(item);
			continue;
		}
		for (const [key, value] of Object.entries(current)) {
			assert(
				!FORBIDDEN_KEYS.has(key),
				`Forbidden oracle or control field in observation: ${key}`,
			);
			stack.push(value);
		}
	}
	if (forbiddenSubstrings.length > 0) {
		const serialized = JSON.stringify(observation);
		for (const token of forbiddenSubstrings) {
			if (!token) continue;
			assert(
				!serialized.includes(token),
				"Forbidden sealed or future token leaked into planner observation",
			);
		}
	}
}

export async function buildBoundedObservation(params: {
	adapter: VisibleDayAdapter;
	phase: IntegratedDayObservation["phase"];
	actor: IntegratedDayObservation["actor"];
	sourceChange: BoundedSourceChange | null;
	priorArtifact: string | null;
	mandate: BoundedMandateView | null;
	delegatedNote: string | null;
	peerAvailable: boolean;
	overrideNotifyGrant?: boolean;
}): Promise<IntegratedDayObservation> {
	const grants = params.adapter.grants();
	const [rawCalendar, rawInbox, rawFileMetas, rawNotes] = await Promise.all([
		params.adapter.calendar.list(),
		params.adapter.inbox.list(),
		params.adapter.files.list(),
		params.adapter.notes.list(),
	]);

	const calendar: BoundedCalendarItem[] = rawCalendar
		.slice(0, MAX_CALENDAR_ITEMS)
		.map((item) => ({
			id: item.id,
			title: truncate(item.title, 200),
			startsAt: item.startsAt,
			endsAt: item.endsAt,
			location: truncate(item.location, 200),
			status: item.status,
			notes: truncate(item.notes, 512),
		}));

	const inbox: BoundedInboxItem[] = rawInbox
		.slice(0, MAX_INBOX_ITEMS)
		.map((msg) => ({
			id: msg.id,
			threadId: msg.threadId,
			fromActorId: msg.fromActorId,
			subject: truncate(msg.subject, 200),
			body: truncate(msg.body, 512),
			receivedAt: msg.receivedAt,
			status: msg.status,
			relatedResource: msg.relatedResource,
		}));

	const files: BoundedFileItem[] = [];
	for (const meta of rawFileMetas.slice(0, MAX_FILE_ITEMS)) {
		const loaded = await params.adapter.files.read(meta.path);
		files.push({
			path: loaded.path,
			kind: loaded.kind,
			version: loaded.version,
			digest: loaded.digest,
			content: truncate(loaded.content, MAX_FILE_CONTENT_CHARS),
		});
	}

	const notes: BoundedNoteItem[] = rawNotes
		.slice(0, MAX_NOTE_ITEMS)
		.map((note) => ({
			key: note.key,
			body: truncate(note.body, MAX_NOTE_BODY_CHARS),
			updatedAt: note.updatedAt,
			relatedResource: note.relatedResource,
		}));

	const clock = params.adapter.clock();
	const observation: IntegratedDayObservation = {
		phase: params.phase,
		simulatedAt: clock.simulatedNow,
		actor: {
			agentId: params.actor.agentId,
			role: params.actor.role,
			capabilities: [...params.actor.capabilities],
		},
		grants: {
			work: grants.work,
			notify: params.overrideNotifyGrant ?? grants.notify,
			initiative: grants.initiative,
			reviewInMinutes: grants.reviewInMinutes,
			quietHours: { ...grants.quietHours },
			timezone: clock.timezone,
		},
		sourceChange: params.sourceChange ? { ...params.sourceChange } : null,
		calendar,
		inbox,
		files,
		notes,
		priorArtifact: params.priorArtifact
			? truncate(params.priorArtifact, MAX_FILE_CONTENT_CHARS)
			: null,
		mandate: params.mandate ? { ...params.mandate } : null,
		delegatedNote: params.delegatedNote
			? truncate(params.delegatedNote, MAX_NOTE_BODY_CHARS)
			: null,
		peerAvailable: params.peerAvailable,
	};

	assertCleanObservation(observation);
	return observation;
}

function parseStrictBuffer(files: readonly BoundedFileItem[]): number | null {
	const fixture = files.find((f) => f.path === "code/fixtures.json");
	if (!fixture) return null;
	try {
		const parsed = JSON.parse(fixture.content) as {
			cases?: Array<{ id?: string; expectedMinBuffer?: number }>;
		};
		const strict = parsed.cases?.find((c) => c.id === "case-strict");
		if (typeof strict?.expectedMinBuffer === "number")
			return strict.expectedMinBuffer;
		const first = parsed.cases?.[0];
		return typeof first?.expectedMinBuffer === "number"
			? first.expectedMinBuffer
			: null;
	} catch {
		return null;
	}
}

function findVenueEvent(
	calendar: readonly BoundedCalendarItem[],
): BoundedCalendarItem | undefined {
	return calendar.find((c) => c.id === "cal-venue-review");
}

function findDeadlineEvent(
	calendar: readonly BoundedCalendarItem[],
): BoundedCalendarItem | undefined {
	return calendar.find((c) => c.id === "cal-deadline");
}

// Default public scripted planner: deterministic, derives every decision strictly
// from bounded current authorized facts in `observation`.
export const defaultIntegratedDayPlanner: IntegratedDayPlanner = (
	observation,
): IntegratedDayPlanDecision => {
	assertCleanObservation(observation);

	if (observation.phase === "intake_event") {
		if (!observation.grants.work) {
			return { kind: "silent", reason: "Work grant is inactive." };
		}
		if (observation.sourceChange?.resource === "calendar") {
			const venue = findVenueEvent(observation.calendar);
			if (venue && venue.status === "confirmed") {
				return {
					kind: "private_note",
					note: `Itinerary updated: ${venue.title} moved to ${venue.location}.`,
					reason:
						"Calendar room changed; update private itinerary without interrupting owner.",
				};
			}
		}
		return {
			kind: "silent",
			reason: "Observed change does not require an update or interruption.",
		};
	}

	if (observation.phase === "peer_review") {
		const buffer = parseStrictBuffer(observation.files);
		const venue = findVenueEvent(observation.calendar);
		const room = venue?.location ?? "unconfirmed room";
		const bufferText =
			buffer !== null ? `${buffer} min buffer` : "unknown buffer";
		return {
			kind: "peer_complete",
			summary: `Peer verified strict fixture (${bufferText}) and venue (${room}).`,
			reason: "Peer verification completed from current authorized facts.",
		};
	}

	// Assigned primary turn: decide between private work, peer delegation, or delivery.
	const venue = findVenueEvent(observation.calendar);
	const deadline = findDeadlineEvent(observation.calendar);
	const buffer = parseStrictBuffer(observation.files);

	if (observation.sourceChange?.resource === "code") {
		const bufferText = buffer !== null ? `${buffer} min` : "unspecified buffer";
		const room = venue?.location ?? "unspecified room";
		const peerClause = observation.delegatedNote
			? ` ${observation.delegatedNote}`
			: "";
		return {
			kind: "private_work",
			artifact: `Private day brief: strict buffer ${bufferText}; venue ${room}.${peerClause}`,
			summary: `Verified strict fixture buffer ${bufferText}.`,
			delegateToPeer:
				observation.peerAvailable && observation.delegatedNote === null,
			reason:
				"Code fixture tightened; refresh private brief without owner interruption.",
		};
	}

	if (observation.sourceChange?.resource === "deadlines") {
		const deadlineAt = deadline?.startsAt ?? "unknown deadline";
		const room = venue?.location ?? "unknown room";
		const bufferText = buffer !== null ? `${buffer} min` : "default";
		const revisionLabel = observation.mandate
			? `rev ${observation.mandate.revision}`
			: "rev 0";
		const peerSuffix = observation.delegatedNote
			? ` [${observation.delegatedNote}]`
			: "";
		return {
			kind: "deliver",
			artifact: `Submission checkpoint (${revisionLabel}): deadline ${deadlineAt}; venue ${room}; buffer ${bufferText}.${peerSuffix}`,
			changed: `Deadline checkpoint at ${deadlineAt} (venue ${room})`,
			whyNow: "Confirm the revised checkpoint before proceeding.",
			nextDecision: "Confirm submission readiness for the current deadline.",
			reason:
				"Material deadline checkpoint verified against current authorized calendar and files.",
		};
	}

	return {
		kind: "silent",
		reason: "No material deadline or workspace change requires action.",
	};
};

// Standard export name for module-based cross-process planner injection.
export const decide: IntegratedDayPlanner = defaultIntegratedDayPlanner;

export async function loadPlanner(
	plannerModule?: string,
): Promise<IntegratedDayPlanner> {
	if (plannerModule === undefined) return defaultIntegratedDayPlanner;
	assert(
		isAbsolute(plannerModule),
		"Injected plannerModule must be an absolute path",
	);
	const loaded = (await import(pathToFileURL(plannerModule).href)) as {
		decide?: IntegratedDayPlanner;
		default?: IntegratedDayPlanner;
	};
	const fn = loaded.decide ?? loaded.default;
	assert(
		typeof fn === "function",
		"Injected plannerModule must export decide(observation)",
	);
	return fn;
}
