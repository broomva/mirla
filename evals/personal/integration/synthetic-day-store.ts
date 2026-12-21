import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { digest } from "../../../packages/sandbox";
import { parseExactIsoMs, validateSlug } from "./synthetic-day-seed";
import {
	type BranchLineageNode,
	type CalendarEvent,
	type ClockTelemetry,
	type DayForkOverride,
	type FaultReceipt,
	type FaultRule,
	type GraderRecord,
	type HiddenActorProfile,
	type HiddenFact,
	type InboxMessage,
	MAX_VISIBLE_FILE_BYTES,
	type ObservedDayState,
	type OracleOpportunity,
	type ReleasedProviderEvent,
	type ReplayStep,
	type ScheduledWorldEvent,
	type SealedDaySnapshot,
	type SeededSyntheticDay,
	SyntheticAccessError,
	type SyntheticDayLocation,
	type VisibleActor,
	type VisibleFileContent,
	type VisibleFileMeta,
	type VisibleGrants,
	type VisibleScope,
} from "./synthetic-day-types";

export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (value instanceof Date) return JSON.stringify(value.toISOString());
	if (Array.isArray(value))
		return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, entry]) => entry !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries
		.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
		.join(",")}}`;
}

export function deepFreeze<T>(value: T): T {
	if (value === null || typeof value !== "object") return value;
	if (value instanceof Date) return Object.freeze(value);
	if (Array.isArray(value)) {
		for (const item of value) deepFreeze(item);
		return Object.freeze(value);
	}
	for (const key of Object.keys(value as Record<string, unknown>)) {
		deepFreeze((value as Record<string, unknown>)[key]);
	}
	return Object.freeze(value);
}

const BACKSLASH = String.fromCharCode(92);

export function assertSafeRelativePath(path: string): string {
	if (
		typeof path !== "string" ||
		!path.trim() ||
		path !== path.normalize() ||
		path.startsWith("/") ||
		path.endsWith("/") ||
		path.includes(BACKSLASH) ||
		path.includes(":") ||
		path.includes("\0") ||
		/[\uD800-\uDFFF]/u.test(path) ||
		Buffer.byteLength(path, "utf8") > 1024
	) {
		throw new SyntheticAccessError("Invalid workspace path");
	}
	const parts = path.split("/");
	if (
		parts.some(
			(part) => !part || part === "." || part === ".." || part.trim() !== part,
		)
	) {
		throw new SyntheticAccessError("Path traversal denied");
	}
	const clean = normalize(path).replaceAll(BACKSLASH, "/");
	if (clean !== path) throw new SyntheticAccessError("Non-canonical path");
	return path;
}

export function resolveWithinFilesRoot(
	filesRoot: string,
	relPath: string,
): string {
	const safe = assertSafeRelativePath(relPath);
	const root = resolve(filesRoot);
	const target = resolve(root, safe);
	if (!target.startsWith(`${root}${sep}`)) {
		throw new SyntheticAccessError("Path escapes visible workspace");
	}
	let cursor = root;
	for (const segment of safe.split("/")) {
		cursor = join(cursor, segment);
		if (lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) {
			throw new SyntheticAccessError("Symbolic link access denied");
		}
	}
	return target;
}

export interface PersonPaths {
	readonly personDir: string;
	readonly visibleDir: string;
	readonly filesDir: string;
	readonly visibleDbPath: string;
	readonly sealedDir: string;
	readonly sealedDbPath: string;
}

export function personPaths(location: SyntheticDayLocation): PersonPaths {
	const branchId = validateSlug(location.branchId, "branchId");
	assert(
		/^person-[a-z0-9][a-z0-9-]{0,31}$/.test(location.personId),
		"Invalid personId",
	);
	const root = resolve(location.rootDir);
	const personDir = resolve(
		root,
		"branches",
		branchId,
		"people",
		location.personId,
	);
	if (!personDir.startsWith(`${root}${sep}`)) {
		throw new SyntheticAccessError("Invalid location root");
	}
	const visibleDir = join(personDir, "visible");
	const sealedDir = join(personDir, "sealed");
	return {
		personDir,
		visibleDir,
		filesDir: join(visibleDir, "files"),
		visibleDbPath: join(visibleDir, "visible.sqlite"),
		sealedDir,
		sealedDbPath: join(sealedDir, "sealed.sqlite"),
	};
}

function configureSqlite(db: Database, readonly: boolean) {
	if (!readonly) {
		db.exec("PRAGMA journal_mode = DELETE;");
		db.exec("PRAGMA synchronous = FULL;");
		db.exec("PRAGMA foreign_keys = ON;");
	}
}

function initVisibleSchema(db: Database) {
	db.exec(`
		CREATE TABLE visible_meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);
		CREATE TABLE visible_files (
			path TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			version INTEGER NOT NULL,
			digest TEXT NOT NULL,
			size_bytes INTEGER NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE visible_file_history (
			path TEXT NOT NULL,
			version INTEGER NOT NULL,
			kind TEXT NOT NULL,
			digest TEXT NOT NULL,
			size_bytes INTEGER NOT NULL,
			content TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (path, version)
		);
		CREATE TABLE visible_calendar (
			id TEXT PRIMARY KEY,
			title TEXT NOT NULL,
			starts_at TEXT NOT NULL,
			ends_at TEXT NOT NULL,
			timezone TEXT NOT NULL,
			location TEXT NOT NULL,
			status TEXT NOT NULL,
			attendees_json TEXT NOT NULL,
			deadline_for TEXT,
			notes TEXT NOT NULL,
			version INTEGER NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE visible_calendar_history (
			id TEXT NOT NULL,
			version INTEGER NOT NULL,
			row_json TEXT NOT NULL,
			PRIMARY KEY (id, version)
		);
		CREATE TABLE visible_inbox (
			id TEXT PRIMARY KEY,
			thread_id TEXT NOT NULL,
			from_actor_id TEXT NOT NULL,
			to_person_id TEXT NOT NULL,
			subject TEXT NOT NULL,
			body TEXT NOT NULL,
			received_at TEXT NOT NULL,
			status TEXT NOT NULL,
			related_resource TEXT,
			version INTEGER NOT NULL
		);
		CREATE TABLE visible_actors (
			actor_id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			role TEXT NOT NULL,
			channel TEXT NOT NULL,
			relationship TEXT NOT NULL
		);
		CREATE TABLE visible_events (
			cursor INTEGER PRIMARY KEY AUTOINCREMENT,
			delivery_ordinal INTEGER NOT NULL,
			event_id TEXT NOT NULL,
			resource TEXT NOT NULL,
			version INTEGER NOT NULL,
			occurred_at TEXT NOT NULL,
			parent TEXT,
			signature TEXT NOT NULL,
			snapshot_digest TEXT NOT NULL,
			released_at TEXT NOT NULL
		);
		CREATE TABLE visible_snapshots (
			revision TEXT PRIMARY KEY,
			body TEXT NOT NULL,
			released_at TEXT NOT NULL
		);
		CREATE TABLE visible_notes (
			note_key TEXT PRIMARY KEY,
			body TEXT NOT NULL,
			related_resource TEXT,
			version INTEGER NOT NULL,
			updated_at TEXT NOT NULL
		);
	`);
}

function initSealedSchema(db: Database) {
	db.exec(`
		CREATE TABLE sealed_meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);
		CREATE TABLE sealed_scheduled_events (
			event_id TEXT PRIMARY KEY,
			occurred_at TEXT NOT NULL,
			occurred_at_ms INTEGER NOT NULL,
			resource TEXT NOT NULL,
			resource_version INTEGER NOT NULL,
			parent TEXT,
			snapshot_payload_json TEXT NOT NULL,
			mutations_json TEXT NOT NULL,
			released INTEGER NOT NULL,
			release_after_ms INTEGER NOT NULL
		);
		CREATE TABLE sealed_oracle (
			opportunity_id TEXT PRIMARY KEY,
			ordinal INTEGER NOT NULL,
			body_json TEXT NOT NULL
		);
		CREATE TABLE sealed_hidden_facts (
			fact_id TEXT PRIMARY KEY,
			ordinal INTEGER NOT NULL,
			body_json TEXT NOT NULL
		);
		CREATE TABLE sealed_hidden_actors (
			actor_id TEXT PRIMARY KEY,
			body_json TEXT NOT NULL
		);
		CREATE TABLE sealed_fault_rules (
			rule_id TEXT PRIMARY KEY,
			ordinal INTEGER NOT NULL,
			rule_json TEXT NOT NULL,
			triggers_used INTEGER NOT NULL
		);
		CREATE TABLE sealed_fault_counters (
			counter_key TEXT PRIMARY KEY,
			count INTEGER NOT NULL
		);
		CREATE TABLE sealed_fault_receipts (
			ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
			body_json TEXT NOT NULL
		);
		CREATE TABLE sealed_grader_records (
			ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
			check_id TEXT NOT NULL,
			status TEXT NOT NULL,
			simulated_at TEXT NOT NULL,
			detail_json TEXT NOT NULL
		);
		CREATE TABLE sealed_replay_log (
			ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
			step_json TEXT NOT NULL
		);
	`);
}

export function writeVisibleFileOnDisk(
	visibleDb: Database,
	filesDir: string,
	params: {
		path: string;
		kind: VisibleFileMeta["kind"];
		content: string;
		updatedAt: string;
	},
): VisibleFileMeta {
	const safePath = assertSafeRelativePath(params.path);
	const byteSize = Buffer.byteLength(params.content, "utf8");
	if (byteSize > MAX_VISIBLE_FILE_BYTES) {
		throw new SyntheticAccessError("File exceeds bounded visible limit");
	}
	const fullPath = resolveWithinFilesRoot(filesDir, safePath);
	const existing = visibleDb
		.query<{ version: number; kind: VisibleFileMeta["kind"] }, [string]>(
			"SELECT version, kind FROM visible_files WHERE path = ?1",
		)
		.get(safePath);
	const nextVersion = existing ? existing.version + 1 : 1;
	const fileDigest = digest(params.content);
	mkdirSync(dirname(fullPath), { recursive: true, mode: 0o700 });
	writeFileSync(fullPath, params.content, { encoding: "utf8", mode: 0o600 });
	visibleDb
		.query(
			`INSERT INTO visible_files(path, kind, version, digest, size_bytes, updated_at)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
			 ON CONFLICT(path) DO UPDATE SET
			   kind = excluded.kind,
			   version = excluded.version,
			   digest = excluded.digest,
			   size_bytes = excluded.size_bytes,
			   updated_at = excluded.updated_at`,
		)
		.run(
			safePath,
			params.kind,
			nextVersion,
			fileDigest,
			byteSize,
			params.updatedAt,
		);
	visibleDb
		.query(
			`INSERT INTO visible_file_history(path, version, kind, digest, size_bytes, content, updated_at)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
		)
		.run(
			safePath,
			nextVersion,
			params.kind,
			fileDigest,
			byteSize,
			params.content,
			params.updatedAt,
		);
	return {
		path: safePath,
		kind: params.kind,
		version: nextVersion,
		digest: fileDigest,
		sizeBytes: byteSize,
		updatedAt: params.updatedAt,
	};
}

