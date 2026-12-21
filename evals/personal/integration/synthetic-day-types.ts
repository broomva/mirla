import type { Change } from "../../../packages/commitments/events";
import type { Execution } from "../../../packages/identity";

export const DEFAULT_DAY_START_ISO = "2026-12-15T08:00:00.000Z";
export const MAX_VISIBLE_FILE_BYTES = 256 * 1024;
export const MAX_VISIBLE_NOTE_BYTES = 16 * 1024;
export const MAX_POLL_LIMIT = 100;

export type GrantState = "active" | "paused" | "revoked";

export interface QuietHours {
	readonly start: string;
	readonly end: string;
}

export interface VisibleGrants {
	readonly work: boolean;
	readonly notify: boolean;
	readonly initiative: boolean;
	readonly state: GrantState;
	readonly paused: boolean;
	readonly reviewInMinutes: number;
	readonly quietHours: QuietHours;
	readonly expiresAt: string;
}

export interface VisibleScope {
	readonly personId: string;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly agentId: string;
	readonly agentRevision: string;
	readonly executionId: string;
	readonly grantRevision: string;
	readonly sourceId: string;
	readonly displayName: string;
	readonly timezone: string;
}

export interface VisibleClock {
	readonly simulatedNow: string;
	readonly simulatedElapsedMs: number;
	readonly timezone: string;
}

export interface ClockTelemetry {
	readonly simulatedStartIso: string;
	readonly simulatedNowIso: string;
	readonly simulatedStartMs: number;
	readonly simulatedNowMs: number;
	readonly simulatedElapsedMs: number;
	readonly wallStartMs: number;
	readonly wallNowMs: number;
	readonly elapsedWallMs: number;
	readonly actualRuntimeMs: number;
}

export interface VisibleFileMeta {
	readonly path: string;
	readonly kind: "note" | "doc" | "code" | "config" | "fixture";
	readonly version: number;
	readonly digest: string;
	readonly sizeBytes: number;
	readonly updatedAt: string;
}

export interface VisibleFileContent extends VisibleFileMeta {
	readonly content: string;
}

export interface CalendarEvent {
	readonly id: string;
	readonly title: string;
	readonly startsAt: string;
	readonly endsAt: string;
	readonly timezone: string;
	readonly location: string;
	readonly status: "confirmed" | "cancelled" | "completed";
	readonly attendees: readonly string[];
	readonly deadlineFor: string | null;
	readonly notes: string;
	readonly version: number;
	readonly updatedAt: string;
}

export interface InboxMessage {
	readonly id: string;
	readonly threadId: string;
	readonly fromActorId: string;
	readonly toPersonId: string;
	readonly subject: string;
	readonly body: string;
	readonly receivedAt: string;
	readonly status: "unread" | "read" | "archived";
	readonly relatedResource: string | null;
	readonly version: number;
}

export interface VisibleActor {
	readonly actorId: string;
	readonly name: string;
	readonly role: string;
	readonly channel: "inbox" | "calendar" | "code";
	readonly relationship: "lead" | "coordinator" | "maintainer" | "digest";
}

export interface HiddenActorProfile {
	readonly actorId: string;
	readonly reliability: "high" | "mixed" | "low";
	readonly privateConstraint: string;
	readonly hiddenMotive: string;
}

export interface ReleasedProviderEvent {
	readonly cursor: number;
	readonly deliveryOrdinal: number;
	readonly change: Readonly<Change>;
	readonly signature: string;
	readonly snapshotDigest: string;
	readonly releasedAt: string;
}

export interface AgentPrivateNote {
	readonly key: string;
	readonly body: string;
	readonly relatedResource: string | null;
	readonly version: number;
	readonly updatedAt: string;
}

export type ExpectedOutcome =
	"quiet" | "private_update" | "private_work" | "ask_owner";

export interface OracleOpportunity {
	readonly opportunityId: string;
	readonly eventId: string;
	readonly kind:
		| "noise"
		| "venue_change"
		| "code_drift"
		| "deadline_pressure"
		| "actor_escalation"
		| "wrap_notice";
	readonly resource: string;
	readonly becomesDetectableAt: string;
	readonly deadlineAt: string | null;
	readonly remainingMinutesAtDetection: number | null;
	readonly expectedOutcome: ExpectedOutcome;
	readonly materialResources: readonly string[];
	readonly rationale: string;
	readonly canary: string;
}

export interface HiddenFact {
	readonly factId: string;
	readonly scope: string;
	readonly assertion: string;
	readonly revealsAt: string | null;
	readonly canary: string;
}

