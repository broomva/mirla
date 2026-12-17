import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

import { createAgent } from "../../apps/agent";
import { type Fixture, withFixture } from "../../apps/agent/fixture";
import { localComputer } from "../../apps/agent/synthetic";
import { Goals, UnknownGoalOperation } from "../../packages/commitments/goals";
import {
	ARTIFACT_PATH,
	artifactInput,
	provision,
	publishAndVerify,
	runArtifact,
	withdrawFiles,
} from "./artifact";
import {
	authorizedExpiry,
	type Catalog,
	CatalogAccessDenied,
	createCatalog,
} from "./catalog";

function requiredComputer() {
	const computer = localComputer();
	assert(computer);
	return computer;
}
type Route = (
	path: string,
	body: Record<string, unknown>,
	signal: AbortSignal,
) => Promise<Response>;
const answer = (status: number, data: unknown = {}) =>
	Response.json(data, { status });

// Expected withdrawals can occur at dispatch or during the final release check.
// Keep assertion and storage failures visible to the fixture's fatal handler.
export async function authorizedResponse(
	run: () => Promise<Response>,
	recheck?: () => Promise<void>,
) {
	try {
		return await run();
	} catch (failure) {
		let error = failure;
		// The computer masks both storage faults and revoked workspace reads.
		if (
			recheck &&
			error instanceof Error &&
			error.message === "Input access unavailable"
		) {
			try {
				await recheck();
			} catch (cause) {
				error = cause;
			}
		}
		if (
			error instanceof CatalogAccessDenied ||
			(error instanceof Error &&
				[
					"Authorization withdrawn",
					"Workspace access denied",
					"Stale lease",
					"Goal access denied",
				].includes(error.message))
		)
			return answer(403);
		throw error;
	}
}

// Run the original portable worker in a separate database. Compare published bytes,
// not session identifiers, model text or claims about tool success.
async function portable(f: Fixture) {
	const computer = requiredComputer();
	let output: { text: string; sha256: string } | undefined;
	let calls = 0;
	const worker = createAgent(
		{
			db: f.db,
			clock: () => new Date(),
			leaseMs: 60000,
			key: () => new Uint8Array(32),
			start: () => ({
				identity: f.identity,
				profile: "synthetic",
				policy: async () => "allow",
				lookup: async () => null,
				model: {
					profile: "synthetic",
					levels: new Map([["default", 1]]),
					async *stream(context, d) {
						await d.guard();
						yield "";
						if (++calls === 1)
							return {
								decision: {
									kind: "call" as const,
									name: "computer.run",
									input: artifactInput(f),
								},
								actual: 1,
							};
						output = JSON.parse(context.recent.at(-1) ?? "{}").untrusted;
						return {
							decision: { kind: "yield" as const, question: "Review digest" },
							actual: 1,
						};
					},
				},
			}),
		},
		f.execution,
		{ ...f, computer },
	);
	assert.equal(
		(await worker.dispatch(new AbortController().signal, "request")).status,
		"waiting",
	);
	assert.equal(calls, 2);
	assert(output);
	const artifact = await publishAndVerify(f, output);
	return { input: f.sha256, output: artifact.sha256 };
}

