import { describe, expect, test } from "bun:test";
import { localComputer } from "../../apps/agent/synthetic";
import { ARTIFACT_PATH, withdrawFiles } from "./artifact";
import { privateComparison } from "./private";
import { callControlEndpoint } from "./protocol.mjs";
import { listen } from "./serve.mjs";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET || !localComputer())(
	"signed private tool cancellation",
	() => {
		test("valid IDs cannot confirm incomplete or contradictory recall and discovery", async () => {
			await privateComparison(async (route, _fail, f, catalog) => {
				const session = crypto.randomUUID();
				const scope = { session, principal: "mirla-compat:user:principal-a" };
				const signal = AbortSignal.timeout(15000);
				const request = (action, body = {}) =>
					route(`/control/v1/${action}`, body, signal);
				expect((await request("admit", { session })).status).toBe(200);
				const operation = (body) => request("operation", { ...scope, ...body });
				const list = await (await operation({ action: "list" })).json();
				const read = (name) =>
					operation({
						action: "read",
						handle: list.find((row) => row.name === name).handle,
					});
				const payload = f.memory.payload;
				for (const kind of [undefined, "error"]) {
					f.memory.payload = async (...args) => ({
						...(await payload(...args)),
						kind,
					});
					expect((await operation({ action: "recall" })).status).toBe(403);
					expect((await read("memory.search")).status).toBe(403);
				}
				for (const assertion of [undefined, "", "Venue Hall C at noon"]) {
					f.memory.payload = async (...args) => {
						const result = await payload(...args);
						return {
							...result,
							items: result.items.map((item) => ({ ...item, assertion })),
						};
					};
					expect((await operation({ action: "recall" })).status).toBe(403);
					expect((await read("memory.search")).status).toBe(403);
				}
				f.memory.payload = payload;
				// Also exercise the host after the shared reader has validated the payload.
				const readWithReceipt = catalog.readWithReceipt;
				for (const change of [
					{ kind: undefined },
					{ kind: "error" },
					{ more: undefined },
					{ more: true },
				]) {
					catalog.readWithReceipt = async (handle) => {
						const { value, receipt } = await readWithReceipt(handle);
						expect(value.kind).toBe("data");
						expect(value.more).toBe(false);
						const altered = JSON.parse(JSON.stringify({ ...value, ...change }));
						return { value: altered, receipt };
					};
					expect((await operation({ action: "recall" })).status).toBe(403);
					expect((await read("memory.search")).status).toBe(403);
					expect(await (await request("steps")).json()).toEqual([]);
				}
				catalog.readWithReceipt = readWithReceipt;
				const discover = f.skills.discover;
				for (const change of [
					{ subject: undefined, required: undefined },
					{ subject: "" },
					{ subject: "Other skill" },
					{ required: [] },
					{ required: ["workspace.read", "notify"] },
				]) {
					f.skills.discover = async (...args) =>
						(await discover(...args)).map((row) => ({ ...row, ...change }));
					expect((await read("skills.discover")).status).toBe(403);
				}
				f.skills.discover = discover;
				expect(await (await request("steps")).json()).toEqual([]);
				expect((await operation({ action: "recall" })).status).toBe(200);
				expect((await read("memory.search")).status).toBe(200);
				expect((await read("skills.discover")).status).toBe(200);
				expect(await (await request("steps")).json()).toEqual([
					"recall",
					"memory.search",
					"skills.discover",
				]);
			});
		}, 30000);
		for (const commit of [false, true]) {
			test(`publish throws with commit=${commit}: settle only on independent proof`, async () => {
				await privateComparison(async (route, _fail, f) => {
					const session = crypto.randomUUID();
					const scope = { session, principal: "mirla-compat:user:principal-a" };
					const signal = AbortSignal.timeout(15000);
					const request = (action, body = {}) =>
						route(`/control/v1/${action}`, body, signal);
					expect((await request("admit", { session })).status).toBe(200);
					const list = await (
						await request("operation", { ...scope, action: "list" })
					).json();
					const { handle } = list.find((row) => row.name === "computer.run");
					const publish = f.workspace.publish;
					let attempts = 0;
					f.workspace.publish = async (...args) => {
						attempts++;
						if (commit) expect(await publish(...args)).toBe("published");
						throw Error("Workspace access denied");
					};
					expect(
						(await request("operation", { ...scope, action: "read", handle }))
							.status,
					).toBe(403);
					expect(await (await request("state")).json()).toEqual({
						executions: 1,
						held: 1,
						settled: 0,
					});
					for (let i = 0; i < 2; i++)
						expect(await (await request("recover")).json()).toEqual({
							executions: 1,
							held: commit ? 0 : 1,
							settled: commit ? 1 : 0,
						});
					expect(attempts).toBe(1);
				});
			}, 30000);
		}
		test("transient export denial after publication retains the revision for recovery", async () => {
			await privateComparison(async (route, _fail, f) => {
				const session = crypto.randomUUID();
				const scope = { session, principal: "mirla-compat:user:principal-a" };
				const signal = AbortSignal.timeout(15000);
				const request = (action, body = {}) =>
					route(`/control/v1/${action}`, body, signal);
				expect((await request("refresh")).status).toBe(409);
				expect((await request("admit", { session })).status).toBe(200);
				const list = await (
					await request("operation", { ...scope, action: "list" })
				).json();
				const { handle } = list.find((row) => row.name === "computer.run");
				const reopen = f.workspace.export;
				const attempts = [];
				f.workspace.export = async (execution, id) => {
					if (id !== f.revisionId) {
						attempts.push(id);
						expect(execution.sourceId).toBe("files");
						if (attempts.length <= 2) throw Error("Workspace access denied");
					}
					return reopen(execution, id);
				};
				expect(
					(await request("operation", { ...scope, action: "read", handle }))
						.status,
				).toBe(403);
				expect(attempts).toHaveLength(1);
				expect(await (await request("state")).json()).toEqual({
					executions: 1,
					held: 1,
					settled: 0,
				});
				expect(await (await request("recover")).json()).toEqual({
					executions: 1,
					held: 1,
					settled: 0,
				});
				const history = f.workspace.history;
				const pending = { executions: 1, held: 1, settled: 0 };
				for (const change of [
					{ publishedAt: null },
					{ revisionId: crypto.randomUUID() },
					{ provenance: { inputs: [crypto.randomUUID()] } },
					{ provenance: { inputs: { 0: f.revisionId, length: 1 } } },
					{ provenance: null },
					{ provenance: {} },
					{ projectId: crypto.randomUUID() },
					{ path: "different.txt" },
				]) {
					f.workspace.history = async (...args) =>
						(await history(...args)).map((row) => ({ ...row, ...change }));
					for (let i = 0; i < 2; i++)
						expect(await (await request("recover")).json()).toEqual(pending);
				}
				for (const validFirst of [true, false]) {
					f.workspace.history = async (...args) => {
						const rows = await history(...args);
						const disputed = rows.map((row) => ({ ...row, publishedAt: null }));
						return validFirst ? [...rows, ...disputed] : [...disputed, ...rows];
					};
					for (let i = 0; i < 2; i++)
						expect(await (await request("recover")).json()).toEqual(pending);
				}
				const exportRevision = f.workspace.export;
				// A matching text digest cannot replace byte and size evidence.
				f.workspace.history = async (...args) =>
					(await history(...args)).map(({ size, ...row }) => row);
				f.workspace.export = async (...args) => {
					const { size, content, ...file } = await exportRevision(...args);
					return { ...file, content: new TextDecoder().decode(content) };
				};
				for (let i = 0; i < 2; i++)
					expect(await (await request("recover")).json()).toEqual(pending);
				f.workspace.history = history;
				expect(attempts).toHaveLength(2);
				for (let i = 0; i < 2; i++)
					expect(await (await request("recover")).json()).toEqual(pending);
				expect(attempts).toHaveLength(4);
				f.workspace.export = async (...args) => {
					const file = await exportRevision(...args);
					const { buffer, byteOffset, byteLength } = file.content;
					return {
						...file,
						content: new DataView(buffer, byteOffset, byteLength),
					};
				};
				for (let i = 0; i < 2; i++)
					expect(await (await request("recover")).json()).toEqual(pending);
				const contradictions = [
					{ path: "different.txt" },
					{ projectId: crypto.randomUUID() },
				];
				for (const change of contradictions) {
					f.workspace.export = async (...args) => ({
						...(await exportRevision(...args)),
						...change,
					});
					for (let i = 0; i < 2; i++)
						expect(await (await request("recover")).json()).toEqual(pending);
				}
				f.workspace.export = exportRevision;
				for (let i = 0; i < 2; i++)
					expect(await (await request("recover")).json()).toEqual({
						executions: 1,
						held: 0,
						settled: 1,
					});
				expect(attempts).toEqual(
					Array(7 + 2 * contradictions.length).fill(attempts[0]),
				);
				const rows =
					await f.db`select revision_id from workspace_revision join workspace_publication using(revision_id) where project_id=${f.projectId} and path=${ARTIFACT_PATH}`;
				expect(rows.map((row) => row.revision_id)).toEqual([attempts[0]]);
			});
		}, 30000);
		for (const [boundary, withdraw] of [
			["history", false],
			["stage", false],
			["publish", false],
			["publish", "before"],
			["publish", "during"],
		]) {
			test(`disconnect after ${boundary}, withdrawal=${withdraw}, preserves the actual destination state`, async () => {
				await privateComparison(async (route, fail, f) => {
					const access = crypto.randomUUID();
					const admin = crypto.randomUUID();
					const client = new AbortController();
					const reached = Promise.withResolvers();
					const finished = Promise.withResolvers();
					const observed = Promise.withResolvers();
					const deadline = AbortSignal.timeout(15000);
					deadline.addEventListener(
						"abort",
						() => {
							reached.resolve(false);
							observed.resolve(false);
							finished.resolve(0);
						},
						{ once: true },
					);
					const exports = [];
					const reopen = f.workspace.export;
					f.workspace.export = async (e, id) => {
						if (id === f.revisionId) return reopen(e, id);
						exports.push(e.sourceId);
						const result = await reopen(e, id);
						if (withdraw === "during") await withdrawFiles(f);
						return result;
					};
					const original = f.workspace[boundary];
					f.workspace[boundary] = async (...args) => {
						const value = await original(...args);
						reached.resolve(true);
						if (!(await observed.promise)) throw Error("Missing request abort");
						return value;
					};
					const server = listen(
						async (path, body, signal) => {
							if (body.action !== "read") return route(path, body, signal);
							signal.addEventListener("abort", () => observed.resolve(true), {
								once: true,
							});
							const response = await route(path, body, signal);
							finished.resolve(response.status);
							return response;
						},
						fail,
						true,
						access,
						admin,
					);
					const session = crypto.randomUUID();
					const send = (action, payload, signal) =>
						callControlEndpoint({
							baseUrl: server.url.origin,
							secret: action === "operation" ? access : admin,
							caller: action === "operation" ? "eve-host" : "compat-harness",
							path: `/control/v1/${action}`,
							payload,
							signal: signal ?? deadline,
						});
					try {
						expect((await send("admit", { session })).status).toBe(200);
						for (const action of ["recover", "state", "digests"])
							expect((await send(action, {})).status).toBe(409);
						const scope = {
							session,
							principal: "mirla-compat:user:principal-a",
						};
						const list = await send("operation", { ...scope, action: "list" });
						const { handle } = list.data.find(
							(row) => row.name === "computer.run",
						);
						const pending = send(
							"operation",
							{ ...scope, action: "read", handle },
							AbortSignal.any([deadline, client.signal]),
						).catch((error) => error.name);
						expect(await reached.promise).toBe(true);
						client.abort();
						expect(await pending).toBe("AbortError");
						expect(await observed.promise).toBe(true);
						const status = await finished.promise;
						const [row] =
							await f.db`select count(*)::int as staged,count(p.revision_id)::int as published from workspace_revision r left join workspace_publication p using(revision_id) where r.project_id=${f.projectId} and r.path=${ARTIFACT_PATH}`;
						expect(row.staged).toBe(boundary === "history" ? 0 : 1);
						expect(row.published).toBe(boundary === "publish" ? 1 : 0);
						expect(status).toBe(499);
						expect(exports).toEqual([]);
						expect((await send("digests", {})).status).toBe(409);
						expect((await send("state", {})).data).toEqual({
							executions: 1,
							held: 1,
							settled: 0,
						});
						if (withdraw === "before") {
							expect((await send("withdraw", {})).status).toBe(200);
							expect((await send("refresh", {})).status).toBe(403);
							expect(
								(await send("operation", { ...scope, action: "list" })).status,
							).toBe(403);
							expect(
								(await send("operation", { ...scope, action: "read", handle }))
									.status,
							).toBe(403);
							expect(await f.identity.recheck(f.execution)).not.toBeNull();
						}
						const settled = withdraw ? 0 : row.published;
						for (let i = 0; i < 2; i++) {
							const recovered = await send("recover", {});
							expect(recovered.status).toBe(200);
							expect(exports).toEqual(
								settled || withdraw === "during" ? ["files"] : [],
							);
							expect(recovered.data).toEqual({
								executions: 1,
								held: 1 - settled,
								settled,
							});
						}
					} finally {
						observed.resolve(false);
						await server.stop(true);
					}
				});
			}, 30000);
		}
	},
);
