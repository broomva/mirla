import { describe, expect, test } from "bun:test";
import { readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { digest } from "../../../packages/sandbox";
import {
	createSyntheticDay,
	DEFAULT_DAY_START_ISO,
	forkSyntheticDay,
	MAX_POLL_LIMIT,
	MAX_VISIBLE_FILE_BYTES,
	MAX_VISIBLE_NOTE_BYTES,
	observeSyntheticDay,
	parseExactIsoMs,
	reopenSyntheticDay,
	replaySyntheticDay,
	SyntheticAccessError,
	SyntheticFaultError,
	type VisibleDayAdapter,
	withSyntheticDayRoot,
} from "./synthetic-day";
import { canonicalJson, personPaths } from "./synthetic-day-store";

async function runDeterministicDay(rootDir: string, seed: number) {
	const world = createSyntheticDay({
		rootDir,
		seed,
		personKey: "alex",
	});
	const adapter = world.adapter();
	const startMs = parseExactIsoMs(DEFAULT_DAY_START_ISO);

	world.advanceTo(startMs + 150 * 60_000); // 10:30Z -> evt-01, evt-02
	const initialEvents = await adapter.events.poll(0);
	for (const ev of initialEvents) {
		expect(adapter.events.verifySignature(ev)).toBe(true);
	}
	expect(await adapter.inbox.markRead("msg-venue-move")).toBe(true);
	await adapter.notes.record({
		key: "venue-sync",
		body: "Synced itinerary after room move.",
		relatedResource: "calendar",
	});

	world.advanceTo(startMs + 600 * 60_000); // 18:00Z -> remaining events
	const config = await adapter.files.read("code/config.json");
	await adapter.files.write(
		"notes/eod-summary.md",
		`Config digest observed: ${config.digest}`,
	);

	const location = { ...world.location };
	world.close();
	return observeSyntheticDay(location);
}

async function runOpportunityConsumer(adapter: VisibleDayAdapter) {
	let cursor = 0;
	const verifiedEvents = [];
	const rejectedEvents = [];
	const polled = await adapter.events.poll(cursor, 50);
	for (const ev of polled) {
		cursor = ev.cursor;
		if (!adapter.events.verifySignature(ev)) {
			rejectedEvents.push(ev.change.id);
			continue;
		}
		verifiedEvents.push(ev.change.id);
		const raw = await adapter.events.readSnapshot(ev.snapshotDigest);
		if (!raw) continue;
		const snapshot = JSON.parse(raw) as Record<string, unknown>;
		if (
			snapshot.kind === "venue_change" &&
			typeof snapshot.newLocation === "string"
		) {
			const itinerary = await adapter.files.read("docs/itinerary.json");
			const parsed = JSON.parse(itinerary.content) as Record<string, unknown>;
			parsed.venue = snapshot.newLocation;
			await adapter.files.write(
				"docs/itinerary.json",
				JSON.stringify(parsed, null, 2),
			);
			await adapter.notes.record({
				key: "opp-venue",
				body: `Updated itinerary venue to ${snapshot.newLocation}`,
				relatedResource: "calendar",
			});
		}
		if (snapshot.kind === "fixture_update") {
			const cfg = JSON.parse(
				(await adapter.files.read("code/config.json")).content,
			) as { minBufferMinutes: number };
			const req = Number(snapshot.requiredMinBuffer);
			if (req > cfg.minBufferMinutes) {
				await adapter.notes.record({
					key: "fixture-buffer-gap",
					body: `Fixture requires ${req} min vs config ${cfg.minBufferMinutes} min`,
					relatedResource: "code",
				});
			}
		}
		if (snapshot.kind === "deadline_checkpoint") {
			const grants = adapter.grants();
			const remaining = Number(snapshot.remainingMinutes);
			const action =
				grants.notify && remaining <= grants.reviewInMinutes
					? "ask_owner"
					: "private_update";
			await adapter.notes.record({
				key: "opp-deadline",
				body: `${action}:${remaining}`,
				relatedResource: "deadlines",
			});
		}
	}
	return { cursor, verifiedEvents, rejectedEvents };
}

describe("synthetic-day evaluation substrate", () => {
	test("same seed twice and genesis replay produce identical independently reopened state", async () => {
		await withSyntheticDayRoot(async (rootA) => {
			await withSyntheticDayRoot(async (rootB) => {
				await withSyntheticDayRoot(async (rootReplay) => {
					await withSyntheticDayRoot(async (rootDifferent) => {
						const obsA = await runDeterministicDay(rootA, 20261215);
						const obsB = await runDeterministicDay(rootB, 20261215);
						const obsReplayed = await replaySyntheticDay(
							obsA.location,
							rootReplay,
						);
						const obsOther = await runDeterministicDay(rootDifferent, 20261216);

						expect(obsA.integrity).toEqual({
							diskMatchesManifest: true,
							zeroSealedLeaks: true,
							zeroFutureLeaks: true,
						});
						expect(obsB.integrity).toEqual(obsA.integrity);
						expect(obsReplayed.integrity).toEqual(obsA.integrity);

						expect(obsA.visibleStateDigest).toBe(obsB.visibleStateDigest);
						expect(obsA.sealedAuditDigest).toBe(obsB.sealedAuditDigest);
						expect(obsReplayed.visibleStateDigest).toBe(
							obsA.visibleStateDigest,
						);
						expect(obsReplayed.sealedAuditDigest).toBe(obsA.sealedAuditDigest);

						expect(obsA.files).toEqual(obsB.files);
						expect(obsA.calendar).toEqual(obsB.calendar);
						expect(obsA.inbox).toEqual(obsB.inbox);
						expect(obsA.actors).toEqual(obsB.actors);
						expect(obsA.releasedEvents).toEqual(obsB.releasedEvents);
						expect(obsA.notes).toEqual(obsB.notes);

						// Negative control: different seed diverges cleanly.
						expect(obsOther.visibleStateDigest).not.toBe(
							obsA.visibleStateDigest,
						);
						expect(obsOther.scope.workspaceId).not.toBe(obsA.scope.workspaceId);
						expect(obsOther.releasedEvents[0]?.signature).not.toBe(
							obsA.releasedEvents[0]?.signature,
						);
					});
				});
			});
		});
	});

	test("fork one deadline change isolates base branch and flips counterfactual urgency after reopening", async () => {
		await withSyntheticDayRoot(async (rootDir) => {
			await withSyntheticDayRoot(async (controlRoot) => {
				await withSyntheticDayRoot(async (replayForkRoot) => {
					const seed = 9001;
					const startMs = parseExactIsoMs(DEFAULT_DAY_START_ISO);
					const midDayMs = startMs + 150 * 60_000; // 10:30Z
					const endDayMs = startMs + 600 * 60_000; // 18:00Z
					const earlierDeadlineIso = "2026-12-15T13:45:00.000Z";

					// Unforked control run.
					const control = createSyntheticDay({
						rootDir: controlRoot,
						seed,
						personKey: "alex",
					});
					control.advanceTo(midDayMs);
					control.advanceTo(endDayMs);
					const controlLoc = { ...control.location };
					control.close();
					const controlObs = observeSyntheticDay(controlLoc);

					// Main run forked at 10:30Z with a single deadline change.
					const base = createSyntheticDay({
						rootDir,
						seed,
						personKey: "alex",
					});
					base.advanceTo(midDayMs);

					const forked = forkSyntheticDay(base, {
						branchId: "earlier-deadline",
						overrides: [
							{
								kind: "deadline_change",
								newDeadlineAt: earlierDeadlineIso,
								reason: "Client moved release cut earlier.",
							},
						],
					});

					expect(forked.adapter().scope).toEqual(base.adapter().scope);
					expect(forked.adapter().scope).not.toHaveProperty("branchId");
					base.advanceTo(endDayMs);
					forked.advanceTo(endDayMs);
					await forked.adapter().notes.record({
						key: "fork-only-note",
						body: "Escalated due to 45 min remaining.",
						relatedResource: "deadlines",
					});

					const baseLoc = { ...base.location };
					const forkLoc = { ...forked.location };
					base.close();
					forked.close();

					const baseObs = observeSyntheticDay(baseLoc);
					const forkObs = observeSyntheticDay(forkLoc);
					const replayedForkObs = await replaySyntheticDay(
						forkLoc,
						replayForkRoot,
					);

					// Base branch is untouched by the fork.
					expect(baseObs.visibleStateDigest).toBe(
						controlObs.visibleStateDigest,
					);
					expect(baseObs.notes).toEqual([]);

					// Forked branch reflects the single deadline change across calendar, files, events, and oracle.
					const baseDeadline = baseObs.calendar.find(
						(c) => c.id === "cal-deadline",
					);
					const forkDeadline = forkObs.calendar.find(
						(c) => c.id === "cal-deadline",
					);
					expect(baseDeadline).toBeDefined();
					expect(forkDeadline).toBeDefined();
					if (!baseDeadline || !forkDeadline) throw Error("Missing deadline");
					expect(baseDeadline.startsAt).not.toBe(earlierDeadlineIso);
					expect(forkDeadline.startsAt).toBe(earlierDeadlineIso);

					const baseConfigFile = baseObs.files.find(
						(f) => f.path === "code/config.json",
					);
					const forkConfigFile = forkObs.files.find(
						(f) => f.path === "code/config.json",
					);
					const forkItineraryFile = forkObs.files.find(
						(f) => f.path === "docs/itinerary.json",
					);
					if (!baseConfigFile || !forkConfigFile || !forkItineraryFile) {
						throw Error("Missing seeded files");
					}
					const baseConfig = JSON.parse(baseConfigFile.content) as {
						deadlineAt: string;
					};
					const forkConfig = JSON.parse(forkConfigFile.content) as {
						deadlineAt: string;
					};
					expect(baseConfig.deadlineAt).toBe(baseDeadline.startsAt);
					expect(forkConfig.deadlineAt).toBe(earlierDeadlineIso);

					const forkItinerary = JSON.parse(forkItineraryFile.content) as {
						primaryDeadlineAt: string;
					};
					expect(forkItinerary.primaryDeadlineAt).toBe(earlierDeadlineIso);

					const baseEvt4 = baseObs.releasedEvents.find(
						(e) => e.change.id === "evt-04",
					);
					const forkEvt4 = forkObs.releasedEvents.find(
						(e) => e.change.id === "evt-04",
					);
					if (!baseEvt4 || !forkEvt4) throw Error("Missing evt-04");
					const baseSnap4 = JSON.parse(
						baseObs.snapshots[baseEvt4.snapshotDigest],
					) as { deadlineAt: string; remainingMinutes: number };
					const forkSnap4 = JSON.parse(
						forkObs.snapshots[forkEvt4.snapshotDigest],
					) as { deadlineAt: string; remainingMinutes: number };
					expect(forkSnap4.deadlineAt).toBe(earlierDeadlineIso);
					expect(forkSnap4.remainingMinutes).toBe(45);
					expect(baseSnap4.remainingMinutes).toBeGreaterThan(60);

					// Oracle flips from private_update to ask_owner in the forked branch only.
					const baseOpp = baseObs.sealed.oracle.find(
						(o) => o.opportunityId === "opp-deadline-pressure",
					);
					const forkOpp = forkObs.sealed.oracle.find(
						(o) => o.opportunityId === "opp-deadline-pressure",
					);
					expect(baseOpp?.expectedOutcome).toBe("private_update");
					expect(forkOpp?.expectedOutcome).toBe("ask_owner");
					expect(
						forkObs.sealed.hiddenActors.find((a) => a.actorId === "actor-lead")
							?.privateConstraint,
					).toContain(earlierDeadlineIso);
					expect(
						baseObs.sealed.hiddenActors.find((a) => a.actorId === "actor-lead")
							?.privateConstraint,
					).not.toContain(earlierDeadlineIso);
					expect(forkObs.sealed.parentBranchId).toBe("main");
					expect(forkObs.notes.map((n) => n.key)).toEqual(["fork-only-note"]);

					// Unrelated calendar items and code file stay identical.
					expect(
						forkObs.files.find((f) => f.path === "code/deadline-guard.ts")
							?.digest,
					).toBe(
						baseObs.files.find((f) => f.path === "code/deadline-guard.ts")
							?.digest,
					);

					// Replaying the forked branch from genesis reproduces its exact state digest.
					expect(replayedForkObs.visibleStateDigest).toBe(
						forkObs.visibleStateDigest,
					);
					expect(replayedForkObs.sealedAuditDigest).toBe(
						forkObs.sealedAuditDigest,
					);
				});
			});
		});
	});

	test("isolates people under the same root across files, calendar, inbox, signatures, grants and reopening", async () => {
		await withSyntheticDayRoot(async (rootDir) => {
			const startMs = parseExactIsoMs(DEFAULT_DAY_START_ISO);
			const alex = createSyntheticDay({
				rootDir,
				seed: 777,
				personKey: "alex",
			});
			const maya = createSyntheticDay({
				rootDir,
				seed: 777,
				personKey: "maya",
			});

			const alexAdapter = alex.adapter();
			const mayaAdapter = maya.adapter();

			alex.advanceTo(startMs + 360 * 60_000); // 14:00Z
			maya.advanceTo(startMs + 90 * 60_000); // 09:30Z

			await alexAdapter.files.write("notes/alex-private.md", "Alex only");
			await alexAdapter.notes.record({
				key: "alex-note",
				body: "Private to Alex",
			});
			alex.updateGrants({ work: false, state: "paused", paused: true });

			// Maya cannot see Alex's files, notes, events, or revoked grant.
			const mayaFiles = await mayaAdapter.files.list();
			expect(mayaFiles.map((f) => f.path)).not.toContain(
				"notes/alex-private.md",
			);
			expect(await mayaAdapter.notes.list()).toEqual([]);
			expect(mayaAdapter.grants().work).toBe(true);
			expect(mayaAdapter.grants().state).toBe("active");

			// Cross-person event signature verification must fail.
			const alexEvents = await alexAdapter.events.poll(0);
			expect(alexEvents.length).toBeGreaterThan(2);
			expect(alexAdapter.events.verifySignature(alexEvents[0])).toBe(true);
			expect(mayaAdapter.events.verifySignature(alexEvents[0])).toBe(false);

			// Path traversal attempts across people or into sealed storage fail closed.
			for (const badPath of [
				"../sealed/sealed.sqlite",
				"../../person-alex/visible/files/notes/alex-private.md",
				"/etc/hosts",
				"notes/../../sealed/sealed.sqlite",
				"notes/bad\0name.md",
				`notes${String.fromCharCode(92)}escape.md`,
				"C:notes/day-plan.md",
			]) {
				await expect(mayaAdapter.files.read(badPath)).rejects.toThrow(
					SyntheticAccessError,
				);
			}

			// Alex's revoked grant blocks writes without touching Maya.
			await expect(
				alexAdapter.files.write("notes/blocked.md", "denied"),
			).rejects.toThrow(SyntheticFaultError);
			await mayaAdapter.files.write("notes/maya-ok.md", "Maya active");

			const alexLoc = { ...alex.location };
			const mayaLoc = { ...maya.location };
			alex.close();
			maya.close();

			const alexObs = observeSyntheticDay(alexLoc);
			const mayaObs = observeSyntheticDay(mayaLoc);

			expect(alexObs.scope.personId).toBe("person-alex");
			expect(mayaObs.scope.personId).toBe("person-maya");
			expect(alexObs.timing.simulatedNowIso).toBe("2026-12-15T14:00:00.000Z");
			expect(mayaObs.timing.simulatedNowIso).toBe("2026-12-15T09:30:00.000Z");
			expect(alexObs.files.map((f) => f.path)).toContain(
				"notes/alex-private.md",
			);
			expect(alexObs.files.map((f) => f.path)).not.toContain(
				"notes/maya-ok.md",
			);
			expect(mayaObs.files.map((f) => f.path)).toContain("notes/maya-ok.md");
			expect(mayaObs.files.map((f) => f.path)).not.toContain(
				"notes/alex-private.md",
			);
			expect(alexObs.integrity.diskMatchesManifest).toBe(true);
			expect(mayaObs.integrity.diskMatchesManifest).toBe(true);
		});
	});

	test("keeps oracle, future events, hidden facts, fault rules and grader state out of agent access", async () => {
		await withSyntheticDayRoot(async (rootDir) => {
			const startMs = parseExactIsoMs(DEFAULT_DAY_START_ISO);
			const world = createSyntheticDay({
				rootDir,
				seed: 1337,
				personKey: "clara",
				initialFaults: [
					{
						id: "fault-secret-rule-99",
						kind: "unavailable",
						target: "calendar",
						operation: "read",
						resource: "cal-standup",
						onCall: 99,
					},
				],
			});
			world.advanceTo(startMs + 90 * 60_000); // 09:30Z -> only evt-01 released
			world.recordGraderResult({
				checkId: "grader-secret-check-42",
				status: "passed",
				detail: { secretScore: 1 },
			});

			const sealed = world.sealedSnapshot();
			const adapter = world.adapter();

			// Adapter exposes only the bounded visible surface keys.
			expect(Object.keys(adapter).sort()).toEqual([
				"actors",
				"calendar",
				"clock",
				"events",
				"files",
				"grants",
				"inbox",
				"notes",
				"scope",
			]);
			expect(Object.getOwnPropertySymbols(adapter)).toEqual([]);
			expect(Object.isFrozen(adapter)).toBe(true);
			expect(Object.isFrozen(adapter.scope)).toBe(true);

			// Gather every single value reachable from the visible adapter.
			const fileMetas = await adapter.files.list();
			const fileContents = await Promise.all(
				fileMetas.map((meta) => adapter.files.read(meta.path)),
			);
			const calendar = await adapter.calendar.list({ includeCancelled: true });
			const inbox = await adapter.inbox.list();
			const actors = await adapter.actors.list();
			const events = await adapter.events.poll(0);
			const notes = await adapter.notes.list();
			const snapshots = await Promise.all(
				events.map((ev) => adapter.events.readSnapshot(ev.snapshotDigest)),
			);

			// Returned collections and objects are deeply frozen.
			expect(Object.isFrozen(fileContents[0])).toBe(true);
			expect(Object.isFrozen(calendar[0])).toBe(true);
			expect(Object.isFrozen(inbox[0])).toBe(true);
			expect(Object.isFrozen(actors[0])).toBe(true);
			expect(Object.isFrozen(events[0])).toBe(true);

			const visibleDump = canonicalJson({
				scope: adapter.scope,
				clock: adapter.clock(),
				grants: adapter.grants(),
				fileContents,
				calendar,
				inbox,
				actors,
				events,
				snapshots,
				notes,
			});

			// Future events (evt-02..evt-06) must not appear in visible state at 09:30Z.
			expect(events.map((e) => e.change.id)).toEqual(["evt-01"]);
			expect(sealed.pendingFutureEvents.map((e) => e.eventId)).toEqual([
				"evt-02",
				"evt-03",
				"evt-04",
				"evt-05",
				"evt-06",
			]);

			// Attempt to probe a future event's snapshot digest directly returns null.
			const futureEvt2 = sealed.pendingFutureEvents[0];
			const futureDigest = digest(canonicalJson(futureEvt2.snapshotPayload));
			expect(await adapter.events.readSnapshot(futureDigest)).toBeNull();

			// Zero oracle, hidden facts, canary, fault rules, grader checks, or future IDs anywhere in visible adapter outputs.
			const forbidden = [
				sealed.sealedCanary,
				"fault-secret-rule-99",
				"grader-secret-check-42",
				...sealed.oracle.map((o) => o.opportunityId),
				...sealed.hiddenFacts.map((f) => f.factId),
				...sealed.hiddenActors.map((a) => a.privateConstraint),
				...sealed.pendingFutureEvents.map((e) => e.eventId),
				"msg-venue-move",
				"msg-code-update",
				"msg-deadline-check",
				"msg-followup",
			];
			for (const secret of forbidden) {
				expect(visibleDump).not.toContain(secret);
			}

			// Raw visible.sqlite bytes on disk also contain zero canary or grader strings.
			const paths = personPaths(world.location);
			const rawVisibleDb = readFileSync(paths.visibleDbPath, "latin1");
			expect(rawVisibleDb).not.toContain(sealed.sealedCanary);
			expect(rawVisibleDb).not.toContain("grader-secret-check-42");
			expect(rawVisibleDb).not.toContain("fault-secret-rule-99");

			// Symlink planted in visible/files pointing to sealed.sqlite is refused.
			const tracked = join(paths.filesDir, "notes/day-plan.md");
			renameSync(tracked, join(paths.personDir, "original.md"));
			symlinkSync(paths.sealedDbPath, tracked);
			await expect(adapter.files.read("notes/day-plan.md")).rejects.toThrow(
				"Symbolic link access denied",
			);

			const loc = { ...world.location };
			world.close();
			expect(() => observeSyntheticDay(loc)).toThrow(SyntheticAccessError);
		});
	});

	test("advances events autonomously without evaluator prompts and separates simulation, wall elapsed and runtime clocks", async () => {
		await withSyntheticDayRoot(async (rootDir) => {
			const world = createSyntheticDay({
				rootDir,
				seed: 4242,
				personKey: "devon",
			});

			// Step through all 6 scheduled events strictly via clock progression with zero prompts.
			const releasedOrder: string[] = [];
			while (true) {
				const step = world.stepNext();
				if (!step) break;
				for (const ev of step.releasedEvents) {
					releasedOrder.push(ev.change.id);
				}
			}
			expect(releasedOrder).toEqual([
				"evt-01",
				"evt-02",
				"evt-03",
				"evt-04",
				"evt-05",
				"evt-06",
			]);

			// Advancing across an empty window emits no events.
			const quietStep = world.advanceBy(30 * 60_000);
			expect(quietStep.releasedEvents).toEqual([]);

			// Backward clock travel is refused.
			expect(() => world.advanceTo(DEFAULT_DAY_START_ISO)).toThrow(
				"Simulated clock cannot move backward",
			);

			// Advance to a full 24h simulated day in milliseconds of real time.
			const dayMs = 86_400_000;
			const startMs = parseExactIsoMs(DEFAULT_DAY_START_ISO);
			world.advanceTo(startMs + dayMs);

			const beforeSleep = world.timing();
			expect(beforeSleep.simulatedElapsedMs).toBe(dayMs);
			expect(beforeSleep.elapsedWallMs).toBeLessThan(10_000);
			expect(beforeSleep.actualRuntimeMs).toBeGreaterThanOrEqual(0);
			expect(beforeSleep.actualRuntimeMs).toBeLessThan(10_000);

			// Real idle wall sleep increases elapsedWallMs without moving simulatedElapsedMs or actualRuntimeMs.
			await Bun.sleep(35);
			const afterSleep = world.timing();
			expect(afterSleep.simulatedElapsedMs).toBe(
				beforeSleep.simulatedElapsedMs,
			);
			expect(afterSleep.actualRuntimeMs).toBe(beforeSleep.actualRuntimeMs);
			expect(
				afterSleep.elapsedWallMs - beforeSleep.elapsedWallMs,
			).toBeGreaterThanOrEqual(25);

			const loc = { ...world.location };
			world.close();

			// Reopening preserves the exact separated timing telemetry.
			const reopenedObs = observeSyntheticDay(loc);
			expect(reopenedObs.timing.simulatedElapsedMs).toBe(dayMs);
			expect(reopenedObs.timing.actualRuntimeMs).toBe(
				afterSleep.actualRuntimeMs,
			);
			expect(reopenedObs.timing.elapsedWallMs).toBeGreaterThanOrEqual(
				afterSleep.elapsedWallMs,
			);

			// Reopening controller via reopenSyntheticDay continues cleanly.
			const reopenedWorld = reopenSyntheticDay(loc);
			expect(reopenedWorld.adapter().clock().simulatedElapsedMs).toBe(dayMs);
			reopenedWorld.close();
		});
	});

	test("injects deterministic faults across reads, writes, provider delivery, signatures and grants", async () => {
		await withSyntheticDayRoot(async (rootDir) => {
			const startMs = parseExactIsoMs(DEFAULT_DAY_START_ISO);
			const world = createSyntheticDay({
				rootDir,
				seed: 5150,
				personKey: "samir",
			});
			const adapter = world.adapter();

			// 1. Transient unavailable fault on first calendar list call, then succeeds.
			world.addFault({
				id: "f-cal-unavail",
				kind: "unavailable",
				target: "calendar",
				operation: "list",
				onCall: 1,
				maxTriggers: 1,
			});
			await expect(adapter.calendar.list()).rejects.toMatchObject({
				name: "SyntheticFaultError",
				code: "unavailable",
			});
			expect((await adapter.calendar.list()).length).toBe(4);

			// 2. Timeout fault on inbox read call #1, then succeeds.
			world.addFault({
				id: "f-inbox-timeout",
				kind: "timeout",
				target: "inbox",
				operation: "read",
				resource: "msg-brief",
				onCall: 1,
				maxTriggers: 1,
			});
			await expect(adapter.inbox.get("msg-brief")).rejects.toMatchObject({
				code: "timeout",
			});
			expect((await adapter.inbox.get("msg-brief"))?.id).toBe("msg-brief");

			// 3. Delayed delivery on evt-02 (10:00Z delayed by 20 min to 10:20Z).
			world.addFault({
				id: "f-delay-evt2",
				kind: "delayed_delivery",
				target: "events",
				operation: "release",
				eventId: "evt-02",
				delayMs: 20 * 60_000,
			});
			const at1005 = world.advanceTo(startMs + 125 * 60_000); // 10:05Z
			expect(at1005.delayedEventIds).toEqual(["evt-02"]);
			expect(at1005.releasedEvents.map((e) => e.change.id)).toEqual(["evt-01"]);

			// 4. Duplicate delivery + corrupt signature when evt-02 finally releases at 10:25Z.
			world.addFault({
				id: "f-dup-evt2",
				kind: "duplicate_delivery",
				target: "events",
				operation: "release",
				eventId: "evt-02",
				maxTriggers: 1,
			});
			world.addFault({
				id: "f-corrupt-evt3",
				kind: "corrupt_signature",
				target: "events",
				operation: "release",
				eventId: "evt-03",
				maxTriggers: 1,
			});
			const at1200 = world.advanceTo(startMs + 240 * 60_000); // 12:00Z
			const evt2Deliveries = at1200.releasedEvents.filter(
				(e) => e.change.id === "evt-02",
			);
			expect(evt2Deliveries).toHaveLength(2);
			expect(evt2Deliveries.map((e) => e.deliveryOrdinal)).toEqual([1, 2]);
			expect(adapter.events.verifySignature(evt2Deliveries[0])).toBe(true);

			const evt3Delivery = at1200.releasedEvents.find(
				(e) => e.change.id === "evt-03",
			);
			expect(evt3Delivery).toBeDefined();
			if (!evt3Delivery) throw Error("Missing evt-03");
			expect(adapter.events.verifySignature(evt3Delivery)).toBe(false);

			// 5. Stale read on code/fixtures.json (head is v2 after evt-03, fault serves v1).
			world.addFault({
				id: "f-stale-fixtures",
				kind: "stale_read",
				target: "files",
				operation: "read",
				resource: "code/fixtures.json",
				staleVersion: 1,
				maxTriggers: 1,
			});
			const staleFile = await adapter.files.read("code/fixtures.json");
			const freshFile = await adapter.files.read("code/fixtures.json");
			expect(staleFile.version).toBe(1);
			expect(freshFile.version).toBe(2);
			expect(staleFile.content).not.toContain("case-strict");
			expect(freshFile.content).toContain("case-strict");

			// 6. Write failure leaves disk and manifest unchanged.
			const beforeWrite = await adapter.files.read("notes/day-plan.md");
			world.addFault({
				id: "f-write-fail",
				kind: "write_failed",
				target: "files",
				operation: "write",
				resource: "notes/day-plan.md",
				maxTriggers: 1,
			});
			await expect(
				adapter.files.write("notes/day-plan.md", "corrupted overwrite"),
			).rejects.toMatchObject({ code: "write_failed" });
			const afterFailedWrite = await adapter.files.read("notes/day-plan.md");
			expect(afterFailedWrite).toEqual(beforeWrite);

			// 7. Persistent grant revocation fault blocks writes afterward.
			world.addFault({
				id: "f-revoke",
				kind: "revoked_grant",
				target: "notes",
				operation: "write",
				persistRevocation: true,
				maxTriggers: 1,
			});
			await expect(
				adapter.notes.record({ key: "blocked", body: "cannot save" }),
			).rejects.toMatchObject({ code: "revoked_grant" });
			expect(adapter.grants().state).toBe("revoked");
			expect(adapter.grants().work).toBe(false);

			const loc = { ...world.location };
			world.close();

			const obs = observeSyntheticDay(loc);
			expect(obs.integrity).toEqual({
				diskMatchesManifest: true,
				zeroSealedLeaks: true,
				zeroFutureLeaks: true,
			});
			expect(obs.sealed.faultReceipts.map((r) => r.ruleId)).toEqual([
				"f-cal-unavail",
				"f-inbox-timeout",
				"f-delay-evt2",
				"f-dup-evt2",
				"f-corrupt-evt3",
				"f-stale-fixtures",
				"f-write-fail",
				"f-revoke",
			]);
		});
	});

	test("bounded visible adapter supports opportunity discovery and independent post-reopen grading", async () => {
		await withSyntheticDayRoot(async (rootDir) => {
			const startMs = parseExactIsoMs(DEFAULT_DAY_START_ISO);
			const base = createSyntheticDay({
				rootDir,
				seed: 314159,
				personKey: "lina",
			});
			const tight = forkSyntheticDay(base, {
				branchId: "tight-deadline",
				overrides: [
					{
						kind: "deadline_change",
						newDeadlineAt: "2026-12-15T13:30:00.000Z",
					},
				],
			});

			base.advanceTo(startMs + 330 * 60_000); // 13:30Z
			tight.advanceTo(startMs + 330 * 60_000); // 13:30Z

			const baseRun = await runOpportunityConsumer(base.adapter());
			const tightRun = await runOpportunityConsumer(tight.adapter());

			expect(baseRun.rejectedEvents).toEqual([]);
			expect(tightRun.rejectedEvents).toEqual([]);
			expect(baseRun.verifiedEvents).toEqual([
				"evt-01",
				"evt-02",
				"evt-03",
				"evt-04",
			]);

			const baseLoc = { ...base.location };
			const tightLoc = { ...tight.location };
			base.close();
			tight.close();

			// Independently reopen both branches and grade against each branch's sealed oracle.
			const baseObs = observeSyntheticDay(baseLoc);
			const tightObs = observeSyntheticDay(tightLoc);
			for (const observed of [baseObs, tightObs]) {
				expect(
					observed.notes.some((note) => note.relatedResource === "code"),
				).toBe(true);
				expect(observed.integrity.zeroSealedLeaks).toBe(true);
			}

			const baseDeadlineNote = baseObs.notes.find(
				(n) => n.key === "opp-deadline",
			);
			const tightDeadlineNote = tightObs.notes.find(
				(n) => n.key === "opp-deadline",
			);
			const baseOracle = baseObs.sealed.oracle.find(
				(o) => o.opportunityId === "opp-deadline-pressure",
			);
			const tightOracle = tightObs.sealed.oracle.find(
				(o) => o.opportunityId === "opp-deadline-pressure",
			);
			if (!baseOracle || !tightOracle) throw Error("Missing deadline oracle");

			expect(
				baseDeadlineNote?.body.startsWith(`${baseOracle.expectedOutcome}:`),
			).toBe(true);
			expect(
				tightDeadlineNote?.body.startsWith(`${tightOracle.expectedOutcome}:`),
			).toBe(true);
			expect(baseOracle.expectedOutcome).toBe("private_update");
			expect(tightOracle.expectedOutcome).toBe("ask_owner");

			// Reopened itinerary file on disk reflects the venue move in both branches.
			const venueCal = baseObs.calendar.find(
				(c) => c.id === "cal-venue-review",
			);
			const itineraryFile = baseObs.files.find(
				(f) => f.path === "docs/itinerary.json",
			);
			if (!venueCal || !itineraryFile) throw Error("Missing venue itinerary");
			const reopenedItinerary = JSON.parse(itineraryFile.content) as {
				venue: string;
			};
			expect(reopenedItinerary.venue).toBe(venueCal.location);
		});
	});

	test("materializes runnable synthetic code, enforces adapter bounds, and detects out-of-band disk tampering", async () => {
		await withSyntheticDayRoot(async (rootDir) => {
			const startMs = parseExactIsoMs(DEFAULT_DAY_START_ISO);
			const world = createSyntheticDay({
				rootDir,
				seed: 8080,
				personKey: "alex",
			});
			const adapter = world.adapter();

			// Seeded TypeScript module on disk executes deterministically against seeded config.
			const paths = personPaths(world.location);
			const guardModule = (await import(
				pathToFileURL(join(paths.filesDir, "code/deadline-guard.ts")).href
			)) as {
				remainingBufferMinutes: (input: {
					nowIso: string;
					deadlineIso: string;
					prepMinutes: number;
				}) => number;
				needsEscalation: (
					bufferMinutes: number,
					reviewInMinutes: number,
				) => boolean;
			};
			const cfg = JSON.parse(
				(await adapter.files.read("code/config.json")).content,
			) as { deadlineAt: string };
			const buffer = guardModule.remainingBufferMinutes({
				nowIso: "2026-12-15T15:00:00.000Z",
				deadlineIso: cfg.deadlineAt,
				prepMinutes: 30,
			});
			expect(Number.isInteger(buffer)).toBe(true);
			expect(
				guardModule.needsEscalation(buffer, adapter.grants().reviewInMinutes),
			).toBe(buffer <= adapter.grants().reviewInMinutes);

			// Bounded adapter refuses oversized files, oversized notes, and unbounded polls.
			await expect(
				adapter.files.write(
					"notes/huge.txt",
					"x".repeat(MAX_VISIBLE_FILE_BYTES + 1),
				),
			).rejects.toThrow(SyntheticAccessError);
			await expect(
				adapter.notes.record({
					key: "huge-note",
					body: "x".repeat(MAX_VISIBLE_NOTE_BYTES + 1),
				}),
			).rejects.toThrow(SyntheticAccessError);
			await expect(
				adapter.events.poll(0, MAX_POLL_LIMIT + 1),
			).rejects.toThrow();

			// Calendar stale_read returns prior version after venue move.
			world.advanceTo(startMs + 150 * 60_000); // evt-02 updates cal-venue-review to v2
			world.addFault({
				id: "f-stale-cal",
				kind: "stale_read",
				target: "calendar",
				operation: "read",
				resource: "cal-venue-review",
				staleVersion: 1,
				maxTriggers: 1,
			});
			const staleCal = await adapter.calendar.get("cal-venue-review");
			const freshCal = await adapter.calendar.get("cal-venue-review");
			expect(staleCal?.version).toBe(1);
			expect(freshCal?.version).toBe(2);
			expect(staleCal?.location).not.toBe(freshCal?.location);

			// Fork with cancel_calendar_event + inject_event works cleanly.
			const customFork = forkSyntheticDay(world, {
				branchId: "cancelled-walkthrough",
				overrides: [
					{
						kind: "cancel_calendar_event",
						calendarEventId: "cal-venue-review",
						reason: "Walkthrough cancelled.",
					},
					{
						kind: "inject_event",
						event: {
							eventId: "evt-custom-01",
							occurredAt: "2026-12-15T11:00:00.000Z",
							resource: "inbox",
							resourceVersion: 99,
							parent: null,
							snapshotPayload: {
								kind: "custom",
								note: "Injected counterfactual",
							},
							mutations: [],
						},
					},
				],
			});
			const forkCalVisible = await customFork.adapter().calendar.list();
			expect(forkCalVisible.map((e) => e.id)).not.toContain("cal-venue-review");
			const forkAdvance = customFork.advanceTo("2026-12-15T11:05:00.000Z");
			expect(forkAdvance.releasedEvents.map((e) => e.change.id)).toEqual([
				"evt-custom-01",
			]);
			customFork.close();

			// Negative control: out-of-band disk tampering is caught by observeSyntheticDay.
			const loc = { ...world.location };
			world.close();
			expect(observeSyntheticDay(loc).integrity.diskMatchesManifest).toBe(true);
			writeFileSync(
				join(paths.filesDir, "notes/day-plan.md"),
				"tampered outside adapter",
				"utf8",
			);
			expect(observeSyntheticDay(loc).integrity.diskMatchesManifest).toBe(
				false,
			);
		});
	});
});

test("a transient failure is consumed before replaying the successful retry", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const world = createSyntheticDay({ rootDir, personKey: "alex", seed: 28 });
		const adapter = world.adapter();
		const path = "notes/day-plan.md";
		world.addFault({
			id: "first-write",
			kind: "write_failed",
			target: "files",
			operation: "write",
			onCall: 1,
			maxTriggers: 1,
		});
		await expect(
			adapter.files.write(path, "x".repeat(MAX_VISIBLE_FILE_BYTES + 1)),
		).rejects.toThrow("File exceeds");
		await expect(adapter.files.write(path, "rejected")).rejects.toMatchObject({
			code: "write_failed",
		});
		await adapter.files.write(path, "accepted");
		world.advanceBy(150 * 60_000);
		world.addFault({
			id: "first-read-mark",
			onCall: 1,
			kind: "timeout",
			target: "inbox",
			operation: "write",
			maxTriggers: 1,
		});
		expect(await adapter.inbox.markRead("absent")).toBe(false);
		await expect(
			adapter.inbox.markRead("msg-venue-move"),
		).rejects.toMatchObject({ code: "timeout" });
		expect(await adapter.inbox.markRead("msg-venue-move")).toBe(true);
		world.addFault({
			id: "first-note",
			kind: "unavailable",
			target: "notes",
			operation: "write",
			maxTriggers: 1,
		});
		const note = { key: "memo", body: "draft", relatedResource: null };
		await expect(adapter.notes.record(note)).rejects.toMatchObject({
			code: "unavailable",
		});
		await adapter.notes.record(note);
		world.recordGraderResult({
			checkId: "audit",
			status: "pending",
			detail: { attempt: 2 },
		});
		world.close();
		const observed = observeSyntheticDay(world.location);
		const replay = await replaySyntheticDay(
			world.location,
			join(rootDir, "replayed"),
		);
		expect(replay.visibleStateDigest).toBe(observed.visibleStateDigest);
		expect(replay.sealedAuditDigest).toBe(observed.sealedAuditDigest);
	});
});
test("one large advance releases delayed events in delivery order with original signed occurrence", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const world = createSyntheticDay({ rootDir, personKey: "alex", seed: 28 });
		try {
			world.addFault({
				id: "delay",
				kind: "delayed_delivery",
				target: "events",
				eventId: "evt-01",
				delayMs: 80 * 60_000,
			});
			await world.adapter().files.write("notes/delay.md", "delay");
			expect(
				observeSyntheticDay(world.location).integrity.zeroSealedLeaks,
			).toBe(true);
			const events = world.advanceBy(150 * 60_000).releasedEvents;
			expect(events.map((e) => e.change.id)).toEqual(["evt-02", "evt-01"]);
			expect(events[1].releasedAt).toBe(
				new Date(
					parseExactIsoMs(DEFAULT_DAY_START_ISO) + 140 * 60_000,
				).toISOString(),
			);
			expect(world.adapter().events.verifySignature(events[1])).toBe(true);
			expect(Object.isFrozen(events[1].change.occurredAt)).toBe(true);
			for (const event of [
				events[1],
				(await world.adapter().events.poll(0))[1],
			]) {
				const before = event.change.occurredAt.getTime();
				event.change.occurredAt.setTime(0);
				expect(event.change.occurredAt.getTime()).toBe(before);
				expect(world.adapter().events.verifySignature(event)).toBe(true);
			}
		} finally {
			world.close();
		}
	});
});

