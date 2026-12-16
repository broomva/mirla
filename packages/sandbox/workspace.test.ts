import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { createBroker } from "../capabilities/broker";
import { createAuth, createIdentity } from "../identity";
import { createWorkspace } from "../workspace";
import { rebuild, run, stage } from "./index";

const image = process.env.MIRLA_TEST_IMAGE;
const socket = process.env.MIRLA_DOCKER_SOCKET;

const host = process.env.MIRLA_TEST_SOCKET;
if (host && !host.startsWith("/"))
	throw Error("A local PostgreSQL socket directory is required");

test.skipIf(!host || !image || !socket)(
	"A8 A20 A36: revoked source, editable brief and conflicting publication",
	async () => {
		// Use the identity workspace's installed driver under isolated installs.
		const { Pool } = createRequire(import.meta.resolve("../identity/index.ts"))(
			"pg",
		);
		const schema = `sandbox_${crypto.randomUUID().replaceAll("-", "")}`;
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
					`${import.meta.dir}/../identity/migrations/001_identity.sql`,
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
			if (!socket || !image) throw Error("Worker configuration required");
			await db.query(
				await Bun.file(
					`${import.meta.dir}/../workspace/migrations/003_workspace.sql`,
				).text(),
			);
			for (const file of [
				"agents/migrations/011_agents.sql",
				"workspace/migrations/013_agent_isolation.sql",
			])
				await db.query(await Bun.file(`${import.meta.dir}/../${file}`).text());
			const scope = { workspaceId: "space", goalId: "report" };
			const origin = { envelope: {} };
			const e = await identity.admit(origin, scope);
			if (!e) throw Error("Missing execution");
			const workspace = createWorkspace(db, identity, async ({ content }) =>
				content.toString().includes("<h1>") ? ["Heading present"] : null,
			);
			const projectId = await workspace.createProject(e, "Briefs");
			const path = "brief.html";
			const original = Buffer.from(
				"<main><h1>Summary</h1><p>12 items</p></main>",
			);
			const { revision } = await workspace.importFile(
				e,
				projectId,
				path,
				original,
			);
			const baseId = revision.revisionId;
			const target = { projectId, path, baseId };
			const canary = crypto.randomUUID();
			const receipts: string[] = [];
			const broker = createBroker(identity, (r) => {
				receipts.push(JSON.stringify(r));
			});
			const calls: string[] = [];
			async function authorize(sourceId: string) {
				const context = await identity.admit(origin, scope, sourceId);
				if (!context) throw Error("Source unavailable");
				const operation = "connector.read" as const;
				const handle = await broker.issue(context, {
					sourceId,
					operation,
					destination: baseId,
					expiresAt: Date.now() + 60000,
					signal: new AbortController().signal,
					async run() {
						calls.push(sourceId);
						return { credential: canary };
					},
				});
				if (!handle) throw Error("Grant missing");
				return async (destination: string) => {
					const receipt = await broker.use(context, {
						handle,
						operation,
						destination,
					});
					if (receipt.outcome !== "completed") throw Error("Blocked");
					return workspace.download(context, destination);
				};
			}
			const read = await authorize("a"),
				other = await authorize("b");
			const policy = {
				execution: e,
				async authorize(execution: typeof e, revisions: readonly string[]) {
					if (!(await identity.recheck(execution))?.work) return false;
					for (const id of revisions) await workspace.preview(execution, id);
					return true;
				},
				image,
				socket,
				seconds: 5,
				bytes: 4096,
				read,
				async installer() {
					return null;
				},
			};
			const request = {
				inputs: [{ revisionId: baseId, sha256: revision.digest }],
				packages: [],
				exports: 1,
				code: `sed 's/Summary/Review/;s|<p>|<p style="font-size:2rem">|' /input/0 >/stage/0`,
			};
			await expect(
				run(policy, {
					...request,
					code: "echo partial >/stage/0; false | true",
				}),
			).rejects.toThrow("Pipeline failed");
			expect(await workspace.download(e, baseId)).toEqual(original);
			expect(await workspace.history(e, projectId)).toHaveLength(1);
			const result = await run(policy, request);
			await db.query(
				"update identity_source set active=false where source_id='a'",
			);
			await expect(rebuild(policy, result.manifest)).rejects.toThrow(
				"Input access unavailable",
			);
			const fresh = await rebuild({ ...policy, read: other }, result.manifest);
			expect(calls).toEqual(["a", "a", "b"]);
			expect(fresh.outputs).toEqual(result.outputs);
			expect(
				JSON.stringify([receipts, result.manifest, result.checkpoint]),
			).not.toContain(canary);
			const candidate = await stage(workspace, e, target, result, 0, [], []);
			const user = await workspace.stage(e, {
				...target,
				content: Buffer.from("<h1>User edit</h1>"),
				provenance: {
					inputs: [baseId],
					procedure: "Manual edit",
					assumptions: [],
					limitations: [],
				},
			});
			expect(await workspace.publish(e, user.revisionId)).toBe("published");
			expect(await workspace.publish(e, candidate.revisionId)).toBe("conflict");
			const current = (await workspace.history(e, projectId)).find(
				(row) => row.current,
			);
			expect(current?.revisionId).toBe(user.revisionId);
			expect((await workspace.download(e, user.revisionId)).toString()).toBe(
				"<h1>User edit</h1>",
			);
			const reopened = await workspace.inspect(e, candidate.revisionId);
			const html = reopened.content.toString();
			expect(html).not.toContain(canary);
			expect(html).toContain("<h1>Review</h1>");
			expect(html).toContain('<p style="font-size:2rem">12 items</p>');
			expect(JSON.parse(reopened.provenance.procedure).manifest).toEqual(
				result.manifest,
			);
			let headings = 0;
			const edited = new HTMLRewriter()
				.on("main > h1", {
					element(el) {
						headings++;
						el.setInnerContent("Updated");
					},
				})
				.transform(html);
			expect(headings).toBe(1);
			expect(edited).toContain("<h1>Updated</h1>");
			expect(edited).toContain("12 items");
		} finally {
			try {
				await db.query(`drop schema if exists ${schema} cascade`);
			} finally {
				await db.end();
			}
		}
	},
	30000,
);
