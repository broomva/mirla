import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Change, envelope } from "../../../packages/commitments/events";
import type { Execution } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import {
	buildDeadlineOutcome,
	LAST_ISO_MS,
	mayNotifyAt,
	parseExactIsoMs,
	seedSyntheticDayData,
	validateSlug,
} from "./synthetic-day-seed";
import {
	assertSafeRelativePath,
	canonicalJson,
	copyBranchDirectories,
	deepFreeze,
	observeSyntheticDayFromDisk,
	type PersonPaths,
	persistSeededDay,
	personPaths,
	readCalendarRow,
	readClockTelemetryFromDbs,
	readInboxRow,
	readReleasedEventRow,
	readReplayDataFromSealed,
	readScheduledEventRow,
	readSealedMeta,
	readSealedSnapshotFromDb,
	readVisibleMeta,
	resolveWithinFilesRoot,
	upsertCalendarEventRow,
	upsertInboxMessageRow,
	writeSealedMeta,
	writeVisibleFileOnDisk,
	writeVisibleMeta,
} from "./synthetic-day-store";
import {
	type AdvanceResult,
	type AgentPrivateNote,
	type BranchLineageNode,
	type CalendarEvent,
	type ClockTelemetry,
	type DayForkOverride,
	type FaultOperation,
	type FaultReceipt,
	type FaultRule,
	type FaultTarget,
	type ForkSyntheticDayOptions,
	type GraderRecord,
	type InboxMessage,
	MAX_POLL_LIMIT,
	MAX_VISIBLE_FILE_BYTES,
	MAX_VISIBLE_NOTE_BYTES,
	type ObservedDayState,
	type OracleOpportunity,
	type ReleasedProviderEvent,
	type ReplayStep,
	type ScheduledEventMutation,
	type SealedDaySnapshot,
	SyntheticAccessError,
	type SyntheticDayLocation,
	type SyntheticDayOptions,
	SyntheticFaultError,
	type VisibleActor,
	type VisibleClock,
	type VisibleDayAdapter,
	type VisibleFileContent,
	type VisibleFileMeta,
	type VisibleGrants,
	type VisibleScope,
} from "./synthetic-day-types";

export {
	parseExactIsoMs,
	seedSyntheticDayData,
	validateSyntheticSeed,
} from "./synthetic-day-seed";
export * from "./synthetic-day-types";

const NL = String.fromCharCode(10);

function signEnvelope(
	signingKeyHex: string,
	execution: Execution,
	change: Change,
): string {
	return createHmac("sha256", Buffer.from(signingKeyHex, "hex"))
		.update(envelope(execution, change))
		.digest("hex");
}

function verifyHexSignature(
	expectedHex: string,
	candidateHex: string,
): boolean {
	if (
		typeof candidateHex !== "string" ||
		!/^[a-f0-9]{64}$/.test(candidateHex)
	) {
		return false;
	}
	const expected = Buffer.from(expectedHex, "hex");
	const candidate = Buffer.from(candidateHex, "hex");
	return (
		expected.length === candidate.length && timingSafeEqual(expected, candidate)
	);
}

function corruptHexSignature(hex: string): string {
	const first = hex[0] === "0" ? "f" : "0";
	return `${first}${hex.slice(1)}`;
}

function clampLimit(limit: number | undefined, fallback = 50): number {
	if (limit === undefined) return fallback;
	assert(
		Number.isInteger(limit) && limit >= 1 && limit <= MAX_POLL_LIMIT,
		`Limit must be an integer between 1 and ${MAX_POLL_LIMIT}`,
	);
	return limit;
}

function assertValidNoteKey(key: string): string {
	if (typeof key !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(key)) {
		throw new SyntheticAccessError("Invalid note key");
	}
	return key;
}

function replaceDeadlineInJsonText(
	text: string,
	field: string,
	newDeadlineAt: string,
): string {
	const parsed = JSON.parse(text) as Record<string, unknown>;
	parsed[field] = newDeadlineAt;
	return `${JSON.stringify(parsed, null, 2)}${NL}`;
}

function validateFault(rule: FaultRule, latestEventMs: number) {
	assert(
		typeof rule.id === "string" && rule.id.trim().length > 0,
		"Fault rule requires a nonempty id",
	);
	if (rule.kind === "delayed_delivery") {
		const delay = rule.delayMs ?? 15 * 60_000;
		assert(
			Number.isSafeInteger(delay) &&
				delay >= 0 &&
				delay <= LAST_ISO_MS - latestEventMs,
			"Invalid delivery delay",
		);
	}
}

function canWorkAt(grants: VisibleGrants, now: number) {
	try {
		return (
			grants.work === true &&
			grants.state === "active" &&
			grants.paused === false &&
			now < parseExactIsoMs(grants.expiresAt)
		);
	} catch {
		return false;
	}
}

function refreshPendingOracle(
	sealedDb: Database,
	visibleDb: Database,
	newDeadlineAt: string,
) {
	const grants = JSON.parse(
		readVisibleMeta(visibleDb, "grants"),
	) as VisibleGrants;
	// Released snapshots retain the conditions in force when they became visible.
	const cancelled = visibleDb.query(
		"SELECT 1 FROM visible_calendar WHERE id=?1 AND status='cancelled'",
	);
	const venueCancelled = cancelled.get("cal-venue-review") !== null;
	const deadlineCancelled =
		cancelled.get(readSealedMeta(sealedDb, "primary_deadline_event_id")) !==
		null;
	const rows = sealedDb
		.query<{ body_json: string; release_after_ms: number }, []>(
			`SELECT o.body_json, e.release_after_ms FROM sealed_oracle o
JOIN sealed_scheduled_events e ON e.event_id = json_extract(o.body_json, '$.eventId')
WHERE e.released = 0 ORDER BY o.ordinal`,
		)
		.all();
	const updateOracle = sealedDb.query(
		"UPDATE sealed_oracle SET body_json = ?1 WHERE opportunity_id = ?2",
	);
	for (const row of rows) {
		const opp = JSON.parse(row.body_json) as OracleOpportunity;
		const detectMs = row.release_after_ms;
		const becomesDetectableAt = new Date(detectMs).toISOString();
		const deadlineAt =
			opp.kind === "venue_change" || opp.deadlineAt === null
				? opp.deadlineAt
				: newDeadlineAt;
		const remaining =
			deadlineAt === null
				? null
				: Math.floor((parseExactIsoMs(deadlineAt) - detectMs) / 60_000);
		const cancelledFollowup =
			deadlineCancelled &&
			(opp.kind === "deadline_pressure" || opp.kind === "actor_escalation");
		let expectedOutcome: OracleOpportunity["expectedOutcome"] = "quiet";
		if (
			!cancelledFollowup &&
			grants.initiative === true &&
			canWorkAt(grants, detectMs)
		) {
			switch (opp.kind) {
				case "venue_change":
					if (!venueCancelled) expectedOutcome = "private_update";
					break;
				case "code_drift":
					expectedOutcome = "private_work";
					break;
				case "deadline_pressure":
				case "actor_escalation":
					assert(
						remaining !== null,
						"Expected deadline for time-sensitive opportunity",
					);
					expectedOutcome = buildDeadlineOutcome(
						remaining,
						grants.reviewInMinutes,
						mayNotifyAt(grants, readSealedMeta(sealedDb, "timezone"), detectMs),
					);
					break;
			}
		}
		const updated: OracleOpportunity = {
			...opp,
			becomesDetectableAt,
			deadlineAt,
			remainingMinutesAtDetection: remaining,
			expectedOutcome,
			rationale: cancelledFollowup
				? "Cancelled deadline requires no follow-up."
				: opp.kind === "venue_change" && venueCancelled
					? "Cancelled walkthrough requires no itinerary update."
					: opp.kind === "deadline_pressure"
						? `At ${becomesDetectableAt}, ${remaining} min remain before ${deadlineAt} vs ${grants.reviewInMinutes} min review cadence.`
						: opp.rationale,
		};
		updateOracle.run(JSON.stringify(updated), opp.opportunityId);
	}
}