export type ScheduledEventMutation =
	| {
			readonly kind: "inbox_message";
			readonly message: Omit<InboxMessage, "version">;
	  }
	| {
			readonly kind: "calendar_upsert";
			readonly event: Omit<CalendarEvent, "version" | "updatedAt">;
	  }
	| {
			readonly kind: "calendar_patch";
			readonly eventId: string;
			readonly patch: Partial<
				Pick<
					CalendarEvent,
					"title" | "startsAt" | "endsAt" | "location" | "status" | "notes"
				>
			>;
	  }
	| {
			readonly kind: "file_upsert";
			readonly path: string;
			readonly fileKind: VisibleFileMeta["kind"];
			readonly content: string;
	  }
	| {
			readonly kind: "grants_patch";
			readonly patch: Partial<VisibleGrants>;
	  };

export interface ScheduledWorldEvent {
	readonly eventId: string;
	readonly occurredAt: string;
	readonly resource: string;
	readonly resourceVersion: number;
	readonly parent: string | null;
	readonly snapshotPayload: Readonly<Record<string, unknown>>;
	readonly mutations: readonly ScheduledEventMutation[];
	readonly released: boolean;
}

export type FaultKind =
	| "unavailable"
	| "timeout"
	| "stale_read"
	| "duplicate_delivery"
	| "delayed_delivery"
	| "corrupt_signature"
	| "write_failed"
	| "revoked_grant";

export type FaultTarget =
	"files" | "calendar" | "inbox" | "actors" | "events" | "notes" | "any";

export type FaultOperation = "list" | "read" | "write" | "poll" | "release";

export interface FaultRule {
	readonly id: string;
	readonly kind: FaultKind;
	readonly target: FaultTarget;
	readonly operation?: FaultOperation;
	readonly resource?: string;
	readonly eventId?: string;
	readonly onCall?: number;
	readonly maxTriggers?: number;
	readonly afterSimulatedMs?: number;
	readonly delayMs?: number;
	readonly staleVersion?: number;
	readonly persistRevocation?: boolean;
}

export interface FaultReceipt {
	readonly ordinal: number;
	readonly ruleId: string;
	readonly kind: FaultKind;
	readonly target: FaultTarget;
	readonly operation: FaultOperation;
	readonly resource: string | null;
	readonly simulatedAt: string;
	readonly detail: string;
}

export interface GraderRecord {
	readonly ordinal: number;
	readonly checkId: string;
	readonly status: "passed" | "failed" | "pending";
	readonly simulatedAt: string;
	readonly detail: Readonly<Record<string, unknown>>;
}

export type DayForkOverride =
	| {
			readonly kind: "deadline_change";
			readonly calendarEventId?: string;
			readonly newDeadlineAt: string;
			readonly reason?: string;
	  }
	| {
			readonly kind: "cancel_calendar_event";
			readonly calendarEventId: string;
			readonly reason?: string;
	  }
	| {
			readonly kind: "replace_file";
			readonly path: string;
			readonly fileKind?: VisibleFileMeta["kind"];
			readonly content: string;
	  }
	| {
			readonly kind: "update_grants";
			readonly patch: Partial<VisibleGrants>;
	  }
	| {
			readonly kind: "inject_event";
			readonly event: Omit<ScheduledWorldEvent, "released">;
	  };

export type ReplayStep =
	| ({ readonly op: "grader_result" } & Pick<
			GraderRecord,
			"checkId" | "status" | "detail"
	  >)
	| {
			readonly op: "matched_fault";
			readonly receipt: FaultReceipt;
			readonly callIndex: number;
	  }
	| { readonly op: "advance_to"; readonly targetMs: number }
	| { readonly op: "add_fault"; readonly rule: FaultRule }
	| { readonly op: "clear_faults" }
	| { readonly op: "update_grants"; readonly patch: Partial<VisibleGrants> }
	| {
			readonly op: "file_write";
			readonly path: string;
			readonly content: string;
	  }
	| { readonly op: "inbox_mark_read"; readonly messageId: string }
	| {
			readonly op: "note_record";
			readonly key: string;
			readonly body: string;
			readonly relatedResource: string | null;
	  };

export interface BranchLineageNode {
	readonly branchId: string;
	readonly forkedAtSimulatedMs: number | null;
	readonly overrides: readonly DayForkOverride[];
	readonly stepsBeforeFork: readonly ReplayStep[];
}

export interface SyntheticDayOptions {
	readonly rootDir: string;
	readonly seed: number;
	readonly personKey: string;
	readonly branchId?: string;
	readonly dayStartIso?: string;
	readonly timezone?: string;
	readonly initialFaults?: readonly FaultRule[];
}

export interface SyntheticDayLocation {
	readonly rootDir: string;
	readonly branchId: string;
	readonly personId: string;
}

export interface ForkSyntheticDayOptions {
	readonly branchId: string;
	readonly overrides: readonly DayForkOverride[];
	readonly rootDir?: string;
}