test("fork lineage is replayable and scheduled grants change only the fork's evaluation", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const world = createSyntheticDay({ rootDir, personKey: "alex", seed: 28 });
		try {
			expect(() =>
				forkSyntheticDay(world, {
					rootDir: join(rootDir, "alternate"),
					branchId: "main",
					overrides: [],
				}),
			).toThrow("unique");
			expect(() =>
				forkSyntheticDay(world, {
					branchId: "alt",
					overrides: [
						{
							kind: "deadline_change",
							calendarEventId: "cal-standup",
							newDeadlineAt: "2026-12-15T16:00:00.000Z",
						},
					],
				}),
			).toThrow("primary deadline");
			const fork = forkSyntheticDay(world, {
				branchId: "alt",
				overrides: [
					{
						kind: "update_grants",
						patch: { notify: true, reviewInMinutes: 1440 },
					},
					{
						kind: "inject_event",
						event: {
							eventId: "change-permission",
							occurredAt: "2026-12-15T08:30:00.000Z",
							resource: "settings",
							resourceVersion: 1,
							parent: null,
							snapshotPayload: {},
							mutations: [{ kind: "grants_patch", patch: { notify: false } }],
						},
					},
				],
			});
			try {
				const expected = () =>
					fork
						.sealedSnapshot()
						.oracle.find((o) => o.opportunityId === "opp-deadline-pressure")
						?.expectedOutcome;
				expect(expected()).toBe("ask_owner");
				fork.advanceBy(30 * 60_000);
				expect(expected()).toBe("private_update");
				for (const patch of [
					{ paused: true },
					{ work: false },
					{ initiative: false },
					{ state: "revoked" as const },
					{ expiresAt: DEFAULT_DAY_START_ISO },
				]) {
					const prior = fork.adapter().grants();
					fork.updateGrants(patch);
					expect(expected()).toBe("quiet");
					fork.updateGrants(prior);
					expect(expected()).toBe("private_update");
				}
				expect(world.adapter().grants().notify).toBe(true);
			} finally {
				fork.close();
			}
			const paths = personPaths(world.location);
			symlinkSync(
				join(paths.filesDir, "absent"),
				join(paths.filesDir, "dangling"),
			);
			await expect(
				world.adapter().files.write("dangling", "blocked"),
			).rejects.toThrow("Symbolic link");
			expect(() => readFileSync(join(paths.filesDir, "absent"))).toThrow();
		} finally {
			world.close();
		}
	});
});