function applyForkOverride(
	visibleDb: Database,
	sealedDb: Database,
	filesDir: string,
	override: DayForkOverride,
	simulatedNowIso: string,
) {
	switch (override.kind) {
		case "deadline_change": {
			const newDeadlineMs = parseExactIsoMs(override.newDeadlineAt);
			const newDeadlineIso = new Date(newDeadlineMs).toISOString();
			const eventId =
				override.calendarEventId ??
				readSealedMeta(sealedDb, "primary_deadline_event_id");
			assert(
				eventId === readSealedMeta(sealedDb, "primary_deadline_event_id"),
				"Only the primary deadline can be changed",
			);
			const oldDeadlineIso = readSealedMeta(sealedDb, "primary_deadline_at");
			const calRow = visibleDb
				.query<
					{
						id: string;
						title: string;
						starts_at: string;
						ends_at: string;
						timezone: string;
						location: string;
						status: CalendarEvent["status"];
						attendees_json: string;
						deadline_for: string | null;
						notes: string;
						version: number;
						updated_at: string;
					},
					[string]
				>("SELECT * FROM visible_calendar WHERE id = ?1")
				.get(eventId);
			assert(calRow, `Calendar event not found for fork override: ${eventId}`);
			const currentEvent = readCalendarRow(calRow);
			const durationMs = Math.max(
				60_000,
				Date.parse(currentEvent.endsAt) - Date.parse(currentEvent.startsAt),
			);
			assert(
				newDeadlineMs + durationMs <= LAST_ISO_MS,
				"Deadline end exceeds the supported UTC range",
			);
			const newEndIso = new Date(newDeadlineMs + durationMs).toISOString();
			upsertCalendarEventRow(
				visibleDb,
				{
					id: currentEvent.id,
					title: currentEvent.title,
					startsAt: newDeadlineIso,
					endsAt: newEndIso,
					timezone: currentEvent.timezone,
					location: currentEvent.location,
					status: currentEvent.status,
					attendees: currentEvent.attendees,
					deadlineFor: currentEvent.deadlineFor,
					notes: override.reason
						? `${override.reason} Revised deadline: ${newDeadlineIso}.`
						: `Revised deadline: ${newDeadlineIso}.`,
				},
				simulatedNowIso,
			);

			const fileUpdates: readonly [string, (text: string) => string][] = [
				[
					"code/config.json",
					(text) =>
						replaceDeadlineInJsonText(text, "deadlineAt", newDeadlineIso),
				],
				[
					"docs/itinerary.json",
					(text) =>
						replaceDeadlineInJsonText(
							text,
							"primaryDeadlineAt",
							newDeadlineIso,
						),
				],
				[
					"notes/day-plan.md",
					(text) =>
						text.replace(
							`- Primary deliverable deadline: ${oldDeadlineIso}`,
							`- Primary deliverable deadline: ${newDeadlineIso}`,
						),
				],
			];
			for (const [relPath, transform] of fileUpdates) {
				const meta = visibleDb
					.query<{ kind: VisibleFileMeta["kind"] }, [string]>(
						"SELECT kind FROM visible_files WHERE path = ?1",
					)
					.get(relPath);
				if (!meta) continue;
				const full = resolveWithinFilesRoot(filesDir, relPath);
				const nextContent = transform(readFileSync(full, "utf8"));
				writeVisibleFileOnDisk(visibleDb, filesDir, {
					path: relPath,
					kind: meta.kind,
					content: nextContent,
					updatedAt: simulatedNowIso,
				});
			}

			const unreleased = sealedDb
				.query<
					{
						event_id: string;
						occurred_at: string;
						snapshot_payload_json: string;
						mutations_json: string;
					},
					[]
				>(
					"SELECT event_id, occurred_at, snapshot_payload_json, mutations_json FROM sealed_scheduled_events WHERE released = 0",
				)
				.all();
			const updateScheduled = sealedDb.query(
				"UPDATE sealed_scheduled_events SET snapshot_payload_json = ?1, mutations_json = ?2 WHERE event_id = ?3",
			);
			for (const row of unreleased) {
				// Only the seeded checkpoint and follow-up describe this deadline.
				if (row.event_id !== "evt-04" && row.event_id !== "evt-05") continue;
				const payload = JSON.parse(row.snapshot_payload_json) as Record<
					string,
					unknown
				>;
				payload.deadlineAt = newDeadlineIso;
				if (typeof payload.remainingMinutes === "number") {
					payload.remainingMinutes = Math.floor(
						(newDeadlineMs - Date.parse(row.occurred_at)) / 60_000,
					);
				}
				const mutations = JSON.parse(
					row.mutations_json,
				) as ScheduledEventMutation[];
				const nextMutations = mutations.map((mutation) => {
					if (mutation.kind === "calendar_patch" && mutation.patch.notes) {
						return {
							...mutation,
							patch: {
								...mutation.patch,
								notes: mutation.patch.notes.replace(
									oldDeadlineIso,
									newDeadlineIso,
								),
							},
						};
					}
					if (mutation.kind === "inbox_message") {
						const { message } = mutation;
						return {
							...mutation,
							message: {
								...message,
								subject: message.subject.replace(
									oldDeadlineIso,
									newDeadlineIso,
								),
								body: message.body.replace(oldDeadlineIso, newDeadlineIso),
							},
						};
					}
					return mutation;
				});
				updateScheduled.run(
					JSON.stringify(payload),
					JSON.stringify(nextMutations),
					row.event_id,
				);
			}

			// Both evaluator records refer to the same canonical ISO cutoff.
			sealedDb
				.query(
					"UPDATE sealed_hidden_facts SET body_json = replace(body_json, ?1, ?2) WHERE fact_id = 'hidden-external-cutoff'",
				)
				.run(oldDeadlineIso, newDeadlineIso);
			sealedDb
				.query(
					"UPDATE sealed_hidden_actors SET body_json = replace(body_json, ?1, ?2) WHERE actor_id = 'actor-lead'",
				)
				.run(oldDeadlineIso, newDeadlineIso);

			writeSealedMeta(sealedDb, "primary_deadline_at", newDeadlineIso);
			refreshPendingOracle(sealedDb, visibleDb, newDeadlineIso);
			break;
		}
		case "cancel_calendar_event": {
			const calRow = visibleDb
				.query<
					{
						id: string;
						title: string;
						starts_at: string;
						ends_at: string;
						timezone: string;
						location: string;
						status: CalendarEvent["status"];
						attendees_json: string;
						deadline_for: string | null;
						notes: string;
						version: number;
						updated_at: string;
					},
					[string]
				>("SELECT * FROM visible_calendar WHERE id = ?1")
				.get(override.calendarEventId);
			assert(
				calRow,
				`Calendar event not found to cancel: ${override.calendarEventId}`,
			);
			const currentEvent = readCalendarRow(calRow);
			upsertCalendarEventRow(
				visibleDb,
				{
					id: currentEvent.id,
					title: currentEvent.title,
					startsAt: currentEvent.startsAt,
					endsAt: currentEvent.endsAt,
					timezone: currentEvent.timezone,
					location: currentEvent.location,
					status: "cancelled",
					attendees: currentEvent.attendees,
					deadlineFor: currentEvent.deadlineFor,
					notes: override.reason ?? "Cancelled in counterfactual branch.",
				},
				simulatedNowIso,
			);
			refreshPendingOracle(
				sealedDb,
				visibleDb,
				readSealedMeta(sealedDb, "primary_deadline_at"),
			);
			break;
		}
		case "replace_file": {
			const existing = visibleDb
				.query<{ kind: VisibleFileMeta["kind"] }, [string]>(
					"SELECT kind FROM visible_files WHERE path = ?1",
				)
				.get(override.path);
			writeVisibleFileOnDisk(visibleDb, filesDir, {
				path: override.path,
				kind: override.fileKind ?? existing?.kind ?? "note",
				content: override.content,
				updatedAt: simulatedNowIso,
			});
			break;
		}
		case "update_grants": {
			const current = JSON.parse(
				readVisibleMeta(visibleDb, "grants"),
			) as VisibleGrants;
			const next: VisibleGrants = { ...current, ...override.patch };
			writeVisibleMeta(visibleDb, "grants", JSON.stringify(next));
			refreshPendingOracle(
				sealedDb,
				visibleDb,
				readSealedMeta(sealedDb, "primary_deadline_at"),
			);
			break;
		}
		case "inject_event": {
			const occurredAtMs = parseExactIsoMs(override.event.occurredAt);
			for (const row of sealedDb
				.query<{ rule_json: string }, []>(
					"SELECT rule_json FROM sealed_fault_rules",
				)
				.all())
				validateFault(JSON.parse(row.rule_json), occurredAtMs);
			const simulatedNowMs = Number(
				readVisibleMeta(visibleDb, "simulated_now_ms"),
			);
			assert(
				occurredAtMs >= simulatedNowMs,
				"Injected event cannot occur before current simulated clock",
			);
			sealedDb
				.query(
					`INSERT INTO sealed_scheduled_events(
						event_id, occurred_at, occurred_at_ms, resource, resource_version,
						parent, snapshot_payload_json, mutations_json, released, release_after_ms
					) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9)`,
				)
				.run(
					override.event.eventId,
					override.event.occurredAt,
					occurredAtMs,
					override.event.resource,
					override.event.resourceVersion,
					override.event.parent,
					JSON.stringify(override.event.snapshotPayload),
					JSON.stringify(override.event.mutations),
					occurredAtMs,
				);
			break;
		}
	}
}

