import type { SQL } from "bun";
import { Events } from "../../../packages/commitments/events";
import { Goals } from "../../../packages/commitments/goals";
import { type Auth, controls } from "../../../packages/database";
import {
	type ChannelVerifier,
	createIdentity,
} from "../../../packages/identity";
import { createMemory } from "../../../packages/memory";
import { createWorkspace, type Verify } from "../../../packages/workspace";
import { WorkspaceAccessDenied } from "../../../packages/workspace/access";
import { type Command, parse } from "./contract";

export type { Command } from "./contract";

// The goal and commitment services currently expose plain domain errors.
const conflicts = new Set([
	"Goal access denied",
	"Credential expired",
	"Unknown goal",
	"Goal changed",
	"Invalid steering",
	"Missing goal detail",
	"Inactive commitment",
	"Invalid routine",
	"Invalid instant",
	"Wrong schedule",
	"Invalid wake",
	"Invalid expiry",
	"Invalid limit",
	"Invalid memory query",
	"Grant mismatch",
	"Goal cancelled",
]);

function reply(status: number, data: unknown) {
	return Response.json(data, {
		status,
		headers: {
			...(status === 405 ? { Allow: "POST" } : {}),
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
		},
	});
}
function bytes<T extends { content: Buffer }>({ content, ...file }: T) {
	return { ...file, base64: content.toString("base64") };
}

export function personalApi(options: {
	origin: string;
	auth: Auth;
	pool: Parameters<typeof createIdentity>[0];
	db: SQL;
	channels: ChannelVerifier;
	verify: Verify;
}) {
	const { auth, pool, db, channels, verify } = options;
	const identity = createIdentity(pool, auth, channels);
	const records = controls(db, auth);
	const goals = new Goals(db);
	const files = createWorkspace(pool, identity, verify);
	const memory = createMemory(pool, identity);
	const events = new Events(db, () => {
		throw Error("No event intake");
	});

	async function run(
		headers: Headers,
		c: Exclude<Command, { op: "personal" }>,
	) {
		const origin = { headers };
		switch (c.op) {
			case "directory":
				return records.directory(headers);
			case "setPersonal":
				return identity.setPersonal(headers, c.revision, c);
			case "sources":
				return records.sources(headers, c);
			case "disconnect":
				return records.disconnect(headers, c, c.sourceId, c.revision);
			case "usage":
				return records.usage(headers, c);
			case "grant":
				return identity.inspect(origin, c);
			case "setGrant":
				return identity.changeGoal(origin, c, c.revision, {
					...c,
					expiresAt: new Date(c.expiresAt),
				});
			case "share":
				return {
					shareId: await files.share(origin, c, c.revisionId, c.recipient),
				};
			case "revoke":
				return files.revoke(origin, c, c.shareId);
		}
		const e = await identity.admit(
			origin,
			c,
			"sourceId" in c ? c.sourceId : null,
		);
		if (!e) return null;
		switch (c.op) {
			case "goal":
				return goals.inspect(e);
			case "pause":
			case "cancel":
			case "steer":
				await goals.steer(
					e,
					c.op === "cancel" ? 0 : c.revision,
					c.op === "steer"
						? { deadline: new Date(c.deadline), outcome: c.outcome }
						: c.op,
				);
				return true;
			case "projects":
				return files.projects(e);
			case "history":
				return files.history(e, c.projectId);
			case "preview":
			case "export":
				return bytes(await files[c.op](e, c.revisionId));
			case "diff": {
				const { before, after } = await files.diff(e, c.revisionId);
				return { before: before && bytes(before), after: bytes(after) };
			}
			case "shares":
				return files.shares(e, c.revisionId);
			case "restore":
				return files.restore(e, c.revisionId, c.baseId);
			case "memory":
				return memory.payload(e, { text: c.text, limit: c.limit });
			case "forget":
				return memory.forget(e, c.revision);
			case "correct":
				return memory.correct(e, c.revision, {
					subject: c.subject,
					assertion: c.assertion,
					expiresAt: new Date(c.expiresAt),
				});
			case "commitments":
				return events.list(e);
			case "editCommitment":
			case "moveWeekly":
			case "moveCommitment":
				await events.edit(
					e,
					c.id,
					c.op === "moveWeekly"
						? { zone: c.zone, time: c.time, isoDay: c.isoDay }
						: c.op === "moveCommitment"
							? new Date(c.at)
							: c.action,
				);
				return true;
		}
	}
	return async function handle(request: Request) {
		if (new URL(request.url).pathname !== "/api/personal")
			return reply(404, { error: "missing" });
		if (request.method !== "POST") return reply(405, { error: "method" });
		if (
			request.headers.get("origin") !== options.origin ||
			request.headers
				.get("content-type")
				?.split(";")[0]
				.trim()
				.toLowerCase() !== "application/json"
		)
			return reply(403, { error: "origin_or_type" });
		const command = parse(await request.json().catch(() => null));
		if (!command) return reply(400, { error: "invalid_command" });
		try {
			const personal = await identity.personal(request.headers);
			if (!personal) return reply(401, { error: "unauthenticated" });
			if (command.op === "personal") return reply(200, { result: personal });
			const result = await run(request.headers, command);
			// A scoped service can see a session revoked after initial authentication.
			if (
				(result === null || result === false) &&
				!(await identity.personal(request.headers))
			)
				return reply(401, { error: "unauthenticated" });
			if (result === null) return reply(403, { error: "unavailable" });
			if (result === false) return reply(409, { error: "unchanged" });
			return reply(200, { result });
		} catch (error) {
			// Do not reflect database details or distinguish inaccessible records from missing ones.
			if (error instanceof Error && "code" in error) {
				// Bun SQL reports the SQLSTATE in errno, node-postgres in code.
				const state =
					"errno" in error && typeof error.errno === "string"
						? error.errno
						: error.code;
				if (typeof state === "string" && /^(22|23|40)[A-Z0-9]{3}$/.test(state))
					return reply(409, { error: "unavailable" });
				return reply(503, { error: "unavailable" });
			}
			return reply(
				error instanceof WorkspaceAccessDenied ||
					(error instanceof Error &&
						error.name === "Error" &&
						conflicts.has(error.message))
					? 409
					: 503,
				{ error: "unavailable" },
			);
		}
	};
}
