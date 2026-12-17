import { describe, expect, test } from "bun:test";
import { type Computer, compute } from "../../apps/agent/computer";
import { type Fixture, withFixture } from "../../apps/agent/fixture";
import { localComputer } from "../../apps/agent/synthetic";
import { Goals } from "../../packages/commitments/goals";
import { digest } from "../../packages/sandbox";
import {
	ARTIFACT_PATH,
	artifactInput,
	expectedArtifact,
	provision,
	publishAndVerify,
	requireAuthority,
	runArtifact,
	withdrawFiles,
} from "./artifact";

import { authorizedResponse } from "./private";

const NL = String.fromCharCode(10);
const hasPostgres = Boolean(process.env.MIRLA_TEST_SOCKET);
const dockerComputer = localComputer();

const missingDocker: Computer = {
	socket: `/missing-${crypto.randomUUID()}`,
	image: `sha256:${"0".repeat(64)}`,
	seconds: 6,
	bytes: 16384,
};

function requireDocker(): Computer {
	if (!dockerComputer) throw Error("Local Docker computer not configured");
	return dockerComputer;
}

test("expectedArtifact is deterministic, distinct from source and rejects NUL bytes", () => {
	const source = new TextEncoder().encode(
		`Synthetic itinerary: Venue Hall B, 09:00 UTC.${NL}`,
	);
	const first = expectedArtifact(source);
	const second = expectedArtifact(source);
	expect(first).toEqual(second);
	expect(first.sha256).toBe(digest(first.text));
	expect(first.sha256).not.toBe(digest(source));
	expect(first.text).toContain(`source_sha256=${digest(source)}`);
	expect(first.text).toContain(`source_bytes=${source.byteLength}`);
	expect(first.text).toContain("Synthetic itinerary: Venue Hall B, 09:00 UTC.");
	expect(() => expectedArtifact(new Uint8Array([0x61, 0x00, 0x62]))).toThrow(
		"Invalid artifact source bytes",
	);
});