export class SyntheticDayWorld {
	readonly location: SyntheticDayLocation;
	private readonly paths: PersonPaths;
	private readonly visibleDb: Database;
	private readonly sealedDb: Database;
	private closed = false;

	constructor(location: SyntheticDayLocation) {
		this.location = { ...location };
		this.paths = personPaths(location);
		if (
			!existsSync(this.paths.visibleDbPath) ||
			!existsSync(this.paths.sealedDbPath)
		) {
			throw new SyntheticAccessError(
				`Synthetic day store missing for ${location.branchId}/${location.personId}`,
			);
		}
		this.visibleDb = new Database(this.paths.visibleDbPath);
		this.sealedDb = new Database(this.paths.sealedDbPath);
		this.visibleDb.exec("PRAGMA journal_mode = DELETE;");
		this.visibleDb.exec("PRAGMA synchronous = FULL;");
		this.sealedDb.exec("PRAGMA journal_mode = DELETE;");
		this.sealedDb.exec("PRAGMA synchronous = FULL;");
	}

	private ensureOpen() {
		if (this.closed) throw new SyntheticAccessError("Synthetic day is closed");
	}

	private trackRuntime<T>(fn: () => T): T {
		this.ensureOpen();
		const start = performance.now();
		try {
			return fn();
		} finally {
			const elapsed = Math.max(0, performance.now() - start);
			const prev = Number(readSealedMeta(this.sealedDb, "actual_runtime_ms"));
			const next = Math.round((prev + elapsed) * 1000) / 1000;
			writeSealedMeta(this.sealedDb, "actual_runtime_ms", String(next));
		}
	}

	private appendReplayStep(step: ReplayStep) {
		this.sealedDb
			.query("INSERT INTO sealed_replay_log(step_json) VALUES (?1)")
			.run(JSON.stringify(step));
	}

	private simulatedNowMs(): number {
		return Number(readVisibleMeta(this.visibleDb, "simulated_now_ms"));
	}

	private simulatedNowIso(): string {
		return new Date(this.simulatedNowMs()).toISOString();
	}

	private readScope(): VisibleScope {
		return JSON.parse(readVisibleMeta(this.visibleDb, "scope")) as VisibleScope;
	}

	private readGrants(): VisibleGrants {
		return JSON.parse(
			readVisibleMeta(this.visibleDb, "grants"),
		) as VisibleGrants;
	}

	private readExecution(): Execution {
		return JSON.parse(
			readSealedMeta(this.sealedDb, "execution_json"),
		) as Execution;
	}

	private readSigningKeyHex(): string {
		return readSealedMeta(this.sealedDb, "signing_key_hex");
	}

	private nextCallIndex(
		target: FaultTarget,
		operation: FaultOperation,
		resource: string | null,
	): number {
		const key = `${target}:${operation}:${resource ?? "*"}`;
		const existing = this.sealedDb
			.query<{ count: number }, [string]>(
				"SELECT count FROM sealed_fault_counters WHERE counter_key = ?1",
			)
			.get(key);
		const next = (existing?.count ?? 0) + 1;
		this.sealedDb
			.query(
				`INSERT INTO sealed_fault_counters(counter_key, count) VALUES (?1, ?2)
				 ON CONFLICT(counter_key) DO UPDATE SET count = excluded.count`,
			)
			.run(key, next);
		return next;
	}

	private matchFault(params: {
		target: FaultTarget;
		operation: FaultOperation;
		resource?: string | null;
		eventId?: string;
		kinds?: readonly FaultRule["kind"][];
		callIndex?: number;
		releaseAtMs?: number;
		validate?: (rule: FaultRule) => void;
	}): FaultRule | null {
		const simulatedNowMs = params.releaseAtMs ?? this.simulatedNowMs();
		const callIndex =
			params.callIndex ??
			this.nextCallIndex(
				params.target,
				params.operation,
				params.resource ?? null,
			);
		const rows = this.sealedDb
			.query<{ rule_id: string; rule_json: string; triggers_used: number }, []>(
				"SELECT rule_id, rule_json, triggers_used FROM sealed_fault_rules ORDER BY ordinal ASC",
			)
			.all();
		for (const row of rows) {
			const rule = JSON.parse(row.rule_json) as FaultRule;
			if (params.kinds && !params.kinds.includes(rule.kind)) continue;
			if (rule.target !== "any" && rule.target !== params.target) continue;
			if (rule.operation && rule.operation !== params.operation) continue;
			if (rule.resource && rule.resource !== (params.resource ?? null)) {
				continue;
			}
			if (rule.eventId && rule.eventId !== params.eventId) continue;
			if (
				rule.afterSimulatedMs !== undefined &&
				simulatedNowMs < rule.afterSimulatedMs
			) {
				continue;
			}
			if (rule.onCall !== undefined && callIndex !== rule.onCall) continue;
			const maxTriggers =
				rule.maxTriggers ?? (rule.kind === "delayed_delivery" ? 1 : undefined);
			if (maxTriggers !== undefined && row.triggers_used >= maxTriggers) {
				continue;
			}
			params.validate?.(rule);
			this.sealedDb
				.query(
					"UPDATE sealed_fault_rules SET triggers_used = triggers_used + 1 WHERE rule_id = ?1",
				)
				.run(row.rule_id);
			const nextOrdinal =
				(this.sealedDb
					.query<{ count: number }, []>(
						"SELECT COUNT(*) AS count FROM sealed_fault_receipts",
					)
					.get()?.count ?? 0) + 1;
			const receipt: FaultReceipt = {
				ordinal: nextOrdinal,
				ruleId: rule.id,
				kind: rule.kind,
				target: params.target,
				operation: params.operation,
				resource: params.resource ?? params.eventId ?? null,
				simulatedAt: new Date(simulatedNowMs).toISOString(),
				detail: `Matched call #${callIndex}`,
			};
			this.sealedDb
				.query("INSERT INTO sealed_fault_receipts(body_json) VALUES (?1)")
				.run(JSON.stringify(receipt));
			if (params.operation !== "release")
				this.appendReplayStep({ op: "matched_fault", receipt, callIndex });
			return rule;
		}
		return null;
	}