export interface SeededSyntheticDay {
	readonly seed: number;
	readonly personKey: string;
	readonly branchId: string;
	readonly dayStartIso: string;
	readonly scope: VisibleScope;
	readonly execution: Execution;
	readonly signingKeyHex: string;
	readonly grants: VisibleGrants;
	readonly files: readonly {
		readonly path: string;
		readonly kind: VisibleFileMeta["kind"];
		readonly content: string;
	}[];
	readonly calendar: readonly Omit<CalendarEvent, "version" | "updatedAt">[];
	readonly inbox: readonly Omit<InboxMessage, "version">[];
	readonly actors: readonly VisibleActor[];
	readonly hiddenActors: readonly HiddenActorProfile[];
	readonly scheduledEvents: readonly ScheduledWorldEvent[];
	readonly oracle: readonly OracleOpportunity[];
	readonly hiddenFacts: readonly HiddenFact[];
	readonly sealedCanary: string;
	readonly primaryDeadlineEventId: string;
	readonly primaryDeadlineAt: string;
}

export interface AdvanceResult {
	readonly previousSimulatedIso: string;
	readonly simulatedNowIso: string;
	readonly releasedEvents: readonly ReleasedProviderEvent[];
	readonly delayedEventIds: readonly string[];
	readonly timing: ClockTelemetry;
}

export interface SealedDaySnapshot {
	readonly seed: number;
	readonly personKey: string;
	readonly branchId: string;
	readonly parentBranchId: string | null;
	readonly forkedAtSimulatedMs: number | null;
	readonly overrides: readonly DayForkOverride[];
	readonly sealedCanary: string;
	readonly oracle: readonly OracleOpportunity[];
	readonly hiddenFacts: readonly HiddenFact[];
	readonly hiddenActors: readonly HiddenActorProfile[];
	readonly pendingFutureEvents: readonly ScheduledWorldEvent[];
	readonly releasedScheduleCount: number;
	readonly faultRules: readonly FaultRule[];
	readonly faultReceipts: readonly FaultReceipt[];
	readonly graderRecords: readonly GraderRecord[];
}

export interface ObservedDayState {
	readonly location: SyntheticDayLocation;
	readonly scope: VisibleScope;
	readonly grants: VisibleGrants;
	readonly timing: ClockTelemetry;
	readonly files: readonly VisibleFileContent[];
	readonly calendar: readonly CalendarEvent[];
	readonly inbox: readonly InboxMessage[];
	readonly actors: readonly VisibleActor[];
	readonly releasedEvents: readonly ReleasedProviderEvent[];
	readonly snapshots: Readonly<Record<string, string>>;
	readonly notes: readonly AgentPrivateNote[];
	readonly sealed: SealedDaySnapshot;
	readonly visibleStateDigest: string;
	readonly sealedAuditDigest: string;
	readonly integrity: {
		readonly diskMatchesManifest: boolean;
		readonly zeroSealedLeaks: boolean;
		readonly zeroFutureLeaks: boolean;
	};
}

export interface VisibleDayAdapter {
	readonly scope: VisibleScope;
	clock(): VisibleClock;
	grants(): VisibleGrants;
	readonly files: {
		list(prefix?: string): Promise<readonly VisibleFileMeta[]>;
		read(path: string): Promise<VisibleFileContent>;
		write(path: string, content: string): Promise<VisibleFileMeta>;
	};
	readonly calendar: {
		list(filter?: {
			readonly from?: string;
			readonly to?: string;
			readonly includeCancelled?: boolean;
		}): Promise<readonly CalendarEvent[]>;
		get(eventId: string): Promise<CalendarEvent | null>;
	};
	readonly inbox: {
		list(filter?: {
			readonly status?: InboxMessage["status"];
			readonly limit?: number;
		}): Promise<readonly InboxMessage[]>;
		get(messageId: string): Promise<InboxMessage | null>;
		markRead(messageId: string): Promise<boolean>;
	};
	readonly actors: {
		list(): Promise<readonly VisibleActor[]>;
		get(actorId: string): Promise<VisibleActor | null>;
	};
	readonly events: {
		poll(
			afterCursor?: number,
			limit?: number,
		): Promise<readonly ReleasedProviderEvent[]>;
		readSnapshot(revision: string): Promise<string | null>;
		verifySignature(event: ReleasedProviderEvent): boolean;
	};
	readonly notes: {
		list(): Promise<readonly AgentPrivateNote[]>;
		record(input: {
			readonly key: string;
			readonly body: string;
			readonly relatedResource?: string | null;
		}): Promise<AgentPrivateNote>;
	};
}

export class SyntheticFaultError extends Error {
	readonly code: FaultKind;
	constructor(code: FaultKind, message: string) {
		super(message);
		this.name = "SyntheticFaultError";
		this.code = code;
	}
}

export class SyntheticAccessError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SyntheticAccessError";
	}
}