describe.skipIf(!hasPostgres)("artifact controls with PostgreSQL", () => {
	test("invalid expiry and malformed authority never authorize publication", async () => {
		await withFixture(async (f) => {
			const valid = await f.identity.recheck(f.execution);
			if (!valid) throw Error("Missing control");
			await requireAuthority(f);
			for (const override of [
				{ expiresAt: new Date(NaN) },
				{ expiresAt: new Date(0) },
				{ role: "viewer" as const },
				{ paused: undefined },
				{ work: 1 },
			]) {
				const identity = {
					...f.identity,
					recheck: async () => ({ ...valid, ...override }) as typeof valid,
				};
				await expect(requireAuthority({ ...f, identity })).rejects.toThrow(
					"Authorization withdrawn",
				);
			}
		});
	});
	test("artifactInput formats strict computer.run JSON pinned to fixture revision", async () => {
		await withFixture(async (f) => {
			const raw = artifactInput(f);
			const parsed: unknown = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
				throw Error("Expected JSON object");
			expect(Object.keys(parsed).sort()).toEqual(["code", "inputs"]);
			expect("code" in parsed && typeof parsed.code === "string").toBe(true);
			expect("inputs" in parsed ? parsed.inputs : null).toEqual([
				{ revisionId: f.revisionId, sha256: f.sha256 },
			]);
		});
	}, 30000);

	test("wrong digest fails before compute launch and publishAndVerify rejects tampered results", async () => {
		await withFixture(async (f) => {
			const wrongDigest = "0".repeat(64);
			expect(wrongDigest).not.toBe(f.sha256);

			const tamperedFixture: Fixture = { ...f, sha256: wrongDigest };
			await expect(
				compute(
					dockerComputer ?? missingDocker,
					f.workspace,
					f.execution,
					artifactInput(tamperedFixture),
					() => requireAuthority(f),
				),
			).rejects.toThrow("Integrity mismatch");

			const original = await f.workspace.export(f.execution, f.revisionId);
			const expected = expectedArtifact(original.content);

			await expect(
				publishAndVerify(f, {
					text: expected.text,
					sha256: wrongDigest,
				}),
			).rejects.toThrow("Artifact digest mismatch");

			const forgedText = `${expected.text}tampered${NL}`;
			await expect(
				publishAndVerify(f, {
					text: forgedText,
					sha256: digest(forgedText),
				}),
			).rejects.toThrow("Artifact output mismatch");

			const history = await f.workspace.history(
				f.execution,
				f.projectId,
				ARTIFACT_PATH,
			);
			expect(history).toHaveLength(0);
		});
	}, 30000);

	test("a malformed stage cannot register a recovery candidate or publish", async () => {
		await withFixture(async (f) => {
			const original = await f.workspace.export(f.execution, f.revisionId);
			const expected = expectedArtifact(original.content);
			let candidates = 0;
			let publications = 0;
			for (const change of [
				...[
					undefined,
					null,
					"",
					" ",
					"bad",
					f.revisionId,
					f.revisionId.toUpperCase(),
				].map((revisionId) => ({ revisionId: revisionId as string })),
				{ projectId: crypto.randomUUID() },
				{ path: "other.txt" },
				{ baseId: f.revisionId },
				{ size: 0 },
				{ digest: f.sha256 },
				{ provenance: { inputs: [crypto.randomUUID()] } },
			]) {
				const workspace = {
					...f.workspace,
					async stage(...args: Parameters<typeof f.workspace.stage>) {
						const row = await f.workspace.stage(...args);
						return {
							...row,
							...change,
							provenance: {
								...row.provenance,
								...("provenance" in change ? change.provenance : {}),
							},
						};
					},
					async publish(): Promise<never> {
						publications++;
						throw Error("Unexpected publish");
					},
				};
				await expect(
					publishAndVerify({ ...f, workspace }, expected, undefined, () => {
						candidates++;
					}),
				).rejects.toThrow("Staged artifact mismatch");
			}
			expect(candidates).toBe(0);
			expect(publications).toBe(0);
		});
	}, 30000);

	for (const stop of ["abort before staging", "expire lease after staging"]) {
		test(`${stop} prevents publication under a live grant`, async () => {
			await withFixture(async (f) => {
				const goals = new Goals(f.db);
				const claim = await goals.claim(f.execution, f.task, 1, 60000);
				if (!claim) throw Error("Expected active lease");
				const controller = new AbortController();
				const check = async () => {
					controller.signal.throwIfAborted();
					await goals.available(f.execution, claim.lease);
				};
				await check();
				const original = await f.workspace.export(f.execution, f.revisionId);
				const abort = stop === "abort before staging";
				const workspace = {
					...f.workspace,
					async history(...args: Parameters<typeof f.workspace.history>) {
						const history = await f.workspace.history(...args);
						if (abort) controller.abort(Error("Cancelled"));
						return history;
					},
					async stage(...args: Parameters<typeof f.workspace.stage>) {
						const staged = await f.workspace.stage(...args);
						if (!abort)
							await f.db`update commitment_task set lease_end=clock_timestamp() where id=${f.task}`;
						return staged;
					},
				};
				await expect(
					publishAndVerify(
						{ ...f, workspace },
						expectedArtifact(original.content),
						check,
					),
				).rejects.toThrow(abort ? "Cancelled" : "Stale lease");
				const history = await f.workspace.history(
					f.execution,
					f.projectId,
					ARTIFACT_PATH,
				);
				expect(history).toHaveLength(abort ? 0 : 1);
				expect(history.every((row) => row.publishedAt === null)).toBe(true);
			});
		}, 30000);
	}

	test("withdrawal after staging blocks publication even with the direct session still valid", async () => {
		await withFixture(async (f) => {
			const source = await provision(f);
			const original = await f.workspace.export(source, f.revisionId);
			let staged = false;
			const scoped = {
				...f,
				execution: source,
				workspace: {
					...f.workspace,
					async stage(...args: Parameters<typeof f.workspace.stage>) {
						const result = await f.workspace.stage(...args);
						staged = true;
						await withdrawFiles(f);
						return result;
					},
				},
			};
			await expect(
				publishAndVerify(scoped, expectedArtifact(original.content)),
			).rejects.toThrow("Workspace access denied");
			expect(staged).toBe(true);
			expect(await f.identity.recheck(f.execution)).not.toBeNull();
			const [row] =
				await f.db`select count(*)::int as total from workspace_publication p join workspace_revision r using(revision_id) where r.project_id=${f.projectId} and r.path=${ARTIFACT_PATH}`;
			expect(row.total).toBe(0);
		});
	}, 30000);

	test("authorization withdrawal blocks compute and publishAndVerify", async () => {
		await withFixture(async (f) => {
			const original = await f.workspace.export(f.execution, f.revisionId);
			const expected = expectedArtifact(original.content);

			await f.db`update identity_goal set state='revoked'
				where person_id=${f.execution.personId}
				and workspace_id=${f.execution.workspaceId}
				and goal_id=${f.execution.goalId}`;

			await expect(
				runArtifact(f, dockerComputer ?? missingDocker),
			).rejects.toThrow("Authorization withdrawn");

			// Even without the caller guard, workspace export rejects the revoked execution.
			await expect(
				runArtifact(f, dockerComputer ?? missingDocker, async () => {}),
			).rejects.toThrow("Input access unavailable");

			const denied = await authorizedResponse(
				async () => {
					await runArtifact(f, dockerComputer ?? missingDocker, async () => {});
					return new Response();
				},
				() => requireAuthority(f),
			);
			expect(denied.status).toBe(403);
			expect(await denied.json()).toEqual({});

			await expect(publishAndVerify(f, expected)).rejects.toThrow(
				"Authorization withdrawn",
			);

			const [published] =
				await f.db`select count(*)::int as total from workspace_revision where project_id=${f.projectId} and path=${ARTIFACT_PATH}`;
			expect(published.total).toBe(0);
		});
	}, 30000);
});