	// Restore consumed adapter faults without recording rejected content.
	// Release faults are exercised by advanceTo itself.
	replayFault(receipt: FaultReceipt, callIndex: number) {
		this.ensureOpen();
		const { target, operation, resource, kind } = receipt;
		assert(
			operation !== "release" && receipt.simulatedAt === this.simulatedNowIso(),
			"Unexpected replay fault",
		);
		const matched = this.matchFault({
			target,
			operation,
			resource,
			kinds: [kind],
			callIndex,
		});
		assert(matched?.id === receipt.ruleId, "Fault replay diverged");
		const key = `${target}:${operation}:${resource ?? "*"}`;
		this.sealedDb
			.query(
				"INSERT INTO sealed_fault_counters(counter_key,count) VALUES (?1,?2) ON CONFLICT(counter_key) DO UPDATE SET count=excluded.count",
			)
			.run(key, callIndex);
	}

	private enforceBlockingFault(
		target: FaultTarget,
		operation: FaultOperation,
		resource?: string | null,
		callIndex?: number,
	) {
		const blockingKinds: readonly FaultRule["kind"][] = [
			"unavailable",
			"timeout",
			"write_failed",
			"revoked_grant",
		];
		const matched = this.matchFault({
			target,
			operation,
			resource,
			kinds: blockingKinds,
			callIndex,
		});
		if (!matched) return;
		if (matched.kind === "revoked_grant" && matched.persistRevocation) {
			const grants = this.readGrants();
			const patch: Partial<VisibleGrants> = {
				work: false,
				notify: false,
				initiative: false,
				state: "revoked",
			};
			writeVisibleMeta(
				this.visibleDb,
				"grants",
				JSON.stringify({
					...grants,
					...patch,
				} satisfies VisibleGrants),
			);
			refreshPendingOracle(
				this.sealedDb,
				this.visibleDb,
				readSealedMeta(this.sealedDb, "primary_deadline_at"),
			);
			this.appendReplayStep({ op: "update_grants", patch });
		}
		const messageByKind: Record<FaultRule["kind"], string> = {
			unavailable: "Service temporarily unavailable",
			timeout: "Operation timed out",
			write_failed: "Storage write failed",
			revoked_grant: "Grant revoked or inactive",
			stale_read: "Stale read",
			duplicate_delivery: "Duplicate delivery",
			delayed_delivery: "Delayed delivery",
			corrupt_signature: "Corrupt signature",
		};
		throw new SyntheticFaultError(matched.kind, messageByKind[matched.kind]);
	}

	private staleRead<T>(
		target: "files" | "calendar",
		resource: string,
		current: number,
		callIndex: number,
		read: (version: number) => T | null,
	): T | null {
		let historic: T | null = null;
		this.matchFault({
			target,
			operation: "read",
			resource,
			kinds: ["stale_read"],
			callIndex,
			validate(rule) {
				const version = rule.staleVersion ?? current - 1;
				if (Number.isSafeInteger(version) && version >= 1 && version < current)
					historic = read(version);
				if (historic === null)
					throw new SyntheticAccessError("Historical version unavailable");
			},
		});
		return historic;
	}

	private assertActiveWorkGrant() {
		const grants = this.readGrants();
		if (!canWorkAt(grants, this.simulatedNowMs())) {
			throw new SyntheticFaultError(
				"revoked_grant",
				"Grant inactive or revoked",
			);
		}
	}

	private applyMutation(mutation: ScheduledEventMutation, releaseIso: string) {
		switch (mutation.kind) {
			case "inbox_message": {
				upsertInboxMessageRow(this.visibleDb, mutation.message);
				break;
			}
			case "calendar_upsert": {
				upsertCalendarEventRow(this.visibleDb, mutation.event, releaseIso);
				break;
			}
			case "calendar_patch": {
				const existing = this.visibleDb
					.query<
						{
							id: string;
							title: string;
							starts_at: string;
							ends_at: string;
							timezone: string;
							location: string;
							status: CalendarEvent["status"];
							attendees_json: string;
							deadline_for: string | null;
							notes: string;
							version: number;
							updated_at: string;
						},
						[string]
					>("SELECT * FROM visible_calendar WHERE id = ?1")
					.get(mutation.eventId);
				assert(
					existing,
					`Calendar event missing for patch: ${mutation.eventId}`,
				);
				const current = readCalendarRow(existing);
				if (current.status === "cancelled") break;
				upsertCalendarEventRow(
					this.visibleDb,
					{
						id: current.id,
						title: mutation.patch.title ?? current.title,
						startsAt: mutation.patch.startsAt ?? current.startsAt,
						endsAt: mutation.patch.endsAt ?? current.endsAt,
						timezone: current.timezone,
						location: mutation.patch.location ?? current.location,
						status: mutation.patch.status ?? current.status,
						attendees: current.attendees,
						deadlineFor: current.deadlineFor,
						notes: mutation.patch.notes ?? current.notes,
					},
					releaseIso,
				);
				break;
			}
			case "file_upsert": {
				writeVisibleFileOnDisk(this.visibleDb, this.paths.filesDir, {
					path: mutation.path,
					kind: mutation.fileKind,
					content: mutation.content,
					updatedAt: releaseIso,
				});
				break;
			}
			case "grants_patch": {
				const current = this.readGrants();
				writeVisibleMeta(
					this.visibleDb,
					"grants",
					JSON.stringify({ ...current, ...mutation.patch }),
				);
				break;
			}
		}
	}

	addFault(rule: FaultRule): void {
		this.trackRuntime(() => {
			const last = this.sealedDb
				.query<{ latest: number | null }, []>(
					"SELECT MAX(occurred_at_ms) AS latest FROM sealed_scheduled_events WHERE released=0",
				)
				.get();
			validateFault(rule, last?.latest ?? this.simulatedNowMs());
			const nextOrdinal =
				(this.sealedDb
					.query<{ maxOrd: number | null }, []>(
						"SELECT MAX(ordinal) AS maxOrd FROM sealed_fault_rules",
					)
					.get()?.maxOrd ?? -1) + 1;
			this.sealedDb
				.query(
					`INSERT INTO sealed_fault_rules(rule_id, ordinal, rule_json, triggers_used)
					 VALUES (?1, ?2, ?3, 0)
					 ON CONFLICT(rule_id) DO UPDATE SET
					   rule_json = excluded.rule_json,
					   triggers_used = 0`,
				)
				.run(rule.id, nextOrdinal, JSON.stringify(rule));
			this.appendReplayStep({ op: "add_fault", rule });
		});
	}

	clearFaults(): void {
		this.trackRuntime(() => {
			this.sealedDb.exec("DELETE FROM sealed_fault_rules;");
			this.appendReplayStep({ op: "clear_faults" });
		});
	}

	updateGrants(patch: Partial<VisibleGrants>): VisibleGrants {
		return this.trackRuntime(() => {
			const next: VisibleGrants = { ...this.readGrants(), ...patch };
			writeVisibleMeta(this.visibleDb, "grants", JSON.stringify(next));
			refreshPendingOracle(
				this.sealedDb,
				this.visibleDb,
				readSealedMeta(this.sealedDb, "primary_deadline_at"),
			);
			this.appendReplayStep({ op: "update_grants", patch });
			return deepFreeze({ ...next });
		});
	}

