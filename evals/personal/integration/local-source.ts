import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { SQL } from "bun";
import { providers } from "../../../integrations/providers";
import { spawnProvider } from "../../../integrations/providers/process-fixture";
import {
	createBroker,
	type Receipt,
} from "../../../packages/capabilities/broker";
import { connect } from "../../../packages/capabilities/broker/connection";
import { pin } from "../../../packages/commitments/goals/authority";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import type { Runtime } from "../../../packages/runtime";

export function authority(db: SQL): Runtime["identity"] {
	return {
		async recheck(e) {
			try {
				const a = await db.begin((tx) => pin(tx, e));
				return {
					...a,
					work: true,
					paused: false,
					state: "active",
					role: "owner",
					expiresAt: new Date(
						Math.min(
							a.mandateExpiresAt.getTime(),
							a.sessionExpiresAt?.getTime() ?? 0,
						),
					),
				};
			} catch (error) {
				if (error instanceof ExecutionDenied) return null;
				throw error;
			}
		},
	};
}

export async function admitLocalSource(
	db: SQL,
	root: Execution,
	profile: string,
) {
	const [s] =
		await db`insert into identity_source(person_id,workspace_id,goal_id,source_id)
values(${root.personId},${root.workspaceId},${root.goalId},${profile}) returning revision`;
	const grantRevision = `${root.grantRevision}/${s.revision}`;
	const [x] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
select person_id,workspace_id,goal_id,${profile},${grantRevision},session_id from identity_execution where execution_id=${root.executionId} returning execution_id`;
	await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
select ${x.execution_id},person_id,agent_id,agent_revision from agent_assignment where execution_id=${root.executionId}`;
	const scope = {
		...root,
		executionId: x.execution_id,
		grantRevision,
		sourceId: profile,
	};
	return { scope, revision: s.revision };
}

export async function localSource(
	db: SQL,
	root: Execution,
	profile: "atlas" | "beacon",
) {
	const { scope, revision } = await admitLocalSource(db, root, profile);
	const receipts: Receipt[] = [];
	const broker = createBroker(authority(db), (r) => void receipts.push(r));
	const child = await spawnProvider(profile);
	const life = new AbortController();
	try {
		const alt = profile === "beacon";
		const binding = {
			personId: root.personId,
			sourceId: profile,
			provider: profile,
			origin: child.origin,
			tenant: "north",
			subject: alt ? "ext-north-alt" : "ext-north",
			audience: scope.executionId,
		};
		const conn = await connect(
			broker,
			scope,
			binding,
			async () => ({
				...binding,
				token: child.tokens.north,
				webhookKey: randomBytes(32),
			}),
			Date.now() + 60000,
			life.signal,
		);
		assert(conn);
		const client = providers(
			conn,
			`${child.origin}/mcp`,
			[
				{
					kind: "tool",
					label: "Brief",
					...(alt
						? {
								name: "fetch_brief",
								arguments: { zone: "harbor" },
								reference: "alt-brief",
							}
						: {
								name: "read_north",
								arguments: { scope: "north" },
								reference: "brief",
							}),
				},
			],
			child.send,
		);
		const catalog = await client.discover(scope);
		assert(catalog.status === "completed" && catalog.value.length === 1);
		const handle = catalog.value[0].handle;
		const discovery = child.dispatches;
		assert.equal(discovery, 1);
		async function revoke() {
			await db`update identity_source set active=false where person_id=${scope.personId} and workspace_id=${scope.workspaceId}
and goal_id=${scope.goalId} and source_id=${profile} and revision=${revision} and active`;
			const count = child.dispatches;
			assert.equal(await authority(db).recheck(scope), null);
			assert.equal((await client.read(scope, handle)).status, "denied");
			client.disconnect();
			assert.equal((await client.read(scope, handle)).status, "denied");
			assert.equal(child.dispatches, count);
		}
		return {
			scope,
			handle,
			child,
			receipts,
			discovery,
			revoke,
			read: (id: string = handle) => client.read(scope, id),
			async close() {
				life.abort();
				await child.close();
			},
		};
	} catch (e) {
		life.abort();
		await child.close();
		throw e;
	}
}