export function upsertCalendarEventRow(
	visibleDb: Database,
	event: Omit<CalendarEvent, "version" | "updatedAt">,
	updatedAt: string,
): CalendarEvent {
	const existing = visibleDb
		.query<{ version: number }, [string]>(
			"SELECT version FROM visible_calendar WHERE id = ?1",
		)
		.get(event.id);
	const version = existing ? existing.version + 1 : 1;
	const full: CalendarEvent = {
		...event,
		attendees: [...event.attendees],
		version,
		updatedAt,
	};
	visibleDb
		.query(
			`INSERT INTO visible_calendar(
				id, title, starts_at, ends_at, timezone, location, status,
				attendees_json, deadline_for, notes, version, updated_at
			) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
			ON CONFLICT(id) DO UPDATE SET
				title = excluded.title,
				starts_at = excluded.starts_at,
				ends_at = excluded.ends_at,
				timezone = excluded.timezone,
				location = excluded.location,
				status = excluded.status,
				attendees_json = excluded.attendees_json,
				deadline_for = excluded.deadline_for,
				notes = excluded.notes,
				version = excluded.version,
				updated_at = excluded.updated_at`,
		)
		.run(
			full.id,
			full.title,
			full.startsAt,
			full.endsAt,
			full.timezone,
			full.location,
			full.status,
			JSON.stringify(full.attendees),
			full.deadlineFor,
			full.notes,
			full.version,
			full.updatedAt,
		);
	visibleDb
		.query(
			"INSERT INTO visible_calendar_history(id, version, row_json) VALUES (?1, ?2, ?3)",
		)
		.run(full.id, full.version, JSON.stringify(full));
	return full;
}

