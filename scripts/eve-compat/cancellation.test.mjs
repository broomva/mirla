import { describe, expect, test } from "bun:test";
import { localComputer } from "../../apps/agent/synthetic";
import { ARTIFACT_PATH } from "./artifact";
import { privateComparison } from "./private";
import { callControlEndpoint } from "./protocol.mjs";
import { listen } from "./serve.mjs";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET || !localComputer())(
	"signed private tool cancellation",
	() => {
		for (const boundary of ["history", "stage", "publish"]) {
			test(`disconnect after ${boundary} preserves the actual destination state`, async () => {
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
						expect((await send("state", {})).data).toEqual({
							executions: 1,
							held: 1,
							settled: 0,
						});
						if (boundary === "publish") {
							for (let i = 0; i < 2; i++)
								expect((await send("recover", {})).data).toEqual({
									executions: 1,
									held: 0,
									settled: 1,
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
