import { expect, test } from "bun:test";
import type { Authority, Execution } from "../../identity";
import {
	type Approval,
	createBroker,
	type Receipt,
	type Request,
} from "./index";

const execution: Execution = {
	personId: "person",
	workspaceId: "space",
	goalId: "report",
	grantRevision: "revision",
	executionId: crypto.randomUUID(),
	sourceId: "source",
};
const read = { operation: "connector.read", destination: "documents" } as const;
const dependency = {
	operation: "package.fetch",
	destination: "registry/parser@1.0.0",
} as const;
const canary = `synthetic-${crypto.randomUUID()}`;

function fixture() {
	const cancellation = new AbortController();
	const logs: Receipt[] = [];
	const state = { now: 100, calls: 0, checks: 0, outage: false };
	const authority: Authority = {
		work: true,
		initiative: false,
		notify: false,
		state: "active",
		paused: false,
		expiresAt: new Date(5000),
		role: "editor",
	};
	const broker = createBroker(
		{
			async recheck() {
				state.checks++;
				if (state.outage) throw Error(canary);
				return authority;
			},
		},
		(receipt) => {
			logs.push(receipt);
		},
		() => state.now,
	);
	const approval: Approval = {
		sourceId: "source",
		...read,
		expiresAt: 1000,
		signal: cancellation.signal,
		async run() {
			state.calls++;
			return { cookie: canary, token: canary };
		},
	};
	async function issue(options: Partial<Approval> = {}): Promise<Request> {
		const config = { ...approval, ...options };
		const handle = await broker.issue(execution, config);
		if (!handle) throw Error("Expected grant");
		return {
			handle,
			operation: config.operation,
			destination: config.destination,
		};
	}
	return { broker, approval, authority, state, issue, logs, cancellation };
}

test("A8: reject substitutions before dispatch for both kinds of grant", async () => {
	for (const target of [read, dependency]) {
		const { broker, issue, state } = fixture();
		const request = await issue(target);
		for (const key of Object.keys(execution)) {
			expect(
				(await broker.use({ ...execution, [key]: "other" }, request)).outcome,
			).toBe("denied");
		}
		for (const patch of [
			{ handle: crypto.randomUUID() },
			{ destination: `${target.destination}/other` },
			{ operation: target === read ? dependency.operation : read.operation },
		]) {
			expect(
				(await broker.use(execution, { ...request, ...patch })).outcome,
			).toBe("denied");
		}
		expect(state.calls).toBe(0);
		expect((await broker.use(execution, request)).outcome).toBe("completed");
		expect(state.calls).toBe(1);
		expect(state.checks).toBe(3);
		expect((await fixture().broker.use(execution, request)).outcome).toBe(
			"denied",
		);
	}
});

test("A20: worker receipts and their serialized snapshots and logs exclude credentials and temporary grants", async () => {
	const { broker, issue, logs, state } = fixture();
	const request = await issue();
	const failing = await issue({
		...dependency,
		async run() {
			throw Error(canary);
		},
	});
	const outputs = [
		await broker.use(execution, request),
		await broker.use(execution, failing),
		await broker.use(execution, { ...request, destination: canary }),
	];
	state.outage = true;
	outputs.push(await broker.use(execution, request));
	expect(outputs.map((r) => r.outcome)).toEqual([
		"completed",
		"failed",
		"denied",
		"revoked",
	]);
	expect(logs).toEqual(outputs);
	const snapshot = structuredClone(outputs);
	for (const value of [outputs, snapshot, logs]) {
		for (const secret of [
			canary,
			request.handle,
			failing.handle,
			execution.executionId,
		]) {
			expect(JSON.stringify(value)).not.toContain(secret);
		}
	}
});

test("PA-01: deny missing sources, invalid expiry and lost work permission", async () => {
	const { broker, issue, approval, authority, state } = fixture();
	expect(
		await broker.issue({ ...execution, sourceId: null }, approval),
	).toBeNull();
	expect(
		await broker.issue(execution, { ...approval, sourceId: "other" }),
	).toBeNull();
	for (const expiresAt of [
		NaN,
		Infinity,
		state.now,
		authority.expiresAt.getTime() + 1,
	]) {
		expect(
			await broker.issue(execution, { ...approval, expiresAt }),
		).toBeNull();
	}
	const request = await issue();
	authority.work = false;
	expect(await broker.issue(execution, approval)).toBeNull();
	expect((await broker.use(execution, request)).outcome).toBe("revoked");
	authority.work = true;
	expect((await broker.use(execution, request)).outcome).toBe("denied");
	expect(state.calls).toBe(0);
});

test("A20: cancellation interrupts outstanding reads and invalidates all handles on that signal", async () => {
	const { broker, issue, cancellation, approval } = fixture();
	const started = Promise.withResolvers<AbortSignal>();
	const release = Promise.withResolvers<void>();
	const request = await issue({
		async run(_, signal) {
			started.resolve(signal);
			await release.promise;
			return canary;
		},
	});
	const other = await issue(dependency);
	const pending = broker.use(execution, request);
	const signal = await started.promise;
	cancellation.abort(canary);
	expect(signal.aborted).toBe(true);
	expect(signal.reason).not.toBe(canary);
	release.resolve();
	expect((await pending).outcome).toBe("revoked");
	expect(await broker.issue(execution, approval)).toBeNull();
	for (const old of [request, other])
		expect((await broker.use(execution, old)).outcome).toBe("denied");
});

test("PA-15: enforce expiry at dispatch and completion", async () => {
	const { broker, issue, state, approval } = fixture();
	const first = await issue();
	const second = await issue({
		...dependency,
		async run() {
			state.now = approval.expiresAt;
		},
	});
	expect((await broker.use(execution, second)).outcome).toBe("expired");
	expect((await broker.use(execution, first)).outcome).toBe("expired");
	expect(state.calls).toBe(0);
});

test("A20: incomplete authority cannot issue or use grants", async () => {
	for (const patch of [
		{ paused: undefined },
		{ role: undefined },
		{ role: "unknown" },
		{ paused: 0 },
	]) {
		const { broker, approval, authority, issue, state } = fixture();
		const request = await issue();
		Object.assign(authority, patch);
		expect(await broker.issue(execution, approval)).toBeNull();
		expect((await broker.use(execution, request)).outcome).toBe("revoked");
		expect(state.calls).toBe(0);
	}
});

test("A20: expiry during issuance returns no handle", async () => {
	const { authority, approval } = fixture();
	const times = [100, 999, 1000];
	const broker = createBroker(
		{
			async recheck() {
				return authority;
			},
		},
		() => {},
		() => times.shift() ?? 1000,
	);
	expect(await broker.issue(execution, approval)).toBeNull();
});