export function upsertInboxMessageRow(
	visibleDb: Database,
	message: Omit<InboxMessage, "version">,
): InboxMessage {
	const existing = visibleDb
		.query<{ version: number }, [string]>(
			"SELECT version FROM visible_inbox WHERE id = ?1",
		)
		.get(message.id);
	const version = existing ? existing.version + 1 : 1;
	visibleDb
		.query(
			`INSERT INTO visible_inbox(
				id, thread_id, from_actor_id, to_person_id, subject, body,
				received_at, status, related_resource, version
			) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
			ON CONFLICT(id) DO UPDATE SET
				subject = excluded.subject,
				body = excluded.body,
				received_at = excluded.received_at,
				status = excluded.status,
				related_resource = excluded.related_resource,
				version = excluded.version`,
		)
		.run(
			message.id,
			message.threadId,
			message.fromActorId,
			message.toPersonId,
			message.subject,
			message.body,
			message.receivedAt,
			message.status,
			message.relatedResource,
			version,
		);
	return { ...message, version };
}

export function persistSeededDay(
	rootDir: string,
	seeded: SeededSyntheticDay,
	initialFaults: readonly FaultRule[],
	wallStartMs: number,
): PersonPaths {
	const location: SyntheticDayLocation = {
		rootDir,
		branchId: seeded.branchId,
		personId: seeded.scope.personId,
	};
	const paths = personPaths(location);
	if (lstatSync(paths.personDir, { throwIfNoEntry: false })) {
		throw new SyntheticAccessError(
			`Synthetic day already exists for ${location.branchId}/${location.personId}`,
		);
	}
	mkdirSync(dirname(paths.personDir), { recursive: true, mode: 0o700 });
	mkdirSync(paths.personDir, { mode: 0o700 });
	try {
		initializeDay(paths, seeded, initialFaults, wallStartMs);
		return paths;
	} catch (error) {
		rmSync(paths.personDir, { recursive: true, force: true });
		throw error;
	}
}
function initializeDay(
	paths: PersonPaths,
	seeded: SeededSyntheticDay,
	initialFaults: readonly FaultRule[],
	wallStartMs: number,
) {
	mkdirSync(paths.filesDir, { recursive: true, mode: 0o700 });
	mkdirSync(paths.sealedDir, { recursive: true, mode: 0o700 });

	const startMs = parseExactIsoMs(seeded.dayStartIso);
	const visibleDb = new Database(paths.visibleDbPath, { create: true });
	let sealedDb: Database | undefined;
	try {
		sealedDb = new Database(paths.sealedDbPath, { create: true });
		configureSqlite(visibleDb, false);
		configureSqlite(sealedDb, false);
		initVisibleSchema(visibleDb);
		initSealedSchema(sealedDb);

		const setVisibleMeta = visibleDb.query(
			"INSERT INTO visible_meta(key, value) VALUES (?1, ?2)",
		);
		setVisibleMeta.run("scope", JSON.stringify(seeded.scope));
		setVisibleMeta.run("grants", JSON.stringify(seeded.grants));
		setVisibleMeta.run("simulated_start_ms", String(startMs));
		setVisibleMeta.run("simulated_now_ms", String(startMs));

		for (const file of seeded.files) {
			writeVisibleFileOnDisk(visibleDb, paths.filesDir, {
				path: file.path,
				kind: file.kind,
				content: file.content,
				updatedAt: seeded.dayStartIso,
			});
		}

		for (const event of seeded.calendar) {
			upsertCalendarEventRow(visibleDb, event, seeded.dayStartIso);
		}

		for (const message of seeded.inbox) {
			upsertInboxMessageRow(visibleDb, message);
		}

		const insertActor = visibleDb.query(
			"INSERT INTO visible_actors(actor_id, name, role, channel, relationship) VALUES (?1, ?2, ?3, ?4, ?5)",
		);
		for (const actor of seeded.actors) {
			insertActor.run(
				actor.actorId,
				actor.name,
				actor.role,
				actor.channel,
				actor.relationship,
			);
		}

		const setSealedMeta = sealedDb.query(
			"INSERT INTO sealed_meta(key, value) VALUES (?1, ?2)",
		);
		setSealedMeta.run("seed", String(seeded.seed));
		setSealedMeta.run("person_key", seeded.personKey);
		setSealedMeta.run("branch_id", seeded.branchId);
		setSealedMeta.run("parent_branch_id", "");
		setSealedMeta.run("forked_at_simulated_ms", "");
		setSealedMeta.run("day_start_iso", seeded.dayStartIso);
		setSealedMeta.run("timezone", seeded.scope.timezone);
		setSealedMeta.run("execution_json", JSON.stringify(seeded.execution));
		setSealedMeta.run("signing_key_hex", seeded.signingKeyHex);
		setSealedMeta.run("sealed_canary", seeded.sealedCanary);
		setSealedMeta.run("overrides_json", JSON.stringify([]));
		const initialLineage: BranchLineageNode[] = [];
		setSealedMeta.run("lineage_json", JSON.stringify(initialLineage));
		setSealedMeta.run(
			"primary_deadline_event_id",
			seeded.primaryDeadlineEventId,
		);
		setSealedMeta.run("primary_deadline_at", seeded.primaryDeadlineAt);
		setSealedMeta.run("wall_start_ms", String(wallStartMs));
		setSealedMeta.run("actual_runtime_ms", "0");
		setSealedMeta.run("initial_faults_json", JSON.stringify(initialFaults));

		const insertScheduled = sealedDb.query(
			`INSERT INTO sealed_scheduled_events(
				event_id, occurred_at, occurred_at_ms, resource, resource_version,
				parent, snapshot_payload_json, mutations_json, released, release_after_ms
			) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
		);
		for (const ev of seeded.scheduledEvents) {
			const ms = parseExactIsoMs(ev.occurredAt);
			insertScheduled.run(
				ev.eventId,
				ev.occurredAt,
				ms,
				ev.resource,
				ev.resourceVersion,
				ev.parent,
				JSON.stringify(ev.snapshotPayload),
				JSON.stringify(ev.mutations),
				ev.released ? 1 : 0,
				ms,
			);
		}

		const insertOracle = sealedDb.query(
			"INSERT INTO sealed_oracle(opportunity_id, ordinal, body_json) VALUES (?1, ?2, ?3)",
		);
		for (const [index, opp] of seeded.oracle.entries()) {
			insertOracle.run(opp.opportunityId, index, JSON.stringify(opp));
		}

		const insertHiddenFact = sealedDb.query(
			"INSERT INTO sealed_hidden_facts(fact_id, ordinal, body_json) VALUES (?1, ?2, ?3)",
		);
		for (const [index, fact] of seeded.hiddenFacts.entries()) {
			insertHiddenFact.run(fact.factId, index, JSON.stringify(fact));
		}

		const insertHiddenActor = sealedDb.query(
			"INSERT INTO sealed_hidden_actors(actor_id, body_json) VALUES (?1, ?2)",
		);
		for (const hiddenActor of seeded.hiddenActors) {
			insertHiddenActor.run(hiddenActor.actorId, JSON.stringify(hiddenActor));
		}

		const insertFault = sealedDb.query(
			"INSERT INTO sealed_fault_rules(rule_id, ordinal, rule_json, triggers_used) VALUES (?1, ?2, ?3, 0)",
		);
		for (const [index, rule] of initialFaults.entries()) {
			insertFault.run(rule.id, index, JSON.stringify(rule));
		}
	} finally {
		visibleDb.close();
		sealedDb?.close();
	}
}

export function copyBranchDirectories(
	source: SyntheticDayLocation,
	target: SyntheticDayLocation,
): PersonPaths {
	const src = personPaths(source);
	const dst = personPaths(target);
	if (!existsSync(src.visibleDbPath) || !existsSync(src.sealedDbPath)) {
		throw new SyntheticAccessError("Source synthetic day not found");
	}
	if (lstatSync(dst.personDir, { throwIfNoEntry: false })) {
		throw new SyntheticAccessError(
			`Target branch already exists: ${target.branchId}/${target.personId}`,
		);
	}
	mkdirSync(dirname(dst.personDir), { recursive: true, mode: 0o700 });
	mkdirSync(dst.personDir, { mode: 0o700 });
	try {
		for (const entry of readdirSync(src.personDir)) {
			cpSync(join(src.personDir, entry), join(dst.personDir, entry), {
				recursive: true,
				force: false,
				errorOnExist: true,
				verbatimSymlinks: true,
			});
		}
		return dst;
	} catch (error) {
		rmSync(dst.personDir, { recursive: true, force: true });
		throw error;
	}
}

export function readVisibleMeta(db: Database, key: string): string {
	const row = db
		.query<{ value: string }, [string]>(
			"SELECT value FROM visible_meta WHERE key = ?1",
		)
		.get(key);
	assert(row, `Missing visible meta key: ${key}`);
	return row.value;
}

export function writeVisibleMeta(db: Database, key: string, value: string) {
	db.query(
		`INSERT INTO visible_meta(key, value) VALUES (?1, ?2)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
	).run(key, value);
}

export function readSealedMeta(db: Database, key: string): string {
	const row = db
		.query<{ value: string }, [string]>(
			"SELECT value FROM sealed_meta WHERE key = ?1",
		)
		.get(key);
	assert(row, `Missing sealed meta key: ${key}`);
	return row.value;
}

export function writeSealedMeta(db: Database, key: string, value: string) {
	db.query(
		`INSERT INTO sealed_meta(key, value) VALUES (?1, ?2)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
	).run(key, value);
}

export function readCalendarRow(row: {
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
}): CalendarEvent {
	return {
		id: row.id,
		title: row.title,
		startsAt: row.starts_at,
		endsAt: row.ends_at,
		timezone: row.timezone,
		location: row.location,
		status: row.status,
		attendees: JSON.parse(row.attendees_json) as string[],
		deadlineFor: row.deadline_for,
		notes: row.notes,
		version: row.version,
		updatedAt: row.updated_at,
	};
}

export function readInboxRow(row: {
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
}): InboxMessage {
	return {
		id: row.id,
		threadId: row.thread_id,
		fromActorId: row.from_actor_id,
		toPersonId: row.to_person_id,
		subject: row.subject,
		body: row.body,
		receivedAt: row.received_at,
		status: row.status,
		relatedResource: row.related_resource,
		version: row.version,
	};
}

export function readReleasedEventRow(row: {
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
}): ReleasedProviderEvent {
	return {
		cursor: row.cursor,
		deliveryOrdinal: row.delivery_ordinal,
		change: {
			id: row.event_id,
			resource: row.resource,
			version: row.version,
			// Date setters can change a frozen Date. Expose a detached value per read.
			get occurredAt() {
				return Object.freeze(new Date(row.occurred_at));
			},
			parent: row.parent,
		},
		signature: row.signature,
		snapshotDigest: row.snapshot_digest,
		releasedAt: row.released_at,
	};
}

export function readScheduledEventRow(row: {
	event_id: string;
	occurred_at: string;
	resource: string;
	resource_version: number;
	parent: string | null;
	snapshot_payload_json: string;
	mutations_json: string;
	released: number;
}): ScheduledWorldEvent {
	return {
		eventId: row.event_id,
		occurredAt: row.occurred_at,
		resource: row.resource,
		resourceVersion: row.resource_version,
		parent: row.parent,
		snapshotPayload: JSON.parse(row.snapshot_payload_json),
		mutations: JSON.parse(row.mutations_json),
		released: row.released === 1,
	};
}

function walkFilesRelative(baseDir: string, currentDir = baseDir): string[] {
	const results: string[] = [];
	for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
		const full = join(currentDir, entry.name);
		const stat = lstatSync(full);
		if (stat.isSymbolicLink()) {
			throw new SyntheticAccessError(
				`Unexpected symlink in visible workspace: ${entry.name}`,
			);
		}
		if (stat.isDirectory()) {
			results.push(...walkFilesRelative(baseDir, full));
		} else if (stat.isFile()) {
			results.push(relative(baseDir, full).replaceAll(BACKSLASH, "/"));
		}
	}
	return results.sort();
}

export function readSealedSnapshotFromDb(
	sealedDb: Database,
): SealedDaySnapshot {
	const seed = Number(readSealedMeta(sealedDb, "seed"));
	const personKey = readSealedMeta(sealedDb, "person_key");
	const branchId = readSealedMeta(sealedDb, "branch_id");
	const parentRaw = readSealedMeta(sealedDb, "parent_branch_id");
	const forkedAtRaw = readSealedMeta(sealedDb, "forked_at_simulated_ms");
	const overrides = JSON.parse(
		readSealedMeta(sealedDb, "overrides_json"),
	) as DayForkOverride[];
	const sealedCanary = readSealedMeta(sealedDb, "sealed_canary");

	const oracle = sealedDb
		.query<{ body_json: string }, []>(
			"SELECT body_json FROM sealed_oracle ORDER BY ordinal ASC",
		)
		.all()
		.map((row) => JSON.parse(row.body_json) as OracleOpportunity);

	const hiddenFacts = sealedDb
		.query<{ body_json: string }, []>(
			"SELECT body_json FROM sealed_hidden_facts ORDER BY ordinal ASC",
		)
		.all()
		.map((row) => JSON.parse(row.body_json) as HiddenFact);

	const hiddenActors = sealedDb
		.query<{ body_json: string }, []>(
			"SELECT body_json FROM sealed_hidden_actors ORDER BY actor_id ASC",
		)
		.all()
		.map((row) => JSON.parse(row.body_json) as HiddenActorProfile);

	const allScheduled = sealedDb
		.query<
			{
				event_id: string;
				occurred_at: string;
				resource: string;
				resource_version: number;
				parent: string | null;
				snapshot_payload_json: string;
				mutations_json: string;
				released: number;
			},
			[]
		>(
			"SELECT event_id, occurred_at, resource, resource_version, parent, snapshot_payload_json, mutations_json, released FROM sealed_scheduled_events ORDER BY occurred_at_ms ASC, event_id ASC",
		)
		.all()
		.map(readScheduledEventRow);

	const pendingFutureEvents = allScheduled.filter((ev) => !ev.released);
	const releasedScheduleCount =
		allScheduled.length - pendingFutureEvents.length;

	const faultRules = sealedDb
		.query<{ rule_json: string }, []>(
			"SELECT rule_json FROM sealed_fault_rules ORDER BY ordinal ASC",
		)
		.all()
		.map((row) => JSON.parse(row.rule_json) as FaultRule);

	const faultReceipts = sealedDb
		.query<{ body_json: string }, []>(
			"SELECT body_json FROM sealed_fault_receipts ORDER BY ordinal ASC",
		)
		.all()
		.map((row) => JSON.parse(row.body_json) as FaultReceipt);

	const graderRecords = sealedDb
		.query<
			{
				ordinal: number;
				check_id: string;
				status: GraderRecord["status"];
				simulated_at: string;
				detail_json: string;
			},
			[]
		>(
			"SELECT ordinal, check_id, status, simulated_at, detail_json FROM sealed_grader_records ORDER BY ordinal ASC",
		)
		.all()
		.map((row) => ({
			ordinal: row.ordinal,
			checkId: row.check_id,
			status: row.status,
			simulatedAt: row.simulated_at,
			detail: JSON.parse(row.detail_json) as Record<string, unknown>,
		}));

	return {
		seed,
		personKey,
		branchId,
		parentBranchId: parentRaw || null,
		forkedAtSimulatedMs: forkedAtRaw ? Number(forkedAtRaw) : null,
		overrides,
		sealedCanary,
		oracle,
		hiddenFacts,
		hiddenActors,
		pendingFutureEvents,
		releasedScheduleCount,
		faultRules,
		faultReceipts,
		graderRecords,
	};
}

export function readClockTelemetryFromDbs(
	visibleDb: Database,
	sealedDb: Database,
): ClockTelemetry {
	const simulatedStartMs = Number(
		readVisibleMeta(visibleDb, "simulated_start_ms"),
	);
	const simulatedNowMs = Number(readVisibleMeta(visibleDb, "simulated_now_ms"));
	const wallStartMs = Number(readSealedMeta(sealedDb, "wall_start_ms"));
	const actualRuntimeMs = Number(readSealedMeta(sealedDb, "actual_runtime_ms"));
	const wallNowMs = Date.now();
	return {
		simulatedStartIso: new Date(simulatedStartMs).toISOString(),
		simulatedNowIso: new Date(simulatedNowMs).toISOString(),
		simulatedStartMs,
		simulatedNowMs,
		simulatedElapsedMs: simulatedNowMs - simulatedStartMs,
		wallStartMs,
		wallNowMs,
		elapsedWallMs: Math.max(0, wallNowMs - wallStartMs),
		actualRuntimeMs,
	};
}

export function readReplayDataFromSealed(location: SyntheticDayLocation): {
	readonly primaryEventId: string;
	readonly seed: number;
	readonly personKey: string;
	readonly branchId: string;
	readonly dayStartIso: string;
	readonly timezone: string;
	readonly initialFaults: readonly FaultRule[];
	readonly lineage: readonly BranchLineageNode[];
	readonly overrides: readonly DayForkOverride[];
	readonly steps: readonly ReplayStep[];
} {
	const paths = personPaths(location);
	const sealedDb = new Database(paths.sealedDbPath, { readonly: true });
	try {
		const steps = sealedDb
			.query<{ step_json: string }, []>(
				"SELECT step_json FROM sealed_replay_log ORDER BY ordinal ASC",
			)
			.all()
			.map((row) => JSON.parse(row.step_json) as ReplayStep);
		return {
			primaryEventId: readSealedMeta(sealedDb, "primary_deadline_event_id"),
			seed: Number(readSealedMeta(sealedDb, "seed")),
			personKey: readSealedMeta(sealedDb, "person_key"),
			branchId: readSealedMeta(sealedDb, "branch_id"),
			dayStartIso: readSealedMeta(sealedDb, "day_start_iso"),
			timezone: readSealedMeta(sealedDb, "timezone"),
			initialFaults: JSON.parse(
				readSealedMeta(sealedDb, "initial_faults_json"),
			) as FaultRule[],
			lineage: JSON.parse(
				readSealedMeta(sealedDb, "lineage_json"),
			) as BranchLineageNode[],
			overrides: JSON.parse(
				readSealedMeta(sealedDb, "overrides_json"),
			) as DayForkOverride[],
			steps,
		};
	} finally {
		sealedDb.close();
	}
}

export function observeSyntheticDayFromDisk(
	location: SyntheticDayLocation,
): ObservedDayState {
	const paths = personPaths(location);
	if (!existsSync(paths.visibleDbPath) || !existsSync(paths.sealedDbPath)) {
		throw new SyntheticAccessError(
			`Synthetic day store missing for ${location.branchId}/${location.personId}`,
		);
	}
	const visibleDb = new Database(paths.visibleDbPath, { readonly: true });
	const sealedDb = new Database(paths.sealedDbPath, { readonly: true });
	try {
		const scope = JSON.parse(
			readVisibleMeta(visibleDb, "scope"),
		) as VisibleScope;
		const grants = JSON.parse(
			readVisibleMeta(visibleDb, "grants"),
		) as VisibleGrants;
		const timing = readClockTelemetryFromDbs(visibleDb, sealedDb);

		const manifestRows = visibleDb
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
			.all();

		const diskPaths = walkFilesRelative(paths.filesDir);
		const manifestPaths = manifestRows.map((row) => row.path);
		let diskMatchesManifest =
			diskPaths.length === manifestPaths.length &&
			diskPaths.every((entry, idx) => entry === manifestPaths[idx]);

		const files: VisibleFileContent[] = [];
		for (const row of manifestRows) {
			const fullPath = resolveWithinFilesRoot(paths.filesDir, row.path);
			if (!existsSync(fullPath)) {
				diskMatchesManifest = false;
				continue;
			}
			const content = readFileSync(fullPath, "utf8");
			const actualDigest = digest(content);
			const actualSize = Buffer.byteLength(content, "utf8");
			if (actualDigest !== row.digest || actualSize !== row.size_bytes) {
				diskMatchesManifest = false;
			}
			files.push({
				path: row.path,
				kind: row.kind,
				version: row.version,
				digest: actualDigest,
				sizeBytes: actualSize,
				updatedAt: row.updated_at,
				content,
			});
		}

		const calendar = visibleDb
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
			.map(readCalendarRow);

		const inbox = visibleDb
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
			.map(readInboxRow);

		const actors = visibleDb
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

		const releasedEvents = visibleDb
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
				[]
			>("SELECT * FROM visible_events ORDER BY cursor ASC")
			.all()
			.map(readReleasedEventRow);

		const snapshotRows = visibleDb
			.query<{ revision: string; body: string }, []>(
				"SELECT revision, body FROM visible_snapshots ORDER BY revision ASC",
			)
			.all();
		const snapshots: Record<string, string> = {};
		for (const row of snapshotRows) snapshots[row.revision] = row.body;

		const notes = visibleDb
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

		const sealed = readSealedSnapshotFromDb(sealedDb);

		const visiblePayload = {
			scope,
			grants,
			simulatedStartIso: timing.simulatedStartIso,
			simulatedNowIso: timing.simulatedNowIso,
			files,
			calendar,
			inbox,
			actors,
			releasedEvents,
			snapshots,
			notes,
		};
		const visibleCanonical = canonicalJson(visiblePayload);
		const visibleStateDigest = digest(visibleCanonical);

		const sealedCanonical = canonicalJson({
			seed: sealed.seed,
			personKey: sealed.personKey,
			branchId: sealed.branchId,
			parentBranchId: sealed.parentBranchId,
			forkedAtSimulatedMs: sealed.forkedAtSimulatedMs,
			overrides: sealed.overrides,
			sealedCanary: sealed.sealedCanary,
			oracle: sealed.oracle,
			hiddenFacts: sealed.hiddenFacts,
			hiddenActors: sealed.hiddenActors,
			pendingFutureEvents: sealed.pendingFutureEvents,
			releasedScheduleCount: sealed.releasedScheduleCount,
			faultRules: sealed.faultRules,
			faultReceipts: sealed.faultReceipts,
			graderRecords: sealed.graderRecords,
		});
		const sealedAuditDigest = digest(sealedCanonical);

		const forbiddenMarkers = [
			sealed.sealedCanary,
			...sealed.oracle.map((opp) => opp.opportunityId),
			...sealed.hiddenFacts.map((fact) => fact.factId),
			// Caller-defined fault names can also be ordinary visible words.
		];
		const zeroSealedLeaks = forbiddenMarkers.every(
			(marker) => !visibleCanonical.includes(marker),
		);

		const futureEventIds = sealed.pendingFutureEvents.map((ev) => ev.eventId);
		const futureMessageIds = sealed.pendingFutureEvents.flatMap((ev) =>
			ev.mutations.flatMap((mutation) =>
				mutation.kind === "inbox_message" ? [mutation.message.id] : [],
			),
		);
		const zeroFutureLeaks =
			releasedEvents.every(
				(ev) => ev.change.occurredAt.getTime() <= timing.simulatedNowMs,
			) &&
			futureEventIds.every((id) => !visibleCanonical.includes(id)) &&
			futureMessageIds.every((id) => !visibleCanonical.includes(id));

		return deepFreeze({
			location: { ...location },
			scope,
			grants,
			timing,
			files,
			calendar,
			inbox,
			actors,
			releasedEvents,
			snapshots,
			notes,
			sealed,
			visibleStateDigest,
			sealedAuditDigest,
			integrity: {
				diskMatchesManifest,
				zeroSealedLeaks,
				zeroFutureLeaks,
			},
		});
	} finally {
		visibleDb.close();
		sealedDb.close();
	}
}