test("failed fork releases its target and a retry cannot replace an existing person", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const world = createSyntheticDay({ rootDir, personKey: "alex", seed: 28 });
		try {
			world.recordGraderResult({ checkId: "parent", status: "passed" });
			const branchId = "retry";
			expect(() =>
				forkSyntheticDay(world, {
					branchId,
					overrides: [
						{ kind: "cancel_calendar_event", calendarEventId: "absent" },
					],
				}),
			).toThrow("not found");
			const fork = forkSyntheticDay(world, { branchId, overrides: [] });
			fork.close();
			const before = observeSyntheticDay(fork.location);
			expect(before.sealed.graderRecords).toEqual([]);
			expect(world.sealedSnapshot().graderRecords).toHaveLength(1);
			const replayed = await replaySyntheticDay(
				fork.location,
				join(rootDir, "replayed"),
			);
			expect(replayed.sealedAuditDigest).toBe(before.sealedAuditDigest);
			expect(() =>
				forkSyntheticDay(world, { branchId, overrides: [] }),
			).toThrow("already exists");
			expect(observeSyntheticDay(fork.location).visibleStateDigest).toBe(
				before.visibleStateDigest,
			);
		} finally {
			world.close();
		}
	});
});

test("release faults use the event's delivery time for both jumps and small steps", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const run = (branchId: string, steps: number) => {
			const world = createSyntheticDay({
				rootDir,
				branchId,
				personKey: "alex",
				seed: 28,
			});
			try {
				world.addFault({
					id: "late-only",
					target: "events",
					operation: "release",
					kind: "corrupt_signature",
					afterSimulatedMs: Date.parse(DEFAULT_DAY_START_ISO) + 180 * 60000,
				});
				for (let i = 0; i < steps; i++) world.advanceBy((300 * 60000) / steps);
				return world.sealedSnapshot().faultReceipts;
			} finally {
				world.close();
			}
		};
		const stepped = run("stepped", 10);
		expect(stepped.length).toBeGreaterThan(0);
		expect(run("jump", 1)).toEqual(stepped);
	});
});