describe.skipIf(!hasPostgres || !dockerComputer)(
	"real isolated local Docker artifact lifecycle",
	() => {
		test("verifies provenance, independent reopen and workspace history across rebuild", async () => {
			const computer = requireDocker();
			await withFixture(async (f) => {
				const original = await f.workspace.export(f.execution, f.revisionId);
				const expected = expectedArtifact(original.content);

				const firstRun = await runArtifact(f, computer);
				expect(firstRun).toEqual(expected);
				const published = await publishAndVerify(f, firstRun);

				const rebuiltRun = await runArtifact(f, computer);
				expect(rebuiltRun).toEqual(expected);
				const rebuilt = await publishAndVerify(f, rebuiltRun);

				expect(rebuilt.revisionId).not.toBe(published.revisionId);
				expect(rebuilt.sha256).toBe(published.sha256);

				for (const revision of [published, rebuilt]) {
					const reopened = await f.workspace.export(
						f.execution,
						revision.revisionId,
					);
					expect(reopened.content.toString("utf8")).toBe(expected.text);
					expect(reopened.digest).toBe(expected.sha256);
				}
				const history = await f.workspace.history(
					f.execution,
					f.projectId,
					ARTIFACT_PATH,
				);
				expect(history).toHaveLength(2);
				for (const row of history) {
					expect(row.publishedAt).not.toBeNull();
					expect(row.digest).toBe(expected.sha256);
					expect(row.provenance.inputs).toEqual([f.revisionId]);
				}
				const current = history.find((row) => row.current);
				expect(current?.revisionId).toBe(rebuilt.revisionId);
				expect(current?.baseId).toBe(published.revisionId);

				const reopenedOriginal = await f.workspace.export(
					f.execution,
					f.revisionId,
				);
				expect(reopenedOriginal.digest).toBe(f.sha256);
				expect(reopenedOriginal.content.toString("utf8")).toBe(
					original.content.toString("utf8"),
				);
			});
		}, 60000);

		test("authorization withdrawal before output release and before publication blocks release and leaves no artifact", async () => {
			const computer = requireDocker();
			await withFixture(async (f) => {
				let releasing = false;
				await expect(
					runArtifact(f, computer, async (phase) => {
						if (phase === "release") {
							releasing = true;
							await f.db`update identity_goal set state='revoked'
								where person_id=${f.execution.personId}
								and workspace_id=${f.execution.workspaceId}
								and goal_id=${f.execution.goalId}`;
						}
						await requireAuthority(f);
					}),
				).rejects.toThrow("Authorization withdrawn");
				expect(releasing).toBe(true);
				const [published] =
					await f.db`select count(*)::int as total from workspace_revision where project_id=${f.projectId} and path=${ARTIFACT_PATH}`;
				expect(published.total).toBe(0);

				await expect(
					f.workspace.export(f.execution, f.revisionId),
				).rejects.toThrow("Workspace access denied");
			});

			await withFixture(async (f) => {
				const computed = await runArtifact(f, computer);

				await f.db`update identity_goal set work=false
					where person_id=${f.execution.personId}
					and workspace_id=${f.execution.workspaceId}
					and goal_id=${f.execution.goalId}`;

				await expect(publishAndVerify(f, computed)).rejects.toThrow(
					"Authorization withdrawn",
				);

				const [published] =
					await f.db`select count(*)::int as total from workspace_revision where project_id=${f.projectId} and path=${ARTIFACT_PATH}`;
				expect(published.total).toBe(0);
			});
		}, 60000);
	},
);