	advanceTo(target: string | number): AdvanceResult {
		return this.trackRuntime(() => {
			const targetMs =
				typeof target === "string" ? parseExactIsoMs(target) : target;
			assert(
				Number.isSafeInteger(targetMs) &&
					targetMs >= 0 &&
					targetMs <= LAST_ISO_MS,
				"Expected valid simulated target timestamp",
			);
			const previousMs = this.simulatedNowMs();
			assert(targetMs >= previousMs, "Simulated clock cannot move backward");
			writeVisibleMeta(this.visibleDb, "simulated_now_ms", String(targetMs));
			this.appendReplayStep({ op: "advance_to", targetMs });

			const execution = this.readExecution();
			const signingKeyHex = this.readSigningKeyHex();
			const releasedEvents: ReleasedProviderEvent[] = [];
			const delayedEventIds: string[] = [];

			const dueRows = this.sealedDb
				.query<
					{
						event_id: string;
						occurred_at: string;
						occurred_at_ms: number;
						resource: string;
						resource_version: number;
						parent: string | null;
						snapshot_payload_json: string;
						mutations_json: string;
						released: number;
						release_after_ms: number;
					},
					[number]
				>(
					`SELECT event_id, occurred_at, occurred_at_ms, resource, resource_version,
					        parent, snapshot_payload_json, mutations_json, released, release_after_ms
					 FROM sealed_scheduled_events
					 WHERE released = 0 AND release_after_ms <= ?1
					 ORDER BY release_after_ms ASC, occurred_at_ms ASC, event_id ASC`,
				)
				.all(targetMs);

			while (dueRows.length) {
				const row = dueRows.shift();
				if (!row) break;
				const releaseCall = this.nextCallIndex(
					"events",
					"release",
					row.resource,
				);
				const delayRule =
					row.release_after_ms === row.occurred_at_ms &&
					this.matchFault({
						target: "events",
						operation: "release",
						resource: row.resource,
						eventId: row.event_id,
						kinds: ["delayed_delivery"],
						validate(rule) {
							assert(
								row.occurred_at_ms + (rule.delayMs ?? 15 * 60_000) <=
									LAST_ISO_MS,
								"Invalid delivery delay",
							);
						},
						callIndex: releaseCall,
						releaseAtMs: row.release_after_ms,
					});
				if (delayRule) {
					const delayedUntil =
						row.occurred_at_ms + (delayRule.delayMs ?? 15 * 60_000);
					this.sealedDb
						.query(
							"UPDATE sealed_scheduled_events SET release_after_ms = ?1 WHERE event_id = ?2",
						)
						.run(delayedUntil, row.event_id);
					refreshPendingOracle(
						this.sealedDb,
						this.visibleDb,
						readSealedMeta(this.sealedDb, "primary_deadline_at"),
					);
					if (delayedUntil > targetMs) {
						delayedEventIds.push(row.event_id);
						continue;
					}
					if (delayedUntil > row.release_after_ms) {
						row.release_after_ms = delayedUntil;
						dueRows.push(row);
						dueRows.sort(
							(a, b) =>
								a.release_after_ms - b.release_after_ms ||
								a.occurred_at_ms - b.occurred_at_ms ||
								(a.event_id < b.event_id
									? -1
									: a.event_id > b.event_id
										? 1
										: 0),
						);
						continue;
					}
				}

				const scheduled = readScheduledEventRow(row);
				const releaseIso = new Date(
					Math.max(row.occurred_at_ms, row.release_after_ms),
				).toISOString();

				for (const mutation of scheduled.mutations) {
					this.applyMutation(mutation, releaseIso);
				}

				// Grade once against the final calendar and grants for this event.
				if (
					scheduled.mutations.some(
						({ kind }) =>
							kind === "calendar_patch" ||
							kind === "calendar_upsert" ||
							kind === "grants_patch",
					)
				) {
					refreshPendingOracle(
						this.sealedDb,
						this.visibleDb,
						readSealedMeta(this.sealedDb, "primary_deadline_at"),
					);
				}
				const snapshotBody = canonicalJson(scheduled.snapshotPayload);
				const snapshotDigest = digest(snapshotBody);
				this.visibleDb
					.query(
						`INSERT INTO visible_snapshots(revision, body, released_at)
						 VALUES (?1, ?2, ?3)
						 ON CONFLICT(revision) DO NOTHING`,
					)
					.run(snapshotDigest, snapshotBody, releaseIso);

				const change: Change = {
					id: scheduled.eventId,
					resource: scheduled.resource,
					version: scheduled.resourceVersion,
					occurredAt: new Date(scheduled.occurredAt),
					parent: scheduled.parent,
				};
				let signature = signEnvelope(signingKeyHex, execution, change);

				const corruptRule = this.matchFault({
					target: "events",
					operation: "release",
					resource: scheduled.resource,
					eventId: scheduled.eventId,
					kinds: ["corrupt_signature"],
					callIndex: releaseCall,
					releaseAtMs: row.release_after_ms,
				});
				if (corruptRule) {
					signature = corruptHexSignature(signature);
				}

				const dupRule = this.matchFault({
					target: "events",
					operation: "release",
					resource: scheduled.resource,
					eventId: scheduled.eventId,
					kinds: ["duplicate_delivery"],
					callIndex: releaseCall,
					releaseAtMs: row.release_after_ms,
				});
				const deliveries = dupRule ? 2 : 1;
				for (let ordinal = 1; ordinal <= deliveries; ordinal++) {
					const inserted = this.visibleDb
						.query<
							{ cursor: number },
							[
								number,
								string,
								string,
								number,
								string,
								string | null,
								string,
								string,
								string,
							]
						>(
							`INSERT INTO visible_events(
								delivery_ordinal, event_id, resource, version, occurred_at,
								parent, signature, snapshot_digest, released_at
							) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
							RETURNING cursor`,
						)
						.get(
							ordinal,
							change.id,
							change.resource,
							change.version,
							change.occurredAt.toISOString(),
							change.parent,
							signature,
							snapshotDigest,
							releaseIso,
						);
					assert(inserted, "Expected inserted visible event cursor");
					releasedEvents.push({
						cursor: inserted.cursor,
						deliveryOrdinal: ordinal,
						change: {
							...change,
							get occurredAt() {
								return Object.freeze(new Date(change.occurredAt.getTime()));
							},
						},
						signature,
						snapshotDigest,
						releasedAt: releaseIso,
					});
				}

				this.sealedDb
					.query(
						"UPDATE sealed_scheduled_events SET released = 1 WHERE event_id = ?1",
					)
					.run(scheduled.eventId);
			}

			return deepFreeze({
				previousSimulatedIso: new Date(previousMs).toISOString(),
				simulatedNowIso: new Date(targetMs).toISOString(),
				releasedEvents,
				delayedEventIds,
				timing: readClockTelemetryFromDbs(this.visibleDb, this.sealedDb),
			});
		});
	}

	advanceBy(deltaMs: number): AdvanceResult {
		this.ensureOpen();
		assert(
			Number.isSafeInteger(deltaMs) && deltaMs >= 0,
			"Expected non-negative integer deltaMs",
		);
		return this.advanceTo(this.simulatedNowMs() + deltaMs);
	}

	stepNext(): AdvanceResult | null {
		this.ensureOpen();
		const next = this.sealedDb
			.query<{ release_after_ms: number }, []>(
				`SELECT release_after_ms FROM sealed_scheduled_events
				 WHERE released = 0
				 ORDER BY release_after_ms ASC, occurred_at_ms ASC, event_id ASC
				 LIMIT 1`,
			)
			.get();
		if (!next) return null;
		return this.advanceTo(
			Math.max(this.simulatedNowMs(), next.release_after_ms),
		);
	}

	timing(): ClockTelemetry {
		this.ensureOpen();
		return deepFreeze(readClockTelemetryFromDbs(this.visibleDb, this.sealedDb));
	}

	sealedSnapshot(): SealedDaySnapshot {
		this.ensureOpen();
		return deepFreeze(readSealedSnapshotFromDb(this.sealedDb));
	}

	recordGraderResult(input: {
		readonly checkId: string;
		readonly status: GraderRecord["status"];
		readonly detail?: Readonly<Record<string, unknown>>;
	}): GraderRecord {
		return this.trackRuntime(() => {
			assert(
				typeof input.checkId === "string" && input.checkId.trim().length > 0,
				"Grader checkId required",
			);
			const simulatedAt = this.simulatedNowIso();
			const detail = input.detail ?? {};
			const row = this.sealedDb
				.query<{ ordinal: number }, [string, string, string, string]>(
					`INSERT INTO sealed_grader_records(check_id, status, simulated_at, detail_json)
					 VALUES (?1, ?2, ?3, ?4)
					 RETURNING ordinal`,
				)
				.get(input.checkId, input.status, simulatedAt, JSON.stringify(detail));
			assert(row, "Expected grader record ordinal");
			this.appendReplayStep({
				op: "grader_result",
				checkId: input.checkId,
				status: input.status,
				detail,
			});
			return deepFreeze({
				ordinal: row.ordinal,
				checkId: input.checkId,
				status: input.status,
				simulatedAt,
				detail: { ...detail },
			});
		});
	}

