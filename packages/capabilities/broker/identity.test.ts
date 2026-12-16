import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { createAuth, createIdentity } from "../../identity";
import { createBroker, type Request } from "./index";

const host = process.env.MIRLA_TEST_SOCKET;
if (host && !host.startsWith("/"))
	throw Error("A local PostgreSQL socket directory is required");

test.skipIf(!host)(
	"A20: disconnect during a read, reconnect and change role using current identity revisions",
	async () => {
		// Use the identity workspace's installed driver under isolated installs.
		const { Pool } = createRequire(
			import.meta.resolve("../../identity/index.ts"),
		)("pg");
		const schema = `broker_${crypto.randomUUID().replaceAll("-", "")}`;
		const db: Parameters<typeof createIdentity>[0] = new Pool({
			host,
			database: "postgres",
			user: "synthetic",
			options: `-c search_path=${schema}`,
		});
		try {
			await db.query(`create schema ${schema}`);
			await db.query(
				await Bun.file(
					`${import.meta.dir}/../../identity/migrations/001_identity.sql`,
				).text(),
			);
			await db.query(`
			insert into "user"(id,name,email,"emailVerified") values ('alice','Alice','alice@example.test',true);
			insert into identity_person(person_id,work) values ('alice',true);
			insert into identity_link(person_id,channel,subject,proof_id) values ('alice','chat','subject','proof');
			insert into identity_workspace(workspace_id,work) values ('space',true);
			insert into identity_member(person_id,workspace_id,role) values ('alice','space','editor');
			insert into identity_goal(person_id,workspace_id,goal_id,work,expires_at) values ('alice','space','report',true,now()+interval '1 day');
			insert into identity_source(person_id,workspace_id,goal_id,source_id) values ('alice','space','report','a'),('alice','space','report','b')`);
			const auth = createAuth(
				db,
				"http://localhost:3000",
				crypto.randomUUID() + crypto.randomUUID(),
			);
			const identity = createIdentity(db, auth, {
				async message() {
					return { channel: "chat", subject: "subject" };
				},
				async link() {
					return null;
				},
			});
			for (const file of [
				"agents/migrations/011_agents.sql",
				"workspace/migrations/003_workspace.sql",
				"workspace/migrations/013_agent_isolation.sql",
			])
				await db.query(
					await Bun.file(`${import.meta.dir}/../../${file}`).text(),
				);
			const broker = createBroker(identity, () => {});
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const calls: string[] = [];
			async function connect(
				sourceId: string,
				actor?: { agentId: string; agentRevision: string },
			) {
				const context = await identity.admit(
					{ envelope: {} },
					{ workspaceId: "space", goalId: "report" },
					sourceId,
					actor,
				);
				if (!context) throw Error("Missing execution");
				const target = {
					operation: "connector.read",
					destination: sourceId,
				} as const;
				const handle = await broker.issue(context, {
					...target,
					sourceId,
					signal: new AbortController().signal,
					expiresAt: Date.now() + 60000,
					async run() {
						calls.push(sourceId);
						if (sourceId === "a") {
							started.resolve();
							await release.promise;
						}
					},
				});
				if (!handle) throw Error("Missing grant");
				const request: Request = { ...target, handle };
				return (agentId = context.agentId) =>
					broker.use({ ...context, agentId }, request);
			}
			const read = await connect("a");
			const stale = await connect("a");
			const unrelated = await connect("b");
			const {
				rows: [agent],
			} = await db.query(
				`insert into agent_identity(person_id,name,responsibility) values('alice','Sibling','Review') returning agent_id as "agentId",revision as "agentRevision"`,
			);
			expect(
				await identity.admit(
					{ envelope: {} },
					{ workspaceId: "space", goalId: "report" },
					"a",
					agent,
				),
			).toBeNull();
			expect((await read(agent.agentId)).outcome).toBe("denied");
			expect(calls).toEqual([]);
			const pending = read();
			await started.promise;
			await db.query(
				"update identity_source set active=false where source_id='a'",
			);
			release.resolve();
			expect((await pending).outcome).toBe("revoked");
			expect((await read()).outcome).toBe("denied");
			expect((await unrelated()).outcome).toBe("completed");
			await db.query(
				"update identity_source set active=true where source_id='a'",
			);
			expect((await stale()).outcome).toBe("revoked");
			const fresh = await connect("a");
			expect((await fresh()).outcome).toBe("completed");
			await db.query(
				"insert into identity_source(person_id,workspace_id,goal_id,source_id,agent_id) values('alice','space','report','private',$1)",
				[agent.agentId],
			);
			await expect(connect("private")).rejects.toThrow("Missing execution");
			const own = await connect("private", agent);
			expect((await own()).outcome).toBe("completed");
			await db.query(
				"update agent_identity set state='paused' where agent_id=$1",
				[agent.agentId],
			);
			expect((await own()).outcome).toBe("revoked");
			await db.query("update identity_member set role='viewer'");
			expect((await unrelated()).outcome).toBe("revoked");
			expect(calls).toEqual(["a", "b", "a", "private"]);
		} finally {
			try {
				await db.query(`drop schema if exists ${schema} cascade`);
			} finally {
				await db.end();
			}
		}
	},
);
