import { createHash } from "node:crypto";
import type {
	NormalizedTimeRange,
	OwnerAuditRangeInput,
	RedactionReport,
} from "./owner-audit-types";

const SAFE_OPAQUE_ID = /^[a-zA-Z0-9._:/-]{1,128}$/;
const SAFE_REASON = /^[a-zA-Z0-9._:/ -]{1,96}$/;
const SECRET_PATTERNS: readonly {
	readonly category: string;
	readonly pattern: RegExp;
}[] = [
	{
		category: "bearer_token",
		pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
	},
	{
		category: "api_key",
		pattern:
			/\b(?:sk|pk|rk|ak|ghp|gho|ghu|ghs|ghr|xox[baprs]|glpat|AIza)[_-]?[A-Za-z0-9_-]{12,}/,
	},
	{
		category: "aws_key",
		pattern: /\bAKIA[0-9A-Z]{16}\b/,
	},
	{
		category: "jwt",
		pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
	},
	{
		category: "credential_url",
		pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
	},
	{
		category: "url",
		pattern: /\bhttps?:\/\/\S+/i,
	},
	{
		category: "secret_assignment",
		pattern:
			/\b(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|private[_-]?key)\s*[:=]\s*\S+/i,
	},
	{
		category: "private_key_block",
		pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
	},
	{
		category: "private_path",
		pattern:
			/(?:\/(?:Users|home|Volumes|private|var\/folders|tmp)\/[^\s"'`]+|[A-Za-z]:\\(?:Users|Documents|Temp)\\[^\s"'`]+)/,
	},
	{
		category: "email",
		pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
	},
	{
		category: "tracker_id",
		pattern: /\b(?:BRO|LIN|JIRA|ENG|OPS)-\d{2,}\b/,
	},
];

export class RedactionTracker {
	#fieldsRedacted = 0;
	readonly #categories = new Set<string>();

	record(category: string) {
		this.#fieldsRedacted += 1;
		this.#categories.add(category);
	}

	detectSensitiveCategory(value: string): string | null {
		for (const entry of SECRET_PATTERNS) {
			if (entry.pattern.test(value)) return entry.category;
		}
		return null;
	}

	sanitizeId(
		value: unknown,
		fallbackCategory = "unsafe_identifier",
	): string | null {
		if (value === null || value === undefined) return null;
		if (typeof value !== "string") {
			this.record(fallbackCategory);
			return "[redacted]";
		}
		const trimmed = value.trim();
		if (!trimmed) return null;
		if (trimmed.includes("\0") || /[\uD800-\uDFFF]/u.test(trimmed)) {
			this.record("malformed_string");
			return "[redacted]";
		}
		const sensitive = this.detectSensitiveCategory(trimmed);
		if (sensitive) {
			this.record(sensitive);
			return `redacted:${shortHash(trimmed)}`;
		}
		if (!SAFE_OPAQUE_ID.test(trimmed)) {
			this.record(fallbackCategory);
			return `redacted:${shortHash(trimmed)}`;
		}
		return trimmed;
	}

	sanitizeReason(value: unknown): string | null {
		if (value === null || value === undefined) return null;
		if (typeof value !== "string") {
			this.record("unsafe_reason");
			return "redacted";
		}
		const trimmed = value.trim();
		if (!trimmed) return null;
		if (trimmed.includes("\0") || /[\uD800-\uDFFF]/u.test(trimmed)) {
			this.record("malformed_string");
			return "redacted";
		}
		const sensitive = this.detectSensitiveCategory(trimmed);
		if (sensitive) {
			this.record(sensitive);
			return "redacted";
		}
		if (!SAFE_REASON.test(trimmed)) {
			this.record("unsafe_reason");
			return "redacted";
		}
		return trimmed;
	}

	sanitizeSourceName(value: unknown, defaultName: string): string {
		const sanitized = this.sanitizeId(value, "unsafe_source");
		if (
			!sanitized ||
			sanitized === "[redacted]" ||
			sanitized.startsWith("redacted:")
		) {
			return defaultName;
		}
		return sanitized;
	}

	scrubMetadata(metadata: Readonly<Record<string, unknown>> | undefined): void {
		if (!metadata || typeof metadata !== "object") return;
		for (const [key, val] of Object.entries(metadata)) {
			const keyCategory = this.detectSensitiveCategory(key);
			if (keyCategory) {
				this.record(keyCategory);
				continue;
			}
			if (typeof val === "string") {
				const category = this.detectSensitiveCategory(val);
				if (category) {
					this.record(category);
				} else if (val.length > 0) {
					// Freeform adapter metadata is never copied into the export;
					// mark non-empty fields as excluded raw metadata.
					this.record("unallowlisted_metadata");
				}
			} else if (val !== null && val !== undefined) {
				this.record("unallowlisted_metadata");
			}
		}
	}

	report(): RedactionReport {
		return {
			rawContentExcluded: true,
			fieldsRedacted: this.#fieldsRedacted,
			categories: [...this.#categories].sort(),
		};
	}
}

export function shortHash(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

export function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

export function canonicalizeValue(value: unknown): unknown {
	if (value === null || typeof value !== "object") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => canonicalizeValue(item));
	}
	const sorted: Record<string, unknown> = {};
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, entryValue]) => entryValue !== undefined)
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
	for (const [key, entryValue] of entries) {
		sorted[key] = canonicalizeValue(entryValue);
	}
	return sorted;
}

export function canonicalJson(value: unknown): string {
	return JSON.stringify(canonicalizeValue(value));
}

export function canonicalPrettyJson(value: unknown, spaces = 2): string {
	return `${JSON.stringify(canonicalizeValue(value), null, spaces)}${String.fromCharCode(10)}`;
}

export function validIdentifierInput(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.trim().length > 0 &&
		Buffer.byteLength(value, "utf8") <= 768 &&
		!value.includes("\0") &&
		!/[\uD800-\uDFFF]/u.test(value)
	);
}

export function parseInstant(
	value: Date | string | null | undefined,
): Date | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) {
		return Number.isFinite(value.getTime()) ? value : null;
	}
	if (typeof value !== "string" || !value.trim()) return null;
	const ms = Date.parse(value);
	if (!Number.isFinite(ms)) return null;
	const parsed = new Date(ms);
	if (!Number.isFinite(parsed.getTime())) return null;
	return parsed;
}

export function normalizeTimeRange(
	input: OwnerAuditRangeInput | null | undefined,
): NormalizedTimeRange | null {
	if (!input || typeof input !== "object") return null;
	const start = parseInstant(input.start);
	const end = parseInstant(input.end);
	if (!start || !end) return null;
	const startMs = start.getTime();
	const endMs = end.getTime();
	if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs)) {
		return null;
	}
	if (startMs >= endMs) return null;
	return {
		start: start.toISOString(),
		end: end.toISOString(),
		startMs,
		endMs,
		boundary: "half_open",
	};
}

export function inRange(
	instant: Date | string | null | undefined,
	range: NormalizedTimeRange,
): boolean {
	const parsed = parseInstant(instant);
	if (!parsed) return false;
	const ms = parsed.getTime();
	return ms >= range.startMs && ms < range.endMs;
}

export function toIsoOrNull(
	value: Date | string | null | undefined,
): string | null {
	const parsed = parseInstant(value);
	return parsed ? parsed.toISOString() : null;
}