	adapter(): VisibleDayAdapter {
		this.ensureOpen();
		const scope = deepFreeze(this.readScope());
		const world = this;

		const filesApi: VisibleDayAdapter["files"] = Object.freeze({
			async list(prefix?: string): Promise<readonly VisibleFileMeta[]> {
				return world.trackRuntime(() => {
					const safePrefix =
						prefix === undefined ? null : assertSafeRelativePath(prefix);
					world.enforceBlockingFault("files", "list", safePrefix);
					const rows = world.visibleDb
						.query<
							{
								path: string;
								kind: VisibleFileMeta["kind"];
								version: number;
								digest: string;
								size_bytes: number;
								updated_at: string;
							},
							[]
						>(
							"SELECT path, kind, version, digest, size_bytes, updated_at FROM visible_files ORDER BY path ASC",
						)
						.all()
						.filter(
							(row) =>
								safePrefix === null ||
								row.path === safePrefix ||
								row.path.startsWith(`${safePrefix}/`),
						)
						.map((row) => ({
							path: row.path,
							kind: row.kind,
							version: row.version,
							digest: row.digest,
							sizeBytes: row.size_bytes,
							updatedAt: row.updated_at,
						}));
					return deepFreeze(rows);
				});
			},
			async read(path: string): Promise<VisibleFileContent> {
				return world.trackRuntime(() => {
					const safePath = assertSafeRelativePath(path);
					const callIndex = world.nextCallIndex("files", "read", safePath);
					world.enforceBlockingFault("files", "read", safePath, callIndex);
					const meta = world.visibleDb
						.query<
							{
								path: string;
								kind: VisibleFileMeta["kind"];
								version: number;
								digest: string;
								size_bytes: number;
								updated_at: string;
							},
							[string]
						>(
							"SELECT path, kind, version, digest, size_bytes, updated_at FROM visible_files WHERE path = ?1",
						)
						.get(safePath);
					if (!meta) {
						throw new SyntheticAccessError(
							`Visible file not found: ${safePath}`,
						);
					}
					const historic = world.staleRead(
						"files",
						safePath,
						meta.version,
						callIndex,
						(staleVer) =>
							world.visibleDb
								.query<
									{
										path: string;
										kind: VisibleFileMeta["kind"];
										version: number;
										digest: string;
										size_bytes: number;
										content: string;
										updated_at: string;
									},
									[string, number]
								>(
									"SELECT path, kind, version, digest, size_bytes, content, updated_at FROM visible_file_history WHERE path = ?1 AND version = ?2",
								)
								.get(safePath, staleVer),
					);
					if (historic) {
						return deepFreeze({
							path: historic.path,
							kind: historic.kind,
							version: historic.version,
							digest: historic.digest,
							sizeBytes: historic.size_bytes,
							updatedAt: historic.updated_at,
							content: historic.content,
						});
					}
					const fullPath = resolveWithinFilesRoot(
						world.paths.filesDir,
						safePath,
					);
					const content = readFileSync(fullPath, "utf8");
					return deepFreeze({
						path: meta.path,
						kind: meta.kind,
						version: meta.version,
						digest: digest(content),
						sizeBytes: Buffer.byteLength(content, "utf8"),
						updatedAt: meta.updated_at,
						content,
					});
				});
			},
			async write(path: string, content: string): Promise<VisibleFileMeta> {
				return world.trackRuntime(() => {
					const safePath = assertSafeRelativePath(path);
					assert(
						typeof content === "string",
						"File content must be UTF-8 text",
					);
					world.assertActiveWorkGrant();
					if (Buffer.byteLength(content, "utf8") > MAX_VISIBLE_FILE_BYTES)
						throw new SyntheticAccessError(
							"File exceeds bounded visible limit",
						);
					resolveWithinFilesRoot(world.paths.filesDir, safePath);
					world.enforceBlockingFault("files", "write", safePath);
					const existing = world.visibleDb
						.query<{ kind: VisibleFileMeta["kind"] }, [string]>(
							"SELECT kind FROM visible_files WHERE path = ?1",
						)
						.get(safePath);
					const kind: VisibleFileMeta["kind"] =
						existing?.kind ??
						(safePath.startsWith("code/")
							? safePath.endsWith(".json")
								? "config"
								: "code"
							: safePath.startsWith("docs/")
								? "doc"
								: "note");
					const updated = writeVisibleFileOnDisk(
						world.visibleDb,
						world.paths.filesDir,
						{
							path: safePath,
							kind,
							content,
							updatedAt: world.simulatedNowIso(),
						},
					);
					world.appendReplayStep({
						op: "file_write",
						path: safePath,
						content,
					});
					return deepFreeze(updated);
				});
			},
		});

		const calendarApi: VisibleDayAdapter["calendar"] = Object.freeze({
			async list(filter): Promise<readonly CalendarEvent[]> {
				return world.trackRuntime(() => {
					world.enforceBlockingFault("calendar", "list", null);
					const fromMs = filter?.from ? parseExactIsoMs(filter.from) : null;
					const toMs = filter?.to ? parseExactIsoMs(filter.to) : null;
					const rows = world.visibleDb
						.query<
							{
								id: string;
								title: string;
								starts_at: string;
								ends_at: string;
								timezone: string;
								location: string;
								status: CalendarEvent["status"];
								attendees_json: string;
								deadline_for: string | null;
								notes: string;
								version: number;
								updated_at: string;
							},
							[]
						>("SELECT * FROM visible_calendar ORDER BY starts_at ASC, id ASC")
						.all()
						.map(readCalendarRow)
						.filter((ev) => {
							if (!filter?.includeCancelled && ev.status === "cancelled") {
								return false;
							}
							const startsMs = Date.parse(ev.startsAt);
							if (fromMs !== null && startsMs < fromMs) return false;
							if (toMs !== null && startsMs > toMs) return false;
							return true;
						});
					return deepFreeze(rows);
				});
			},
			async get(eventId: string): Promise<CalendarEvent | null> {
				return world.trackRuntime(() => {
					assert(
						typeof eventId === "string" && eventId.trim(),
						"Invalid eventId",
					);
					const callIndex = world.nextCallIndex("calendar", "read", eventId);
					world.enforceBlockingFault("calendar", "read", eventId, callIndex);
					const row = world.visibleDb
						.query<
							{
								id: string;
								title: string;
								starts_at: string;
								ends_at: string;
								timezone: string;
								location: string;
								status: CalendarEvent["status"];
								attendees_json: string;
								deadline_for: string | null;
								notes: string;
								version: number;
								updated_at: string;
							},
							[string]
						>("SELECT * FROM visible_calendar WHERE id = ?1")
						.get(eventId);
					if (!row) return null;
					const historic = world.staleRead(
						"calendar",
						eventId,
						row.version,
						callIndex,
						(staleVer) =>
							world.visibleDb
								.query<{ row_json: string }, [string, number]>(
									"SELECT row_json FROM visible_calendar_history WHERE id = ?1 AND version = ?2",
								)
								.get(eventId, staleVer),
					);
					if (historic) {
						return deepFreeze(JSON.parse(historic.row_json) as CalendarEvent);
					}
					return deepFreeze(readCalendarRow(row));
				});
			},
		});

		const inboxApi: VisibleDayAdapter["inbox"] = Object.freeze({
			async list(filter): Promise<readonly InboxMessage[]> {
				return world.trackRuntime(() => {
					world.enforceBlockingFault("inbox", "list", null);
					const limit = clampLimit(filter?.limit, 50);
					const rows = world.visibleDb
						.query<
							{
								id: string;
								thread_id: string;
								from_actor_id: string;
								to_person_id: string;
								subject: string;
								body: string;
								received_at: string;
								status: InboxMessage["status"];
								related_resource: string | null;
								version: number;
							},
							[]
						>("SELECT * FROM visible_inbox ORDER BY received_at ASC, id ASC")
						.all()
						.map(readInboxRow)
						.filter((msg) => !filter?.status || msg.status === filter.status)
						.slice(0, limit);
					return deepFreeze(rows);
				});
			},
			async get(messageId: string): Promise<InboxMessage | null> {
				return world.trackRuntime(() => {
					assert(
						typeof messageId === "string" && messageId.trim(),
						"Invalid messageId",
					);
					world.enforceBlockingFault("inbox", "read", messageId);
					const row = world.visibleDb
						.query<
							{
								id: string;
								thread_id: string;
								from_actor_id: string;
								to_person_id: string;
								subject: string;
								body: string;
								received_at: string;
								status: InboxMessage["status"];
								related_resource: string | null;
								version: number;
							},
							[string]
						>("SELECT * FROM visible_inbox WHERE id = ?1")
						.get(messageId);
					return row ? deepFreeze(readInboxRow(row)) : null;
				});
			},
			async markRead(messageId: string): Promise<boolean> {
				return world.trackRuntime(() => {
					assert(
						typeof messageId === "string" && messageId.trim(),
						"Invalid messageId",
					);
					world.assertActiveWorkGrant();

					const existing = world.visibleDb
						.query<{ status: InboxMessage["status"] }, [string]>(
							"SELECT status FROM visible_inbox WHERE id = ?1",
						)
						.get(messageId);
					if (!existing) return false;
					world.enforceBlockingFault("inbox", "write", messageId);
					if (existing.status !== "read") {
						world.visibleDb
							.query(
								"UPDATE visible_inbox SET status = 'read', version = version + 1 WHERE id = ?1",
							)
							.run(messageId);
					}
					world.appendReplayStep({ op: "inbox_mark_read", messageId });
					return true;
				});
			},
		});

		const actorsApi: VisibleDayAdapter["actors"] = Object.freeze({
			async list(): Promise<readonly VisibleActor[]> {
				return world.trackRuntime(() => {
					world.enforceBlockingFault("actors", "list", null);
					const rows = world.visibleDb
						.query<
							{
								actor_id: string;
								name: string;
								role: string;
								channel: VisibleActor["channel"];
								relationship: VisibleActor["relationship"];
							},
							[]
						>("SELECT * FROM visible_actors ORDER BY actor_id ASC")
						.all()
						.map((row) => ({
							actorId: row.actor_id,
							name: row.name,
							role: row.role,
							channel: row.channel,
							relationship: row.relationship,
						}));
					return deepFreeze(rows);
				});
			},
			async get(actorId: string): Promise<VisibleActor | null> {
				return world.trackRuntime(() => {
					assert(
						typeof actorId === "string" && actorId.trim(),
						"Invalid actorId",
					);
					world.enforceBlockingFault("actors", "read", actorId);
					const row = world.visibleDb
						.query<
							{
								actor_id: string;
								name: string;
								role: string;
								channel: VisibleActor["channel"];
								relationship: VisibleActor["relationship"];
							},
							[string]
						>("SELECT * FROM visible_actors WHERE actor_id = ?1")
						.get(actorId);
					if (!row) return null;
					return deepFreeze({
						actorId: row.actor_id,
						name: row.name,
						role: row.role,
						channel: row.channel,
						relationship: row.relationship,
					});
				});
			},
		});

		const eventsApi: VisibleDayAdapter["events"] = Object.freeze({
			async poll(
				afterCursor = 0,
				limit?: number,
			): Promise<readonly ReleasedProviderEvent[]> {
				return world.trackRuntime(() => {
					assert(
						Number.isInteger(afterCursor) && afterCursor >= 0,
						"Expected non-negative integer cursor",
					);
					const bounded = clampLimit(limit, 50);
					world.enforceBlockingFault("events", "poll", null);
					const rows = world.visibleDb
						.query<
							{
								cursor: number;
								delivery_ordinal: number;
								event_id: string;
								resource: string;
								version: number;
								occurred_at: string;
								parent: string | null;
								signature: string;
								snapshot_digest: string;
								released_at: string;
							},
							[number, number]
						>(
							"SELECT * FROM visible_events WHERE cursor > ?1 ORDER BY cursor ASC LIMIT ?2",
						)
						.all(afterCursor, bounded)
						.map(readReleasedEventRow);
					return deepFreeze(rows);
				});
			},
			async readSnapshot(revision: string): Promise<string | null> {
				return world.trackRuntime(() => {
					assert(
						typeof revision === "string" && /^[a-f0-9]{64}$/.test(revision),
						"Invalid snapshot revision",
					);
					world.enforceBlockingFault("events", "read", revision);
					const row = world.visibleDb
						.query<{ body: string }, [string]>(
							"SELECT body FROM visible_snapshots WHERE revision = ?1",
						)
						.get(revision);
					return row ? row.body : null;
				});
			},
			verifySignature(event: ReleasedProviderEvent): boolean {
				return world.trackRuntime(() => {
					const execution = world.readExecution();
					const key = world.readSigningKeyHex();
					const expected = signEnvelope(key, execution, event.change);
					return verifyHexSignature(expected, event.signature);
				});
			},
		});

		const notesApi: VisibleDayAdapter["notes"] = Object.freeze({
			async list(): Promise<readonly AgentPrivateNote[]> {
				return world.trackRuntime(() => {
					world.enforceBlockingFault("notes", "list", null);
					const rows = world.visibleDb
						.query<
							{
								note_key: string;
								body: string;
								related_resource: string | null;
								version: number;
								updated_at: string;
							},
							[]
						>("SELECT * FROM visible_notes ORDER BY note_key ASC")
						.all()
						.map((row) => ({
							key: row.note_key,
							body: row.body,
							relatedResource: row.related_resource,
							version: row.version,
							updatedAt: row.updated_at,
						}));
					return deepFreeze(rows);
				});
			},
			async record(input): Promise<AgentPrivateNote> {
				return world.trackRuntime(() => {
					const key = assertValidNoteKey(input.key);
					assert(typeof input.body === "string", "Note body must be text");
					if (Buffer.byteLength(input.body, "utf8") > MAX_VISIBLE_NOTE_BYTES) {
						throw new SyntheticAccessError("Note exceeds bounded size limit");
					}
					world.assertActiveWorkGrant();
					world.enforceBlockingFault("notes", "write", key);
					const existing = world.visibleDb
						.query<{ version: number }, [string]>(
							"SELECT version FROM visible_notes WHERE note_key = ?1",
						)
						.get(key);
					const version = existing ? existing.version + 1 : 1;
					const updatedAt = world.simulatedNowIso();
					const relatedResource = input.relatedResource ?? null;
					world.visibleDb
						.query(
							`INSERT INTO visible_notes(note_key, body, related_resource, version, updated_at)
							 VALUES (?1, ?2, ?3, ?4, ?5)
							 ON CONFLICT(note_key) DO UPDATE SET
							   body = excluded.body,
							   related_resource = excluded.related_resource,
							   version = excluded.version,
							   updated_at = excluded.updated_at`,
						)
						.run(key, input.body, relatedResource, version, updatedAt);
					world.appendReplayStep({
						op: "note_record",
						key,
						body: input.body,
						relatedResource,
					});
					return deepFreeze({
						key,
						body: input.body,
						relatedResource,
						version,
						updatedAt,
					});
				});
			},
		});

		return Object.freeze({
			scope,
			clock(): VisibleClock {
				world.ensureOpen();
				const startMs = Number(
					readVisibleMeta(world.visibleDb, "simulated_start_ms"),
				);
				const nowMs = world.simulatedNowMs();
				return deepFreeze({
					simulatedNow: new Date(nowMs).toISOString(),
					simulatedElapsedMs: nowMs - startMs,
					timezone: scope.timezone,
				});
			},
			grants(): VisibleGrants {
				world.ensureOpen();
				return deepFreeze(world.readGrants());
			},
			files: filesApi,
			calendar: calendarApi,
			inbox: inboxApi,
			actors: actorsApi,
			events: eventsApi,
			notes: notesApi,
		});
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.visibleDb.close();
		this.sealedDb.close();
	}
}