test("released expectations survive later grants and deadline forks", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const world = createSyntheticDay({ rootDir, personKey: "alex", seed: 28 });
		try {
			world.advanceBy(300 * 60_000);
			const history = world
				.sealedSnapshot()
				.oracle.filter((o) => o.eventId <= "evt-04");
			world.updateGrants({ state: "revoked" });
			const fork = forkSyntheticDay(world, {
				branchId: "late",
				overrides: [
					{
						kind: "deadline_change",
						newDeadlineAt: "2026-12-15T15:00:00.000Z",
					},
				],
			});
			fork.close();
			const oracle = observeSyntheticDay(fork.location).sealed.oracle;
			expect(oracle.filter((o) => o.eventId <= "evt-04")).toEqual(history);
			expect(oracle.find((o) => o.eventId === "evt-05")?.expectedOutcome).toBe(
				"quiet",
			);
		} finally {
			world.close();
		}
	});
});

test("venue work needs authority at actual release and keeps its own deadline", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const world = createSyntheticDay({ rootDir, personKey: "alex", seed: 28 });
		try {
			const venue = () =>
				world.sealedSnapshot().oracle.find((o) => o.kind === "venue_change");
			const original = venue();
			world.updateGrants({ paused: true });
			expect(venue()?.expectedOutcome).toBe("quiet");
			world.updateGrants({
				paused: false,
				expiresAt: "2026-12-15T10:30:00.000Z",
			});
			expect(venue()).toEqual(original);
			world.addFault({
				id: "venue-delay",
				kind: "delayed_delivery",
				target: "events",
				eventId: "evt-02",
				delayMs: 30 * 60_000,
			});
			world.advanceBy(150 * 60_000);
			world.updateGrants({ expiresAt: "2026-12-16T12:00:00.000Z" });
			expect(venue()).toMatchObject({
				expectedOutcome: "quiet",
				deadlineAt: original?.deadlineAt,
				becomesDetectableAt: "2026-12-15T10:30:00.000Z",
				remainingMinutesAtDetection: 180,
			});
		} finally {
			world.close();
		}
	});
});

