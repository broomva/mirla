// Child process for the local dialogue recovery test. Only the parent owns cleanup.

import assert from "node:assert/strict";
import { SQL } from "bun";
import type { Host } from "../../../apps/worker";
import { pin } from "../../../packages/commitments/goals/authority";
import { connect, reconcileDialogue } from "./dialogue";
import { prompts } from "./dialogue-grade";

if (import.meta.main) {
	const path = process.env.MIRLA_TEST_SOCKET;
	const [database, session, mode] = process.argv.slice(2);
	assert(
		path &&
			/^\/tmp\/mirla\.[0-9a-f]{32}$/.test(path) &&
			/^team_[0-9a-f]{32}$/.test(database),
	);
	if (
		!["resume", "zero", "yield", "unknown", "revoke", "replacement"].includes(
			mode,
		)
	)
		process.exit(64);
	const db = new SQL({ path, username: "synthetic", port: 5432, database });
	try {
		const [row] =
			await db`select c.link,x.execution_id as "executionId",x.person_id as "personId",x.workspace_id as "workspaceId",x.goal_id as "goalId",x.grant_revision as "grantRevision",x.source_id as "sourceId",a.agent_id as "agentId",a.agent_revision as "agentRevision"
from conversation c join identity_execution x on x.execution_id=c.owner_id join agent_assignment a using(execution_id) where c.id=${session}`;
		assert(row, "Missing synthetic conversation");
		const { link, ...owner } = row;
		const model: import("../../../packages/runtime").EveModel = {
			profile: "synthetic",
			levels: new Map([["default", 1]]),
			async *stream(ctx, dispatch) {
				await dispatch.guard();
				yield "";
				const history = JSON.parse(ctx.recent.at(-1) ?? "{}").dialogue;
				assert.equal(history.length, 3);
				assert.equal(history[2].text, prompts[1]);
				// Independently committed synthetic adapter output, unavailable to the
				// original runtime because the process exits before returning a decision.
				if (mode === "unknown") process.exit(86);
				const receipt = {
					operation: dispatch.id,
					profile: "synthetic",
					actual: mode === "zero" ? 0 : 1,
					history,
					decision:
						mode === "yield"
							? { kind: "yield", question: "Await evidence" }
							: { kind: "answer", text: "Room Willow, 14:30 UTC." },
				};
				await db`insert into synthetic_model values(${dispatch.id},${receipt})`;
				process.exit(86);
			},
		};
		const host: Host = {
			db,
			clock: () => new Date(),
			key: () => new Uint8Array(32),
			leaseMs: 2000,
			start: () => ({
				model,
				profile: model.profile,
				tools: new Map(),
				policy: async () => "allow",
				lookup: async () => null,
				identity: {
					async recheck(scope) {
						const a = await db.begin((tx) => pin(tx, scope, true));
						return {
							...a,
							work: true,
							paused: false,
							state: "active",
							role: "owner",
							expiresAt: a.mandateExpiresAt,
						};
					},
				},
				delivery: {
					maximum: 1,
					async run() {
						throw Error("No outbound route");
					},
				},
			}),
		};
		const context = { session, db, host, link, owner };
		if (mode === "replacement") {
			host.start = () => process.exit(87);
			await reconcileDialogue(
				context,
				2,
				async (id) =>
					(await db`select receipt from synthetic_model where id=${id}`)[0]
						?.receipt ?? null,
			);
			throw Error("Replacement never acquired a lease");
		}
		await connect(context, model)(2, prompts[1]);
	} finally {
		await db.close();
	}
}