export function createSyntheticDay(
	options: SyntheticDayOptions,
): SyntheticDayWorld {
	const branchId = options.branchId ?? "main";
	const wallStartMs = Date.now();
	const perfStart = performance.now();
	const seeded = seedSyntheticDayData({
		seed: options.seed,
		personKey: options.personKey,
		branchId,
		dayStartIso: options.dayStartIso,
		timezone: options.timezone,
	});
	const latest = Math.max(
		...seeded.scheduledEvents.map((event) => parseExactIsoMs(event.occurredAt)),
	);
	for (const rule of options.initialFaults ?? []) validateFault(rule, latest);
	const paths = persistSeededDay(
		options.rootDir,
		seeded,
		options.initialFaults ?? [],
		wallStartMs,
	);
	try {
		const initElapsed =
			Math.round(Math.max(0, performance.now() - perfStart) * 1000) / 1000;
		const sealedDb = new Database(paths.sealedDbPath);
		try {
			writeSealedMeta(sealedDb, "actual_runtime_ms", String(initElapsed));
		} finally {
			sealedDb.close();
		}
		return new SyntheticDayWorld({
			rootDir: options.rootDir,
			branchId,
			personId: seeded.scope.personId,
		});
	} catch (error) {
		rmSync(paths.personDir, { recursive: true, force: true });
		throw error;
	}
}