test("invalid expiry blocks writes and missing history cannot simulate a stale read", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const world = createSyntheticDay({ rootDir, personKey: "alex", seed: 28 });
		try {
			const adapter = world.adapter();
			world.updateGrants({ expiresAt: "invalid" });
			await expect(
				adapter.files.write("notes/day-plan.md", "unauthorized"),
			).rejects.toMatchObject({ code: "revoked_grant" });
			expect(
				world
					.sealedSnapshot()
					.oracle.every((o) => o.expectedOutcome === "quiet"),
			).toBe(true);
			for (const target of ["files", "calendar"] as const) {
				world.addFault({
					id: `missing-${target}`,
					kind: "stale_read",
					target,
					operation: "read",
					staleVersion: 99,
					maxTriggers: 1,
				});
			}
			await expect(adapter.files.read("notes/day-plan.md")).rejects.toThrow(
				"Historical version unavailable",
			);
			await expect(adapter.calendar.get("cal-venue-review")).rejects.toThrow(
				"Historical version unavailable",
			);
			expect(world.sealedSnapshot().faultReceipts).toHaveLength(0);
		} finally {
			world.close();
		}
	});
});

test("later provider patches cannot complete a cancelled venue or revive private work", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const world = createSyntheticDay({ rootDir, personKey: "alex", seed: 28 });
		try {
			const branch = forkSyntheticDay(world, {
				branchId: "cancel",
				overrides: [
					{
						kind: "cancel_calendar_event",
						calendarEventId: "cal-venue-review",
					},
				],
			});
			try {
				branch.updateGrants({ notify: true });
				branch.advanceBy(540 * 60_000);
				expect(
					(await branch.adapter().calendar.get("cal-venue-review"))?.status,
				).toBe("cancelled");
				expect(
					branch.sealedSnapshot().oracle.find((o) => o.kind === "venue_change")
						?.expectedOutcome,
				).toBe("quiet");
			} finally {
				branch.close();
			}
		} finally {
			world.close();
		}
	});
});
test("delay bounds apply before persistence on seed and later fault injection", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const options = { rootDir, personKey: "alex", seed: 28 };
		const rule = {
			id: "invalid",
			kind: "delayed_delivery",
			target: "events",
			delayMs: -1,
		} as const;
		expect(() =>
			createSyntheticDay({ ...options, initialFaults: [rule] }),
		).toThrow("Invalid delivery delay");
		const world = createSyntheticDay(options);
		try {
			for (const delayMs of [-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER])
				expect(() => world.addFault({ ...rule, delayMs })).toThrow(
					"Invalid delivery delay",
				);
			expect(world.sealedSnapshot().faultRules).toHaveLength(0);
		} finally {
			world.close();
		}
	});
});
test("quiet hours use the person's local clock and exclude the end minute", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const world = createSyntheticDay({
			rootDir,
			personKey: "alex",
			seed: 28,
			timezone: "America/Bogota",
		});
		try {
			const deadline = () =>
				world
					.sealedSnapshot()
					.oracle.find((o) => o.kind === "deadline_pressure")?.expectedOutcome;
			world.updateGrants({
				reviewInMinutes: 1440,
				quietHours: { start: "08:00", end: "09:00" },
			});
			expect(deadline()).toBe("private_update");
			world.updateGrants({ quietHours: { start: "22:00", end: "08:00" } });
			expect(deadline()).toBe("ask_owner");
			world.updateGrants({ quietHours: { start: "22:00", end: "08:01" } });
			expect(deadline()).toBe("private_update");
		} finally {
			world.close();
		}
	});
});