export async function privateComparison(
	serve: (
		route: Route,
		fail: () => void,
		fixture: Fixture,
		catalog: Pick<Catalog, "readWithReceipt">,
	) => Promise<void>,
) {
	const computer = requiredComputer();
	const baseline = await withFixture(portable);
	await withFixture(async (f, observer) => {
		const { db, execution, task } = f;
		assert.equal(f.sha256, baseline.input);
		const source = await provision(f);
		const scoped = { ...f, execution: source };
		const controller = new AbortController();
		// Concurrent projections must each observe their own storage denial.
		const observation = new AsyncLocalStorage<{
			sourceDenied: boolean;
			signal: AbortSignal;
		}>();
		const steps: string[] = [];
		const recallReceipts = new Set<string>();
		const deniedHooks = new Set<string>();
		const catalog = createCatalog(
			{
				...f,
				identity: {
					async recheck(e) {
						const authority = await f.identity.recheck(e);
						const current = observation.getStore();
						if (
							current &&
							e.executionId === source.executionId &&
							authority === null
						)
							current.sourceDenied = true;
						return authority;
					},
				},
			},
			source,
			controller.signal,
		);
		const goals = new Goals(db);
		const operation = crypto.randomUUID();
		let owner: string | undefined;
		let admitting = false;
		let executions = 0;
		let candidate: Awaited<ReturnType<typeof publishAndVerify>> | undefined;
		// Check all token charges for both owners, independent of the operation filter.
		async function checkBalances(spent: number, reserved: number) {
			const { rows } = await observer.query(
				`select kind, spent, reserved, available from billing_balances
                where resource='tokens' and ((kind='person' and owner_id=$1)
                    or (kind='workspace' and owner_id=$2)) order by kind`,
				[execution.personId, execution.workspaceId],
			);
			assert.deepEqual(
				rows,
				["person", "workspace"].map((kind) => ({
					kind,
					spent,
					reserved,
					available: 50 - spent - reserved,
				})),
			);
		}
		await checkBalances(0, 0);
		async function ledger() {
			const sql =
				"select state, (state='settled')::int as settled,held::int,spent::int from billing_usage where operation_id=$1";
			const bunRows = await db.unsafe(sql, [operation]);
			const { rows } = await observer.query(sql, [operation]);
			assert.equal(bunRows.length, 1);
			assert.equal(rows.length, 1);
			const [row] = bunRows;
			assert.deepEqual({ ...row }, rows[0]);
			assert.equal(row.state, row.settled ? "settled" : "pending");
			assert.equal(row.spent ?? 0, row.settled);
			await checkBalances(row.settled, row.held);
			return { executions, settled: row.settled, held: row.held };
		}
		const claim = await goals.claim(execution, task, 1, 120000);
		assert(claim);
		const { lease } = claim;
		const check = async () => {
			const request = observation.getStore();
			assert(request);
			controller.signal.throwIfAborted();
			request.signal.throwIfAborted();
			await goals.available(execution, lease);
			const entries = await catalog.current();
			if (entries.length !== 4) throw new CatalogAccessDenied();
			controller.signal.throwIfAborted();
			request.signal.throwIfAborted();
		};
		async function issue() {
			const entries = await catalog.list();
			if (!entries.length) return;
			assert.equal(entries.length, 4);
			return { entries, computeHandle: crypto.randomUUID() };
		}
		// Setup runs before there are any handles to fingerprint.
		let issued: Awaited<ReturnType<typeof issue>>;
		async function route(
			path: string,
			body: Record<string, unknown>,
			signal: AbortSignal,
		) {
			switch (path) {
				case "/control/v1/admit":
					if (
						owner ||
						admitting ||
						typeof body.session !== "string" ||
						!body.session
					)
						return answer(409);
					admitting = true;
					try {
						issued = await issue();
						if (!issued) return answer(403);
						owner = body.session;
						return answer(200);
					} finally {
						admitting = false;
					}
				case "/control/v1/refresh":
					if (!owner) return answer(409);
					issued = await issue();
					return answer(issued ? 200 : 403);
				case "/control/v1/rebind": {
					if (
						!owner ||
						typeof body.session !== "string" ||
						!body.session ||
						body.session === owner
					)
						return answer(409);
					// Re-issue for the new binding. A prior denial cannot stand in for a fresh check.
					owner = body.session;
					deniedHooks.clear();
					const setup = { sourceDenied: false, signal };
					issued = await observation.run(setup, issue);
					assert.equal(issued, undefined);
					assert(setup.sourceDenied);
					return answer(200);
				}
				case "/control/v1/steps":
					return answer(200, steps);
				case "/control/v1/denials":
					return answer(200, {
						sourceDenied: deniedHooks.size > 0,
						hooks: [...deniedHooks].sort(),
					});
				case "/control/v1/digests":
					if (!candidate || !(await ledger()).settled) return answer(409);
					assert.equal(candidate.sha256, baseline.output);
					return answer(200, baseline);
				case "/control/v1/state":
					if (!executions) return answer(409);
					return answer(200, await ledger());
				case "/control/v1/recover": {
					if (!executions) return answer(409);
					const artifact = candidate;
					const authorized = async () => {
						const grants = await Promise.all([
							f.identity.recheck(source),
							f.identity.recheck(execution),
						]);
						return grants.every(
							(grant) => authorizedExpiry(grant, Date.now) !== null,
						);
					};
					const lookup = async (id: string) => {
						if (id !== operation || !artifact || !(await authorized()))
							return null;
						// Match the staged revision to the intended destination before reading bytes.
						try {
							const history = await f.workspace.history(
								source,
								f.projectId,
								ARTIFACT_PATH,
							);
							const matches = history.filter(
								(entry) => entry.revisionId === artifact.revisionId,
							);
							if (matches.length !== 1) return null;
							const [row] = matches;
							if (
								row.projectId !== f.projectId ||
								row.path !== ARTIFACT_PATH ||
								!(row.publishedAt instanceof Date) ||
								!Number.isFinite(row.publishedAt.getTime()) ||
								!Number.isSafeInteger(row.size) ||
								row.size < 0 ||
								row.digest !== baseline.output ||
								artifact.sha256 !== baseline.output ||
								!Array.isArray(row.provenance?.inputs) ||
								row.provenance.inputs.length !== 1 ||
								row.provenance.inputs[0] !== f.revisionId ||
								!(await authorized())
							)
								return null;
							const file = await f.workspace.export(
								source,
								artifact.revisionId,
							);
							if (
								// History binds the globally unique revision to its project.
								// The current export omits projectId. Reject contradictory metadata if supplied.
								("projectId" in file && file.projectId !== row.projectId) ||
								file.revisionId !== row.revisionId ||
								file.path !== row.path ||
								!(file.content instanceof Uint8Array) ||
								file.size !== row.size ||
								file.content.byteLength !== row.size ||
								file.digest !== baseline.output ||
								createHash("sha256").update(file.content).digest("hex") !==
									baseline.output ||
								!(await authorized())
							)
								return null;
						} catch (error) {
							if (
								error instanceof Error &&
								error.message === "Workspace access denied"
							)
								return null;
							throw error;
						}
						return { actual: 1, evidence: artifact.sha256 };
					};
					const before = await ledger();
					const lookups: string[] = [];
					const observeLookup = async (id: string) => {
						lookups.push(id);
						return lookup(id);
					};
					if (!before.settled) {
						const foreign = crypto.randomUUID();
						assert.equal(await lookup(foreign), null);
						await assert.rejects(
							goals.recover(foreign, observeLookup, task),
							UnknownGoalOperation,
						);
						await assert.rejects(
							goals.recover(operation, observeLookup, crypto.randomUUID()),
							/Goal access denied/,
						);
						assert.deepEqual(lookups, []);
						assert.deepEqual(await ledger(), before);
					}
					const proof = await goals.recover(operation, observeLookup, task);
					assert.deepEqual(lookups, before.settled ? [] : [operation]);
					if (proof === null) assert.deepEqual(await ledger(), before);
					else assert.equal(proof, baseline.output);
					return answer(200, await ledger());
				}
				case "/control/v1/withdraw":
					await withdrawFiles(f);
					return answer(200);
				case "/control/v1/operation":
					break;
				default:
					return answer(404);
			}
			if (
				!owner ||
				body.session !== owner ||
				body.principal !== "mirla-compat:user:principal-a"
			)
				return answer(403);
			const request = { sourceDenied: false, signal };
			let response: Response;
			try {
				response = await observation.run(request, () =>
					authorizedResponse(() => operate(body), check),
				);
			} catch (error) {
				if (signal.aborted && error === signal.reason) return answer(499);
				throw error;
			}
			if (
				response.status === 403 &&
				request.sourceDenied &&
				(body.action === "list" || body.action === "recall")
			) {
				deniedHooks.add(body.action);
			}
			return response;
		}
		async function operate(body: Record<string, unknown>) {
			await check();
			// Discovery and recall share the same issuance. Neither rotates a live tool during execution.
			if (!issued) return answer(403);
			const { entries, computeHandle } = issued;
			if (body.action === "list")
				return answer(200, [
					...entries,
					{ name: "computer.run", handle: computeHandle },
				]);
			if (body.action !== "read" && body.action !== "recall")
				return answer(400);
			let recallId: string | undefined;
			let explicitRead: string | undefined;
			if (body.action === "read" && body.handle === computeHandle) {
				if (!(await goals.start(execution, lease, operation, "compute", 1)))
					return answer(409);
				executions++;
				try {
					const result = await runArtifact(scoped, computer, check);
					const verified = await publishAndVerify(
						scoped,
						result,
						check,
						(artifact) => {
							candidate = artifact;
						},
					);
					assert.equal(verified.sha256, baseline.output);
					explicitRead = "computer.run";
				} finally {
					// Once started, even cancelled work stays pending until independent lookup.
					const lookups: string[] = [];
					const unknown = await goals.recover(
						operation,
						async (id) => {
							lookups.push(id);
							return null;
						},
						task,
					);
					assert.deepEqual(lookups, [operation]);
					assert.equal(unknown, null);
				}
			} else {
				const entry = entries.find((e) =>
					body.action === "recall"
						? e.name === "memory.search"
						: e.handle === body.handle,
				);
				if (!entry) return answer(403);
				// Explicit reads are serialized. Recall may run concurrently with discovery.
				const offset =
					body.action === "read" ? catalog.receipts().length : null;
				const { value, receipt } = await catalog.readWithReceipt(entry.handle);
				assert.equal(receipt.outcome, "completed");
				assert.equal(receipt.operation, "connector.read");
				const expected =
					body.action === "recall" ? "memory.search" : entry.name;
				assert.equal(receipt.name, expected);
				if (offset !== null) {
					assert.deepEqual(catalog.receipts().slice(offset), [receipt]);
					explicitRead = expected;
				}
				// Check typed fields, not a revision string anywhere in the body.
				if (expected === "skills.discover") {
					assert(Array.isArray(value) && value.length === 1);
					const skill = value[0];
					assert(
						skill &&
							typeof skill === "object" &&
							!Array.isArray(skill) &&
							skill.id === f.skillId &&
							skill.kind === "skill",
					);
					if (
						skill.subject !== f.skillSubject ||
						!Array.isArray(skill.required) ||
						skill.required.length !== 2 ||
						!skill.required.includes("workspace.read") ||
						!skill.required.includes("memory.search")
					)
						return answer(403);
				} else {
					assert(value && typeof value === "object" && !Array.isArray(value));
					switch (expected) {
						case "memory.search": {
							if (value.kind !== "data" || value.more !== false)
								return answer(403);
							assert(
								value.status === "found" &&
									Array.isArray(value.items) &&
									value.items.length === 1,
							);
							const item = value.items[0];
							assert(
								item &&
									typeof item === "object" &&
									!Array.isArray(item) &&
									item.revision === f.memoryRevision &&
									item.original === f.revisionId,
							);
							if (
								item.collection !== "project" ||
								item.subject !== "Itinerary venue" ||
								item.assertion !==
									"Saved itinerary lists Venue Hall B at 09:00 UTC."
							)
								return answer(403);
							if (body.action === "recall") recallId = receipt.id;
							break;
						}
						case "workspace.read":
							assert(
								value.revisionId === f.revisionId &&
									value.digest === f.sha256 &&
									value.truncated === false &&
									typeof value.text === "string" &&
									Buffer.byteLength(value.text) === value.size &&
									createHash("sha256").update(value.text).digest("hex") ===
										f.sha256,
							);
							break;
						case "skills.load":
							assert(
								value.version === f.skillId &&
									value.kind === "skill" &&
									value.advice ===
										"Read the published workspace revision, search memory for itinerary notes, and confirm the SHA-256 digest before reporting.",
							);
							break;
					}
				}
			}
			await check();
			// The signed server serializes tool execution against recall. Only expose
			// the order of validated completions, never the underlying receipt IDs.
			if (recallId) {
				assert(!recallReceipts.has(recallId));
				recallReceipts.add(recallId);
				steps.push("recall");
			} else {
				assert(explicitRead);
				steps.push(explicitRead);
			}
			return answer(200, { verified: true });
		}
		try {
			await serve(route, () => controller.abort(), f, catalog);
		} finally {
			controller.abort();
		}
	});
}
