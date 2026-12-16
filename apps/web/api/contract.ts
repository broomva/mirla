// The same field definitions drive the wire type and strict runtime validation.
function key(value: unknown): value is string {
	return (
		typeof value === "string" &&
		!!value.trim() &&
		!value.includes("\0") &&
		!/[\uD800-\uDFFF]/u.test(value) &&
		Buffer.byteLength(value) <= 768
	);
}
function namedZone(value: unknown): value is string {
	if (!key(value)) return false;
	try {
		const zone = new Intl.DateTimeFormat("en", {
			timeZone: value,
		}).resolvedOptions().timeZone;
		return !/^[+-]/.test(zone);
	} catch (error) {
		if (error instanceof RangeError) return false;
		throw error;
	}
}
function instant(value: unknown): value is string {
	return (
		key(value) &&
		/^[0-9]{4}-/.test(value) &&
		Number.isFinite(Date.parse(value)) &&
		new Date(value).toISOString() === value
	);
}
function flag(value: unknown): value is boolean {
	return typeof value === "boolean";
}
function number(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function choice<const T extends string[]>(...options: T) {
	return (value: unknown): value is T[number] =>
		typeof value === "string" && options.includes(value);
}
const scoped = { workspaceId: key, goalId: key };
const consent = { work: flag, notify: flag, initiative: flag };
const file = { ...scoped, revisionId: key };
const optionalSource = {
	...scoped,
	sourceId: (value: unknown): value is string | null =>
		value === null || key(value),
};
const schemas = {
	directory: {},
	personal: {},
	setPersonal: { ...consent, paused: flag, revision: key },
	grant: scoped,
	setGrant: {
		...scoped,
		...consent,
		state: choice("paused", "active", "revoked"),
		expiresAt: instant,
		revision: key,
	},
	sources: scoped,
	disconnect: { ...scoped, sourceId: key, revision: key },
	usage: scoped,
	goal: scoped,
	steer: { ...scoped, revision: number, outcome: key, deadline: instant },
	pause: { ...scoped, revision: number },
	cancel: scoped,
	projects: scoped,
	history: { ...scoped, projectId: key },
	preview: file,
	export: file,
	diff: file,
	restore: { ...file, baseId: key },
	shares: file,
	share: { ...file, recipient: key },
	revoke: { ...scoped, shareId: key },
	memory: {
		...optionalSource,
		text: (v: unknown): v is string => v === "" || key(v),
		limit: number,
	},
	correct: {
		...optionalSource,
		revision: key,
		subject: key,
		assertion: key,
		expiresAt: instant,
	},
	forget: { ...optionalSource, revision: key },
	commitments: optionalSource,
	editCommitment: {
		...optionalSource,
		id: key,
		action: choice("pause", "cancel", "resume"),
	},
	moveCommitment: { ...optionalSource, id: key, at: instant },
	moveWeekly: {
		...optionalSource,
		id: key,
		zone: namedZone,
		time: (v: unknown): v is string =>
			key(v) && /^([01]\d|2[0-3]):[0-5]\d$/.test(v),
		isoDay: (v: unknown): v is number => number(v) && v <= 7,
	},
};
type Fields = typeof schemas;
type Input<T> = T extends (v: unknown) => v is infer V ? V : never;
export type Command = {
	[K in keyof Fields]: { op: K } & {
		[F in keyof Fields[K]]: Input<Fields[K][F]>;
	};
}[keyof Fields];
export function parse(value: unknown): Command | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const data = value as Record<string, unknown>;
	if (
		!Object.hasOwn(data, "op") ||
		typeof data.op !== "string" ||
		!Object.hasOwn(schemas, data.op)
	)
		return null;
	const fields = Object.entries(schemas[data.op as keyof Fields]);
	if (
		Object.keys(data).length !== fields.length + 1 ||
		!fields.every(([k, check]) => Object.hasOwn(data, k) && check(data[k]))
	)
		return null;
	return data as Command;
}