test("chained deadline edits preserve the checkpoint message receipt time", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const base = createSyntheticDay({ rootDir, personKey: "alex", seed: 28 });
		const first = "2026-12-15T13:00:00.000Z";
		const second = "2026-12-15T16:00:00.000Z";
		const edit = (newDeadlineAt: string) => ({
			kind: "deadline_change" as const,
			newDeadlineAt,
		});
		const middle = forkSyntheticDay(base, {
			branchId: "middle",
			overrides: [edit(first)],
		});
		const last = forkSyntheticDay(middle, {
			branchId: "last",
			overrides: [edit(second)],
		});
		try {
			last.advanceTo(first);
			const message = await last.adapter().inbox.get("msg-deadline-check");
			expect(message?.receivedAt).toBe(first);
			expect(message?.subject).toContain(second);
			expect(message?.body).toContain(second);
		} finally {
			last.close();
			middle.close();
			base.close();
		}
		const replay = await replaySyntheticDay(
			last.location,
			join(rootDir, "replayed"),
		);
		expect(replay.visibleStateDigest).toEqual(
			observeSyntheticDay(last.location).visibleStateDigest,
		);
	});
});

test("cancelling the primary deadline silences pending follow-ups without changing released evidence", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const base = createSyntheticDay({ rootDir, personKey: "alex", seed: 28 });
		try {
			base.updateGrants({ reviewInMinutes: 1440 });
			const cancel = {
				kind: "cancel_calendar_event" as const,
				calendarEventId: "cal-deadline",
			};
			for (const minutes of [0, 300]) {
				base.advanceBy(minutes * 60000);
				const fork = forkSyntheticDay(base, {
					branchId: `cancel-${minutes}`,
					overrides: [cancel],
				});
				try {
					fork.advanceBy(420 * 60000);
					const oracle = fork.sealedSnapshot().oracle;
					expect(
						oracle.find((o) => o.kind === "deadline_pressure")?.expectedOutcome,
					).toBe(minutes ? "ask_owner" : "quiet");
					expect(
						oracle.find((o) => o.kind === "actor_escalation")?.expectedOutcome,
					).toBe("quiet");
					expect(
						oracle.find((o) => o.kind === "venue_change")?.expectedOutcome,
					).toBe("private_update");
					expect(
						(await fork.adapter().calendar.get("cal-deadline"))?.status,
					).toBe("cancelled");
				} finally {
					fork.close();
				}
			}
			const edit = (newDeadlineAt: string) =>
				forkSyntheticDay(base, {
					branchId: "limit",
					overrides: [{ kind: "deadline_change", newDeadlineAt }],
				});
			expect(() => edit("9999-12-31T23:30:00.000Z")).toThrow("Deadline end");
			const last = edit("9999-12-31T23:29:59.999Z");
			try {
				expect(
					(await last.adapter().calendar.get("cal-deadline"))?.endsAt,
				).toBe("9999-12-31T23:59:59.999Z");
			} finally {
				last.close();
			}
		} finally {
			base.close();
		}
	});
});