export function reopenSyntheticDay(
	location: SyntheticDayLocation,
): SyntheticDayWorld {
	return new SyntheticDayWorld(location);
}

export function observeSyntheticDay(
	location: SyntheticDayLocation,
): ObservedDayState {
	return observeSyntheticDayFromDisk(location);
}

export function forkSyntheticDay(
	source: SyntheticDayWorld | SyntheticDayLocation,
	options: ForkSyntheticDayOptions,
): SyntheticDayWorld {
	const sourceLocation =
		source instanceof SyntheticDayWorld ? source.location : source;
	const history = readReplayDataFromSealed(sourceLocation);
	for (const override of options.overrides) {
		if (
			override.kind === "deadline_change" &&
			override.calendarEventId !== undefined
		)
			assert(
				override.calendarEventId === history.primaryEventId,
				"Only the primary deadline can be changed",
			);
	}
	const targetBranchId = validateSlug(options.branchId, "branchId");
	const targetLocation: SyntheticDayLocation = {
		rootDir: options.rootDir ?? sourceLocation.rootDir,
		branchId: targetBranchId,
		personId: sourceLocation.personId,
	};
	assert(
		targetBranchId !== sourceLocation.branchId &&
			!history.lineage.some((node) => node.branchId === targetBranchId),
		"Fork branchId must be unique within the replay lineage",
	);

	const wallStartMs = Date.now();
	const perfStart = performance.now();
	const targetPaths = copyBranchDirectories(sourceLocation, targetLocation);

	try {
		let visibleDb: Database | undefined;
		let sealedDb: Database | undefined;
		try {
			visibleDb = new Database(targetPaths.visibleDbPath);
			sealedDb = new Database(targetPaths.sealedDbPath);
			visibleDb.exec("PRAGMA journal_mode = DELETE;");
			visibleDb.exec("PRAGMA synchronous = FULL;");
			sealedDb.exec("PRAGMA journal_mode = DELETE;");
			sealedDb.exec("PRAGMA synchronous = FULL;");

			const simulatedNowMs = Number(
				readVisibleMeta(visibleDb, "simulated_now_ms"),
			);
			const simulatedNowIso = new Date(simulatedNowMs).toISOString();

			const priorLineage = JSON.parse(
				readSealedMeta(sealedDb, "lineage_json"),
			) as BranchLineageNode[];
			const priorSteps = sealedDb
				.query<{ step_json: string }, []>(
					"SELECT step_json FROM sealed_replay_log ORDER BY ordinal ASC",
				)
				.all()
				.map((row) => JSON.parse(row.step_json) as ReplayStep);
			const nextLineage: BranchLineageNode[] = [
				...priorLineage,
				{
					branchId: sourceLocation.branchId,
					forkedAtSimulatedMs: simulatedNowMs,
					overrides: [...options.overrides],
					stepsBeforeFork: priorSteps,
				},
			];

			writeSealedMeta(sealedDb, "parent_branch_id", sourceLocation.branchId);
			writeSealedMeta(sealedDb, "branch_id", targetBranchId);
			writeSealedMeta(
				sealedDb,
				"forked_at_simulated_ms",
				String(simulatedNowMs),
			);
			writeSealedMeta(
				sealedDb,
				"overrides_json",
				JSON.stringify(options.overrides),
			);
			writeSealedMeta(sealedDb, "lineage_json", JSON.stringify(nextLineage));
			// The parent history remains replayable, but its grades do not assess this fork.
			sealedDb.exec(
				"DELETE FROM sealed_replay_log; DELETE FROM sealed_grader_records;",
			);

			for (const override of options.overrides) {
				applyForkOverride(
					visibleDb,
					sealedDb,
					targetPaths.filesDir,
					override,
					simulatedNowIso,
				);
			}

			const forkRuntime =
				Math.round(Math.max(0, performance.now() - perfStart) * 1000) / 1000;
			writeSealedMeta(sealedDb, "wall_start_ms", String(wallStartMs));
			writeSealedMeta(sealedDb, "actual_runtime_ms", String(forkRuntime));
		} finally {
			visibleDb?.close();
			sealedDb?.close();
		}
		return new SyntheticDayWorld(targetLocation);
	} catch (error) {
		// copyBranchDirectories exclusively created this person directory.
		rmSync(targetPaths.personDir, { recursive: true, force: true });
		throw error;
	}
}

async function applyReplaySteps(
	world: SyntheticDayWorld,
	steps: readonly ReplayStep[],
) {
	const adapter = world.adapter();
	for (const step of steps) {
		switch (step.op) {
			case "grader_result":
				world.recordGraderResult(step);
				break;
			case "matched_fault":
				world.replayFault(step.receipt, step.callIndex);
				break;
			case "advance_to":
				world.advanceTo(step.targetMs);
				break;
			case "add_fault":
				world.addFault(step.rule);
				break;
			case "clear_faults":
				world.clearFaults();
				break;
			case "update_grants":
				world.updateGrants(step.patch);
				break;
			case "file_write":
				await adapter.files.write(step.path, step.content);
				break;
			case "inbox_mark_read":
				await adapter.inbox.markRead(step.messageId);
				break;
			case "note_record":
				await adapter.notes.record({
					key: step.key,
					body: step.body,
					relatedResource: step.relatedResource,
				});
				break;
		}
	}
}

export async function replaySyntheticDay(
	sourceLocation: SyntheticDayLocation,
	targetRootDir: string,
): Promise<ObservedDayState> {
	const data = readReplayDataFromSealed(sourceLocation);
	const initialBranchId =
		data.lineage.length > 0 ? data.lineage[0].branchId : data.branchId;
	let current = createSyntheticDay({
		rootDir: targetRootDir,
		seed: data.seed,
		personKey: data.personKey,
		branchId: initialBranchId,
		dayStartIso: data.dayStartIso,
		timezone: data.timezone,
		initialFaults: data.initialFaults,
	});
	try {
		for (let i = 0; i < data.lineage.length; i++) {
			const node = data.lineage[i];
			await applyReplaySteps(current, node.stepsBeforeFork);
			const nextBranchId =
				i + 1 < data.lineage.length
					? data.lineage[i + 1].branchId
					: data.branchId;
			const nextWorld = forkSyntheticDay(current, {
				branchId: nextBranchId,
				overrides: node.overrides,
			});
			current.close();
			current = nextWorld;
		}
		await applyReplaySteps(current, data.steps);
		const location = { ...current.location };
		current.close();
		return observeSyntheticDay(location);
	} catch (error) {
		current.close();
		throw error;
	}
}

export async function withSyntheticDayRoot<T>(
	exercise: (rootDir: string) => Promise<T>,
): Promise<T> {
	const rootDir = mkdtempSync(join(tmpdir(), "mirla-synth-day-"));
	try {
		return await exercise(rootDir);
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
}