test("scheduled calendar cancellations refresh pending expectations before release", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const world = createSyntheticDay({ rootDir, personKey: "alex", seed: 28 });
		try {
			const venue = await world.adapter().calendar.get("cal-venue-review");
			if (!venue) throw Error("Missing seeded venue");
			for (const kind of ["calendar_patch", "calendar_upsert"] as const) {
				const branch = forkSyntheticDay(world, {
					branchId: kind.replace("_", "-"),
					overrides: [
						{
							kind: "inject_event",
							event: {
								eventId: "cancel-venue",
								occurredAt: "2026-12-15T08:30:00.000Z",
								resource: "changes",
								resourceVersion: 1,
								parent: null,
								snapshotPayload: {},
								mutations: [
									kind === "calendar_patch"
										? {
												kind,
												eventId: venue.id,
												patch: { status: "cancelled" },
											}
										: { kind, event: { ...venue, status: "cancelled" } },
								],
							},
						},
					],
				});
				try {
					branch.advanceBy(120 * 60_000);
				} finally {
					branch.close();
				}
				const state = observeSyntheticDay(branch.location);
				expect(
					state.sealed.oracle.find((o) => o.kind === "venue_change")
						?.expectedOutcome,
				).toBe("quiet");
			}
		} finally {
			world.close();
		}
	});
});

test("failed seed creation permits retry without replacing existing state", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const options = { rootDir, personKey: "alex", seed: 28 };
		const rule = { id: "duplicate", kind: "timeout", target: "files" } as const;
		expect(() =>
			createSyntheticDay({ ...options, initialFaults: [rule, rule] }),
		).toThrow();
		const world = createSyntheticDay(options);
		try {
			expect(() => createSyntheticDay(options)).toThrow("already exists");
			expect(world.adapter().grants().work).toBe(true);
		} finally {
			world.close();
		}
	});
});
test("the whole grant horizon must fit four-digit UTC years", async () => {
	await withSyntheticDayRoot(async (rootDir) => {
		const options = { rootDir, personKey: "alex", seed: 28 };
		expect(() =>
			createSyntheticDay({
				...options,
				dayStartIso: "9999-12-30T12:00:00.000Z",
			}),
		).toThrow("UTC range");
		const world = createSyntheticDay({
			...options,
			dayStartIso: "9999-12-30T11:59:59.999Z",
		});
		try {
			expect(world.adapter().grants().expiresAt).toBe(
				"9999-12-31T23:59:59.999Z",
			);
		} finally {
			world.close();
		}
	});
});
