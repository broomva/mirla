import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, ClientError, SessionNotActiveError } from "eve/client";
import {
	assertNoPrivateBody,
	checkCurrentResult,
	checkDescriptions,
	checkInstructions,
	checkProjection,
	checkSnapshot,
	validCatalog,
	verifiedResponse,
} from "../privacy.mjs";
import {
	assertLoopbackUrl,
	callControlEndpoint,
	createReplayGuard,
	createSyntheticJwt,
	MAX_CLOCK_SKEW_MS,
	sha256Hex,
	signControlRequest,
	verifyControlRequest,
} from "../protocol.mjs";

const { MIRLA_DOCKER_SOCKET: socket, MIRLA_TEST_IMAGE: image } = process.env;
const terminal = new URL(import.meta.url).searchParams.has("terminal");
const dogfood =
	terminal && new URL(import.meta.url).searchParams.has("dogfood");
const free = dogfood && new URL(import.meta.url).searchParams.has("free");
const itinerary =
	free && new URL(import.meta.url).searchParams.has("itinerary");
const reconnect =
	itinerary && new URL(import.meta.url).searchParams.has("reconnect");
const portable =
	reconnect && new URL(import.meta.url).searchParams.has("portable");
const initiative = new URL(import.meta.url).searchParams.has("initiative");
const privateMode = image !== undefined || socket !== undefined;
if (terminal && (privateMode || initiative || !process.env.MIRLA_TEST_SOCKET))
	throw Error("Use bash scripts/check.sh eve-terminal");
if (initiative && !process.env.MIRLA_TEST_SOCKET)
	throw Error(
		"Use bash scripts/check.sh eve-initiative with disposable PostgreSQL.",
	);
if (initiative && privateMode)
	throw Error(
		"Use bash scripts/check.sh eve-initiative without Docker settings in the Node process.",
	);
if (
	privateMode &&
	(!process.env.MIRLA_TEST_SOCKET ||
		!socket ||
		!statSync(socket, { throwIfNoEntry: false })?.isSocket() ||
		!/^sha256:[0-9a-f]{64}$/.test(image ?? ""))
) {
	throw Error(
		"Use bash scripts/check.sh eve-private with a local Docker socket and pinned test image.",
	);
}
const __dirname = dirname(fileURLToPath(import.meta.url));
const COMPAT_ROOT = resolve(__dirname, "..");
const tempRoot = mkdtempSync(join(tmpdir(), "mirla-eve-compat-"));
const admin = randomBytes(32).toString("hex");
const EVE_BIN = join(COMPAT_ROOT, "node_modules", ".bin", "eve");
const WORKER_CONTROL_SCRIPT = join(
	COMPAT_ROOT,
	terminal
		? "terminal-server.mjs"
		: initiative
			? "initiative-server.mjs"
			: privateMode
				? "private-server.mjs"
				: "worker-control-server.mjs",
);

const BUILTIN_TOOL_NAMES = [
	"bash",
	"read_file",
	"write_file",
	"edit_file",
	"glob",
	"grep",
	"web_search",
	"sleep",
	"no_reply",
	"ask_question",
];

async function getFreeLoopbackPort(requested = 0) {
	return await new Promise((resolvePort, reject) => {
		const server = createServer();
		server.unref();
		server.on("error", reject);
		server.listen(requested, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close((err) => (err ? reject(err) : resolvePort(port)));
		});
	});
}

async function runCommand(cmd, args, { cwd, env }) {
	return await new Promise((resolveResult, reject) => {
		const child = spawn(cmd, args, {
			cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		child.on("error", reject);
		child.on("exit", (code, signal) => {
			resolveResult({ code, signal, stdout, stderr });
		});
	});
}

async function waitForHealth(url, child) {
	const controller = new AbortController();
	const signal = AbortSignal.any([
		controller.signal,
		AbortSignal.timeout(15000),
	]);
	const onExit = (code, reason) =>
		controller.abort(
			new Error(`Eve exited during startup (${reason ?? code})`),
		);
	const onError = () => controller.abort(new Error("Eve failed to start"));
	child.once("exit", onExit);
	child.once("error", onError);
	try {
		for (;;) {
			signal.throwIfAborted();
			try {
				const res = await fetch(url, { signal, redirect: "error" });
				if (res.ok && (await res.json()).ok === true) {
					signal.throwIfAborted();
					return;
				}
				await res.body?.cancel();
			} catch {
				signal.throwIfAborted();
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	} finally {
		child.off("exit", onExit);
		child.off("error", onError);
	}
}

async function stopChild(child, signal = "SIGTERM", graceMs = 3000) {
	if (!child.pid || child.exitCode !== null || child.signalCode !== null)
		return;
	const exited = new Promise((resolve) => child.once("exit", resolve));
	const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
	try {
		child.kill(signal);
		await exited;
	} finally {
		clearTimeout(timer);
	}
}

async function startBunWorkerControl({ secret, adminKey }) {
	const child = spawn(
		"bun",
		[
			"--no-env-file",
			WORKER_CONTROL_SCRIPT,
			...(reconnect
				? [portable ? "--portable" : "--reconnect"]
				: itinerary
					? ["--read"]
					: free
						? ["--free"]
						: dogfood
							? ["--dogfood"]
							: []),
		],
		{
			cwd: COMPAT_ROOT,
			env: {
				PATH: process.env.PATH,
				HOME: tempRoot,
				TMPDIR: tempRoot,
				MIRLA_CONTROL_SECRET: secret,
				MIRLA_HARNESS_SECRET: adminKey,
				MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
				...(privateMode
					? {
							MIRLA_TEST_IMAGE: process.env.MIRLA_TEST_IMAGE,
							MIRLA_DOCKER_SOCKET: process.env.MIRLA_DOCKER_SOCKET,
						}
					: {}),
			},
			stdio: reconnect
				? ["ignore", "pipe", "pipe", 3]
				: ["ignore", "pipe", "pipe"],
		},
	);

	let failure;
	child.stderr.setEncoding("utf8");
	let diagnostic = "";
	child.stderr.on("data", (chunk) => {
		diagnostic = (diagnostic + chunk).slice(-512);
		const match = diagnostic.match(
			/fixture_failed (assertion|parse|runtime)\n/,
		);
		if (match) failure = match[1];
	});
	const ready = await new Promise((resolveReady, reject) => {
		let buffer = "";
		const timeout = setTimeout(() => {
			reject(new Error("Bun worker control timed out"));
		}, 10000);
		child.on("error", (err) => {
			clearTimeout(timeout);
			reject(err);
		});
		child.on("exit", (code) => {
			clearTimeout(timeout);
			reject(new Error(`Bun worker control exited (${code})`));
		});
		child.stdout.on("data", (chunk) => {
			buffer += chunk.toString();
			const newline = buffer.indexOf("\n");
			if (newline !== -1) {
				clearTimeout(timeout);
				try {
					resolveReady(JSON.parse(buffer.slice(0, newline)));
				} catch (err) {
					reject(err);
				}
			}
		});
	}).catch(async (error) => {
		await stopChild(child);
		throw error;
	});
	return {
		url: ready.url,
		async stop() {
			const running = child.exitCode === null && child.signalCode === null;
			await stopChild(child);
			assert.ok(running, "Bun stopped before teardown");
			assert.equal(child.signalCode, null, "Bun cleanup interrupted");
			assert.equal(failure, undefined, "Bun fixture failure");
			assert.equal(child.exitCode, 0, "Bun cleanup failed");
		},
	};
}

async function startEveServer({
	port,
	hostRoot,
	authSecret,
	controlUrl,
	controlSecret,
	pause = false,
}) {
	const baseUrl = `http://127.0.0.1:${port}`;
	const child = spawn(
		process.execPath,
		[join(tempRoot, ".output", "server", "index.mjs")],
		{
			cwd: hostRoot,
			env: {
				PATH: process.env.PATH,
				HOME: hostRoot,
				TMPDIR: hostRoot,
				HOST: "127.0.0.1",
				NITRO_HOST: "127.0.0.1",
				PORT: String(port),
				NITRO_PORT: String(port),
				EVE_TELEMETRY_DISABLED: "1",
				EVE_SCHEDULES_DISABLED: "1",
				MIRLA_TERMINAL: free ? "free" : terminal ? "1" : "0",
				MIRLA_PRIVATE_COMPARISON: privateMode ? "1" : "0",
				MIRLA_PAUSE_AFTER_RECEIPT: pause ? "1" : "0",
				WORKFLOW_LOCAL_DATA_DIR: join(hostRoot, ".eve", ".workflow-data"),
				WORKFLOW_LOCAL_BASE_URL: baseUrl,
				MIRLA_COMPAT_AUTH_SECRET: authSecret,
				MIRLA_CONTROL_URL: controlUrl,
				MIRLA_CONTROL_SECRET: controlSecret,
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);

	child.stdout.resume();
	child.stderr.resume();
	try {
		await waitForHealth(`${baseUrl}/eve/v1/health`, child);
	} catch (error) {
		await stopChild(child, "SIGKILL");
		throw error;
	}
	let crashed = false;
	return {
		baseUrl,
		async killHard() {
			assert.equal(child.exitCode, null);
			assert.equal(child.signalCode, null);
			await stopChild(child, "SIGKILL");
			assert.equal(child.signalCode, "SIGKILL");
			crashed = true;
		},
		async stop() {
			if (crashed) return;
			assert.equal(child.exitCode, null, "Eve exited before teardown");
			assert.equal(child.signalCode, null, "Eve terminated before teardown");
			await stopChild(child, "SIGTERM", 12000);
			assert.equal(child.signalCode, null, "Eve cleanup interrupted");
			assert.equal(child.exitCode, 0, "Eve cleanup failed");
		},
	};
}

function makeClient(baseUrl, token, extra = {}) {
	return new Client({
		baseUrl,
		auth: token ? { bearer: token } : undefined,
		...extra,
	});
}

const suite = terminal
	? "Local Eve worker terminal"
	: initiative
		? "PA-10/11/17/23–28 local approval and delegated work"
		: privateMode
			? "PA-03–07/14/15/19–22 private Eve tools and recovery"
			: "PA-01/02/12/13/16/19 isolated Eve compatibility proof";

describe(suite, () => {
	const authSecret = randomBytes(32).toString("hex");
	const controlSecret = randomBytes(32).toString("hex");

	const hostRoot = mkdtempSync(join(tempRoot, "shared-"));

	const tokenA = createSyntheticJwt({
		secret: authSecret,
		subject: "user:principal-a",
		principalType: "user",
		allowAgentInfo: false,
	});
	const tokenB = createSyntheticJwt({
		secret: authSecret,
		subject: "user:principal-b",
		principalType: "user",
		allowAgentInfo: false,
	});
	const tokenService = createSyntheticJwt({
		secret: authSecret,
		subject: "service:mirla-compat-probe",
		principalType: "service",
		allowAgentInfo: true,
	});

	let bunControl;
	let eveServer;

	before(async () => {
		for (const file of ["agent", "privacy.mjs", "protocol.mjs", "package.json"])
			cpSync(join(COMPAT_ROOT, file), join(tempRoot, file), {
				recursive: true,
			});
		if (terminal || initiative)
			cpSync(
				join(COMPAT_ROOT, terminal ? "terminal-tool.mjs" : "approval.mjs"),
				join(tempRoot, "agent/tools/mirla_worker_control.mjs"),
			);
		if (privateMode) {
			mkdirSync(join(tempRoot, "agent/instructions"));
			cpSync(
				join(COMPAT_ROOT, "private-recall.mjs"),
				join(tempRoot, "agent/instructions/recall.mjs"),
			);
			cpSync(
				join(COMPAT_ROOT, "private-tools.mjs"),
				join(tempRoot, "agent/tools/mirla_worker_control.mjs"),
			);
		}
		symlinkSync(
			join(COMPAT_ROOT, "node_modules"),
			join(tempRoot, "node_modules"),
			"dir",
		);
		const build = await runCommand(
			EVE_BIN,
			["build", "--skip-sandbox-prewarm"],
			{
				cwd: tempRoot,
				env: {
					PATH: process.env.PATH,
					HOME: tempRoot,
					TMPDIR: tempRoot,
					EVE_TELEMETRY_DISABLED: "1",
					EVE_SCHEDULES_DISABLED: "1",
				},
			},
		);
		assert.equal(
			build.code,
			0,
			`eve build failed:\n${build.stdout}\n${build.stderr}`,
		);

		if (privateMode || initiative || terminal) return;
		bunControl = await startBunWorkerControl({
			adminKey: admin,
			secret: controlSecret,
		});
		const evePort = await getFreeLoopbackPort();
		eveServer = await startEveServer({
			port: evePort,
			hostRoot,
			authSecret,
			controlUrl: bunControl.url,
			controlSecret,
		});
	});

	after(async () => {
		try {
			if (eveServer) await eveServer.stop();
		} finally {
			try {
				if (bunControl) await bunControl.stop();
			} finally {
				rmSync(tempRoot, { recursive: true, force: true });
			}
		}
	});

	if (privateMode) {
		// This fixture submits calls serially. Preserve event order across types.
		function checkCalls(events, count, previous = []) {
			const phases = ["call.requested", "call.started", "call.settled"];
			const calls = events.filter((event) => phases.includes(event.type));
			assert.equal(calls.length, count * phases.length);
			const seen = new Set();
			for (let i = 0; i < calls.length; i += phases.length) {
				const id = calls[i].data.callId;
				assert.ok(typeof id === "string" && id.length > 0 && !seen.has(id));
				seen.add(id);
				for (const [offset, phase] of phases.entries()) {
					assert.equal(calls[i + offset].type, phase);
					assert.ok(calls[i + offset].data.callId === id);
				}
			}
			const ids = [...seen];
			assert.deepEqual(ids.slice(0, previous.length), previous);
			return ids;
		}

		test("only the current successful tool result can complete or interrupt a read", () => {
			const name = "computer_run";
			const call = { type: "tool-call", toolCallId: "current", toolName: name };
			const result = {
				type: "tool-result",
				toolCallId: "current",
				toolName: name,
				output: { type: "json", value: { verified: true } },
			};
			const prompt = (...results) => [
				{ role: "user", content: "read computer_run" },
				{ role: "assistant", content: [call] },
				{ role: "tool", content: results },
			];
			checkCurrentResult(prompt(result), name, "current");
			// Compaction can remove all other evidence of a previously valid pair.
			assert.throws(
				() => checkCurrentResult(prompt(result), name, "next"),
				/Mismatched private tool result/,
			);
			for (const wrong of [
				[{ ...result, toolCallId: "previous" }],
				[{ ...result, output: { ...result.output, type: "error-json" } }],
				[{ ...result, output: { value: result.output.value } }],
				[{ ...result, output: result.output.value }],
				[{ ...result, toolName: "memory_search" }],
				[{ ...result, output: { type: "json", value: { verified: false } } }],
				[result, result],
				[],
			])
				assert.throws(
					() => checkCurrentResult(prompt(...wrong), name, "current"),
					/private tool result/,
				);
			assert.throws(
				() =>
					checkCurrentResult(
						[...prompt(result), ...prompt(result)],
						name,
						"current",
					),
				/private tool result/,
			);
		});

		test("saved history rejects known handles and out-of-order settlements", () => {
			const handle = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
			const hashes = [sha256Hex(handle)];
			const system = { role: "system", content: "scoped-recall-confirmed" };
			assert.equal(
				checkInstructions([{ ...system, id: randomUUID() }], hashes),
				true,
			);
			for (const message of [
				{ ...system, metadata: { handle } },
				{ role: "user", content: handle.toUpperCase() },
			])
				assert.throws(
					() => checkInstructions([message], hashes),
					/Issued handle/,
				);
			const history = [{ metadata: { id: randomUUID() } }];
			checkSnapshot({ history }, [handle]);
			assert.throws(
				() =>
					checkSnapshot({ metadata: { handle: handle.toUpperCase() } }, [
						handle,
					]),
				/Handle captured/,
			);
			assert.throws(
				() => checkSnapshot({ history: [{ metadata: { handle } }] }, [handle]),
				/Handle captured/,
			);
			assert.throws(
				() => checkSnapshot({ checkpoint: { metadata: { handle } } }, [handle]),
				/Handle captured/,
			);
			const events = Array.from({ length: 6 }, (_, i) =>
				["call.requested", "call.started", "call.settled"].map((type) => ({
					type,
					data: { callId: String(i) },
				})),
			).flat();
			const atBarrier = events.slice(0, 15);
			const previous = checkCalls(atBarrier, 5);
			assert.throws(
				() =>
					checkSnapshot({ events: atBarrier, metadata: { handle } }, [handle]),
				/Handle captured/,
			);
			const changedCompute = atBarrier.map((event) =>
				event.data.callId === "4"
					? { ...event, data: { callId: "changed" } }
					: event,
			);
			assert.throws(
				() => checkCalls(changedCompute, 5, previous),
				assert.AssertionError,
			);
			checkCalls(events, 6, previous);
			const replaced = events.map((event) =>
				event.data.callId === "2"
					? { ...event, data: { callId: "replacement" } }
					: event,
			);
			assert.throws(
				() => checkCalls(replaced, 6, previous),
				assert.AssertionError,
			);
			[events[1], events[2]] = [events[2], events[1]];
			assert.throws(() => checkCalls(events, 6), assert.AssertionError);
		});

		test("malformed discovery cannot expose a partial catalog", () => {
			const data = [
				"memory.search",
				"workspace.read",
				"skills.load",
				"skills.discover",
				"computer.run",
			].map((name) => ({ name, handle: randomUUID() }));
			assert.ok(validCatalog({ ok: true, data }));
			for (const ok of [false, "false", 1, null, undefined])
				assert.equal(validCatalog({ ok, data }), false);
			for (let count = 0; count < data.length; count++)
				assert.equal(
					validCatalog({ ok: true, data: data.slice(0, count) }),
					false,
				);
			for (const invalid of [null, {}, [...data, data[0]]])
				assert.equal(validCatalog({ ok: true, data: invalid }), false);
			const [entry, second, ...rest] = data;
			for (const invalid of [
				null,
				{},
				{ ...entry, handle: 42 },
				{ ...entry, handle: "bad" },
				{ ...entry, name: "unknown" },
				{ ...entry, extra: true },
				{ ...entry, name: second.name },
				{ ...entry, handle: second.handle },
			])
				assert.equal(
					validCatalog({ ok: true, data: [invalid, second, ...rest] }),
					false,
				);
		});
		test("temporary recall permits message IDs but excludes handles and saved markers", () => {
			const message = {
				role: "system",
				id: randomUUID(),
				content: "scoped-recall-confirmed",
			};
			assert.equal(checkInstructions([message]), true);
			assert.equal(checkInstructions([]), false);
			for (const invalid of [
				{ ...message, role: "user" },
				{ ...message, content: "", metadata: { text: message.content } },
				{ ...message, content: [{ metadata: message.content }] },
			])
				assert.throws(
					() => checkInstructions([invalid]),
					/Recall marker outside system content/,
				);
			assert.throws(
				() =>
					checkInstructions([
						{ ...message, content: `${message.content} ${randomUUID()}` },
					]),
				/Handle in temporary instructions/,
			);
			checkSnapshot({ events: [{ id: message.id }] });
			for (const marker of [
				"Itinerary venue",
				"artifacts/itinerary-digest.txt",
			])
				assert.throws(
					() => checkSnapshot({ metadata: { value: marker } }),
					/Unexpected private content/,
				);
			assert.throws(
				() => checkSnapshot({ history: [message] }),
				/Recall confirmation persisted/,
			);
			assert.throws(
				() => checkSnapshot({ events: [{ data: message.content }] }),
				/Recall confirmation persisted/,
			);
		});
		test("explicit reads require the complete catalog on every model step", () => {
			const tools = [
				"memory.search",
				"skills.discover",
				"skills.load",
				"computer.run",
				"workspace.read",
			].map((name) => ({
				name: name.replace(".", "_"),
				description: `Authorized synthetic private check: ${name} memo-hit`,
			}));
			assert.equal(checkDescriptions(tools, { authorizedRead: true }), true);
			for (const invalid of [
				tools.slice(0, -1),
				[...tools.slice(0, -1), tools[0]],
			])
				assert.throws(
					() => checkDescriptions(invalid, { authorizedRead: true }),
					/Unexpected read catalog/,
				);
		});
		test("recall confirmation belongs only in system content, never a tool schema", () => {
			const marker = "scoped-recall-confirmed";
			const prompt = [{ role: "system", content: marker }];
			const tool = {
				name: "memory_search",
				description:
					"Authorized synthetic private check: memory.search memo-hit",
				inputSchema: { type: "object" },
			};
			assert.equal(checkInstructions(prompt), true);
			assert.equal(checkDescriptions([tool]), true);
			for (const variant of [marker.toUpperCase(), "Scoped-Recall-Confirmed"]) {
				for (const message of [
					{ role: "user", content: variant },
					{ role: "system", content: variant },
					{ role: "system", content: marker, metadata: { value: variant } },
				])
					assert.throws(() => checkInstructions([message]), /Recall marker/);
				assert.throws(
					() =>
						checkDescriptions([
							{ ...tool, inputSchema: { nested: { description: variant } } },
						]),
					/Recall marker/,
				);
			}
			const leaked = {
				...tool,
				inputSchema: { ...tool.inputSchema, description: marker },
			};
			assert.throws(
				() => checkDescriptions([leaked]),
				/Recall marker outside system content/,
			);
		});
		test("model descriptions reject even a transient handle", () => {
			const name = "memory_search";
			const description =
				"Authorized synthetic private check: memory.search memo-hit";
			const hit = { name, description, inputSchema: { type: "object" } };
			const fill = {
				name: "workspace_read",
				description:
					"Authorized synthetic private check: workspace.read memo-fill",
			};
			assert.equal(checkDescriptions([hit]), true);
			assert.equal(checkDescriptions([fill]), false);
			assert.equal(checkDescriptions([]), false);
			assert.throws(
				() => checkDescriptions([hit, fill]),
				/Inconsistent private tool memo state/,
			);
			assert.throws(
				() =>
					checkDescriptions([
						{ name, description, inputSchema: { description: randomUUID() } },
					]),
				/Unexpected private tool description/,
			);
			assert.throws(
				() =>
					checkDescriptions([
						{ name, description: `${description} ${randomUUID()}` },
					]),
				/Unexpected private tool description/,
			);
		});
		test("advice alone fails both model and snapshot controls", () => {
			const leaked = {
				verified: true,
				advice:
					"Read the published workspace revision and confirm the digest before reporting.",
			};
			assert.throws(
				() => checkProjection(leaked),
				/Unexpected private tool result/,
			);
			assert.throws(
				() => assertNoPrivateBody([{ output: leaked }]),
				/Unexpected private content/,
			);
			assert.throws(
				() => assertNoPrivateBody({ events: [{ data: leaked }] }),
				/Unexpected private content/,
			);
			assert.throws(
				() => assertNoPrivateBody({ text: "mirla-artifact/1" }),
				/Unexpected private content/,
			);
			checkProjection({ verified: true });
			assert.equal(verifiedResponse(null), false);
			assert.equal(verifiedResponse(undefined), false);
			assert.equal(verifiedResponse({ ok: true, data: leaked }), false);
			assert.equal(
				verifiedResponse({ ok: true, data: { verified: true } }),
				true,
			);
			assert.equal(
				verifiedResponse({ ok: false, data: { verified: true } }),
				false,
			);
		});
		test("private tools, withdrawal, compaction and recovery", async (t) => {
			const { baseUrl, command, restart, toolKey, controlUrl, hostRoot } =
				await isolatedHost(t, true);
			const client = makeClient(baseUrl, tokenA);
			const { session, delivery } = await client.sessions.create({
				message: "no-effect: private setup",
			});
			const coldDenied = {
				names: [],
				warm: false,
				compact: false,
				privateContext: false,
				memoHit: false,
			};
			async function inspectFirstTurn(turn) {
				const result = await turn.result({
					signal: AbortSignal.timeout(10000),
				});
				assert.equal(result.status, "completed");
				assert.deepEqual(JSON.parse(result.reply), coldDenied);
			}
			await inspectFirstTurn(delivery);
			const invoke = async (action, payload = {}) => {
				const r = await command(action, payload);
				assert.equal(r.status, 200, action);
				return r.data;
			};
			await invoke("admit", { session: session.id });
			const probe = (overrides = {}) =>
				callControlEndpoint({
					baseUrl: controlUrl,
					secret: toolKey,
					caller: "eve-host",
					path: "/control/v1/operation",
					payload: {
						principal: "mirla-compat:user:principal-a",
						session: session.id,
						action: "list",
						...overrides,
					},
				});
			assert.equal(
				(await probe({ principal: "mirla-compat:user:principal-b" })).status,
				403,
			);
			assert.equal((await probe({ session: randomUUID() })).status, 403);
			const original = await probe();
			assert.equal(original.status, 200);
			assert.ok(validCatalog(original));
			assert.equal(original.data.length, 5);
			await invoke("refresh");
			const granted = await probe();
			assert.equal(granted.status, 200);
			assert.ok(validCatalog(granted));
			assert.equal(granted.data.length, 5);
			for (const { handle } of original.data) {
				assert.ok(
					!granted.data.some((row) => row.handle === handle),
					"Handle survived refresh",
				);
				assert.equal((await probe({ action: "read", handle })).status, 403);
			}
			assert.deepEqual(await invoke("steps"), []);
			assert.equal(
				(await probe({ action: "read", handle: randomUUID() })).status,
				403,
			);
			const handles = [...original.data, ...granted.data].map(
				(row) => row.handle,
			);
			writeFileSync(
				join(hostRoot, "issued-handles.json"),
				JSON.stringify(
					handles.map((handle) => sha256Hex(handle.toLowerCase())),
				),
				{ mode: 0o600, flag: "wx" },
			);
			const savedCalls = new Map();
			const expectedSteps = [];
			const checkSteps = async (...steps) => {
				expectedSteps.push(...steps);
				assert.deepEqual(
					await invoke("steps"),
					expectedSteps,
					"Unexpected recall or tool completion order",
				);
			};
			// Reads are serial. Keep the expected ID outside compactable model history
			// and unchanged while the interrupted delivery resumes.
			const beginRead = () =>
				writeFileSync(
					join(hostRoot, "expected-call-id"),
					`read-${randomUUID()}`,
				);
			const inspect = async (target, message) => {
				if (message.startsWith("read ")) beginRead();
				await checkSteps();
				const r = await (await target.send(message)).result({
					signal: AbortSignal.timeout(10000),
				});
				assert.equal(r.status, "completed");
				const reply = JSON.parse(r.reply);
				if (message.startsWith("read ")) {
					await checkSteps(
						"recall",
						message.slice(5).replace("_", "."),
						"recall",
					);
				} else if (!reply.privateContext) {
					await checkSteps();
				} else if (message === "compact catalog") {
					// Eve resolves instructions on both sides of the checkpoint.
					await checkSteps("recall", "recall");
				} else {
					await checkSteps("recall");
				}
				return reply;
			};
			const names = [
				"computer_run",
				"memory_search",
				"skills_discover",
				"skills_load",
				"workspace_read",
			];
			assert.deepEqual(await inspect(session, "catalog"), {
				names,
				warm: false,
				compact: false,
				privateContext: true,
				memoHit: false,
			});
			for (const name of names.slice(1)) {
				assert.deepEqual(await inspect(session, `read ${name}`), {
					verified: true,
				});
			}
			await inspectSaved(session, 4);
			await checkSteps();
			beginRead();
			const active = await session.send("read computer_run");
			let barrier = false;
			for await (const e of active.stream({
				signal: AbortSignal.timeout(15000),
			})) {
				if (e.type === "content.delta" && e.data.delta === "receipt-barrier") {
					barrier = true;
					break;
				}
			}
			assert.ok(barrier);
			await inspectSaved(session, 5);
			await checkSteps("recall", "computer.run", "recall");
			const fills = () => statSync(join(hostRoot, "catalog-fills")).size;
			assert.equal(fills(), 1);
			const before = await invoke("state");
			assert.deepEqual(before, { executions: 1, settled: 0, held: 1 });
			await restart();
			const recovered = await active.result({
				signal: AbortSignal.timeout(15000),
			});
			assert.equal(recovered.status, "completed");
			assert.equal(recovered.deliveryId, active.deliveryId);
			assert.equal(recovered.sessionId, session.id);
			assert.equal(fills(), 1);
			assert.deepEqual(JSON.parse(recovered.reply), {
				verified: true,
				memoHit: true,
			});
			await checkSteps("recall");
			const resumed = client.sessions.attach(session.id);
			await inspectSaved(resumed, 5);
			assert.deepEqual(await invoke("state"), before);
			const after = await invoke("recover");
			assert.deepEqual(after, { executions: 1, settled: 1, held: 0 });
			assert.deepEqual(await invoke("recover"), after);
			assert.deepEqual(await inspect(resumed, "catalog"), {
				names,
				warm: true,
				compact: false,
				privateContext: true,
				memoHit: true,
			});
			async function inspectSaved(target, count) {
				const snapshot = await target.snapshot({
					signal: AbortSignal.timeout(5000),
				});
				checkSnapshot(snapshot, handles);
				savedCalls.set(
					target.id,
					checkCalls(snapshot.events, count, savedCalls.get(target.id)),
				);
			}
			await inspectSaved(resumed, 5);
			// Compact while authorized, then warm a new tool result on the checkpoint.
			assert.deepEqual(await inspect(resumed, "compact catalog"), {
				names,
				warm: false,
				compact: true,
				privateContext: true,
				memoHit: true,
			});
			await inspectSaved(resumed, 5);
			assert.deepEqual(await inspect(resumed, "read memory_search"), {
				verified: true,
			});
			await inspectSaved(resumed, 6);
			assert.deepEqual(await inspect(resumed, "catalog"), {
				names,
				warm: true,
				compact: true,
				privateContext: true,
				memoHit: true,
			});
			assert.deepEqual(
				expectedSteps.filter((step) => step !== "recall"),
				[
					"memory.search",
					"skills.discover",
					"skills.load",
					"workspace.read",
					"computer.run",
					"memory.search",
				],
			);
			await inspectSaved(resumed, 6);
			await invoke("withdraw");

			const denied = {
				names: [],
				warm: true,
				compact: true,
				privateContext: false,
				memoHit: false,
			};
			assert.deepEqual(await inspect(resumed, "catalog"), denied);
			const rejected = { sourceDenied: true, hooks: ["list", "recall"] };
			assert.deepEqual(await invoke("denials"), rejected);
			for (const { handle } of granted.data)
				assert.equal((await probe({ action: "read", handle })).status, 403);
			const fresh = await client.sessions.create({
				message: "no-effect: fresh",
			});
			await inspectFirstTurn(fresh.delivery);
			await inspectSaved(fresh.session, 0);
			await invoke("rebind", { session: fresh.session.id });
			assert.deepEqual(await invoke("denials"), {
				sourceDenied: false,
				hooks: [],
			});
			assert.deepEqual(await inspect(fresh.session, "catalog"), coldDenied);
			assert.deepEqual(await invoke("denials"), rejected);
			// Four reads, the interrupted compute and one post-compaction read.
			await inspectSaved(resumed, 6);
			await inspectSaved(fresh.session, 0);
			await checkSteps();
			assert.equal(fills(), 1);
			assert.deepEqual(await invoke("state"), after);
			console.log(
				"Verified artifact parity and interrupted operation",
				JSON.stringify({ before, after, digests: await invoke("digests") }),
			);
		});
		return;
	}
	if (terminal) {
		test(
			dogfood
				? "operator observation only, no correctness verdict"
				: "correlated local worker turns",
			async (t) => {
				const { run } = await import("../terminal-client.mjs");
				const { baseUrl, command, restart } = await isolatedHost(t);
				await run(
					() => makeClient(baseUrl, tokenA),
					command,
					restart,
					(id) =>
						expectMissingSession(
							makeClient(baseUrl, tokenB).sessions.attach(id),
						),
					dogfood,
					free,
					itinerary,
					reconnect
						? {
								baseUrl,
								bearer: tokenA,
								portable,
								interruptFirstRead: new URL(import.meta.url).searchParams.has(
									"interruptFirstRead",
								),
							}
						: undefined,
				);
			},
		);
		return;
	}
	if (initiative) {
		for (const mode of ["supersede", "approve", "deny", "retire"]) {
			test(`restart while paused with ${mode}`, async (t) => {
				const { baseUrl, command, restart } = await isolatedHost(t);
				const { session, delivery } = await makeClient(
					baseUrl,
					tokenA,
				).sessions.create({ message: "no-effect: setup" });
				assert.equal((await delivery.result()).status, "completed");
				const adminCall = async (action) => {
					const response = await command(action, { session: session.id });
					assert.equal(response.status, 200);
					return response.data;
				};
				const initial = await adminCall("bind");
				assert.deepEqual(initial, {
					spent: 0,
					held: 0,
					requests: 0,
					replies: 0,
					wakes: 0,
					notices: 0,
				});
				const paused = await (
					await session.send("Check the citation")
				).result();
				assert.equal(paused.status, "awaiting-input");
				assert.equal(paused.interactions.length, 1);
				const [{ interactionId, request }] = paused.interactions;
				assert.equal(request.kind, "approval");
				assert.match(interactionId, /\S/);
				await restart();
				const resumed = makeClient(baseUrl, tokenA).sessions.attach(session.id);
				await expectMissingSession(
					makeClient(baseUrl, tokenB).sessions.attach(session.id),
				);
				assert.deepEqual(await adminCall("state"), initial);
				const pausedEvents = (await resumed.snapshot()).events;
				assert.equal(
					pausedEvents.filter(
						(e) =>
							e.type === "turn.paused" &&
							e.data.awaiting.some((a) => a.interactionId === interactionId),
					).length,
					1,
				);
				if (mode === "supersede" || mode === "retire") await adminCall(mode);
				const answer = {
					interactionId,
					optionId: mode === "deny" ? "deny" : "approve",
				};
				const result = await (await resumed.respond([answer])).result({
					signal: AbortSignal.timeout(12000),
				});
				assert.equal(result.status, "completed");
				const answeredEvents = (await resumed.snapshot()).events;
				if (mode === "deny") {
					const requests = pausedEvents.filter(
						(e) =>
							e.type === "interaction.opened" &&
							e.data.interactionId === interactionId,
					);
					assert.equal(requests.length, 1);
					const deniedCall = requests[0].data.subject.callId;
					assert.match(deniedCall, /\S/);
					assert.deepEqual(
						answeredEvents
							.filter(
								(e) =>
									e.type === "call.settled" && e.data.callId === deniedCall,
							)
							.map((e) => e.data.outcome),
						["rejected"],
					);
				}
				const submitted = answeredEvents.filter(
					(e) =>
						e.type === "response.submitted" &&
						e.data.interactionId === interactionId,
				);
				assert.equal(submitted.length, 1);
				assert.equal(submitted[0].data.value.optionId, answer.optionId);
				assert.equal(submitted[0].data.deliveryId, result.deliveryId);
				assert.deepEqual(await adminCall("attempts"), {
					attempts: mode === "deny" ? 0 : 1,
				});
				const after = await adminCall("state");
				if (mode === "approve") {
					assert.equal(
						result.reply,
						'worker-result:{"status":200,"result":"verified"}',
					);
					assert.ok(after.spent > 0 && after.spent <= 50);
					assert.deepEqual(after, {
						spent: after.spent,
						held: 0,
						requests: 1,
						replies: 1,
						wakes: 1,
						notices: 0,
					});
				} else if (mode === "retire") {
					assert.equal(
						result.reply,
						'worker-result:{"status":403,"result":"peer unavailable"}',
					);
					assert.ok(after.spent > 0 && after.spent <= 50);
					assert.deepEqual(after, {
						...initial,
						wakes: 1,
						requests: 1,
						spent: after.spent,
					});
				} else {
					if (mode === "supersede")
						assert.equal(
							result.reply,
							'worker-result:{"status":409,"result":"superseded","revision":2}',
						);
					assert.deepEqual(after, initial);
				}
				// A new approved call on the same session must never reopen a consumed grant.
				if (mode === "approve") {
					const retry = await (
						await resumed.send("Check the citation")
					).result();
					assert.equal(retry.status, "awaiting-input");
					const [next] = retry.interactions;
					assert.notEqual(next.interactionId, interactionId);
					const stale = await (await resumed.respond([answer])).result();
					const events = (await resumed.snapshot()).events;
					// Eve 1.10 treats this stale answer as new input and withdraws
					// the open interaction. A completed delivery is not an approval.
					const start = events.findIndex(
						(e) =>
							e.type === "delivery.admitted" &&
							e.data.deliveryId === stale.deliveryId,
					);
					assert.ok(start >= 0);
					const opened = events
						.slice(0, start)
						.filter(
							(e) =>
								e.type === "interaction.opened" &&
								e.data.interactionId === next.interactionId,
						);
					assert.equal(opened.length, 1);
					const pendingCall = opened[0].data.subject.callId;
					assert.match(pendingCall, /\S/);
					const facts = events.slice(start);
					assert.equal(
						facts.some((e) => e.type === "response.submitted"),
						false,
					);
					assert.deepEqual(
						facts
							.filter(
								(e) =>
									e.type === "interaction.settled" &&
									e.data.interactionId === next.interactionId,
							)
							.map((e) => [e.data.outcome, e.data.reason]),
						[["withdrawn", "superseded-by-message"]],
					);
					assert.deepEqual(
						facts
							.filter((e) => e.type === "call.settled")
							.map((e) => [e.data.callId, e.data.outcome]),
						[[pendingCall, "rejected"]],
					);
					assert.deepEqual(await adminCall("attempts"), { attempts: 1 });
					assert.deepEqual(await adminCall("state"), after);
					const fresh = await (
						await resumed.send("Check the citation")
					).result();
					assert.equal(fresh.status, "awaiting-input");
					const [again] = fresh.interactions;
					assert.equal(
						new Set([interactionId, next.interactionId, again.interactionId])
							.size,
						3,
					);
					const replay = await (
						await resumed.respond([
							{ interactionId: again.interactionId, optionId: "approve" },
						])
					).result();
					assert.equal(
						replay.reply,
						'worker-result:{"status":409,"result":"consumed"}',
					);
					assert.deepEqual(await adminCall("attempts"), { attempts: 2 });
					assert.deepEqual(await adminCall("state"), after);
				}
			});
		}
		return;
	}
	test("health, defaultTools off, operator info separation, and unauthenticated denial (PA-01/02)", async () => {
		const serviceClient = makeClient(eveServer.baseUrl, tokenService);
		const clientA = makeClient(eveServer.baseUrl, tokenA);
		const unauthClient = makeClient(eveServer.baseUrl, null);

		const health = await serviceClient.health();
		assert.equal(health.ok, true);
		assert.equal(health.status, "ready");
		assert.ok(health.workflowId);

		const info = await serviceClient.info();
		const registeredToolNames = info.tools.static.map((tool) => tool.name);
		for (const builtin of BUILTIN_TOOL_NAMES) {
			assert.ok(
				!registeredToolNames.includes(builtin),
				`Expected built-in tool '${builtin}' to be disabled`,
			);
		}
		assert.deepEqual(registeredToolNames, ["mirla_worker_control"]);
		assert.equal(info.tools.dynamic.length, 0);

		// User principal cannot inspect operator /eve/v1/info
		await assert.rejects(
			() => clientA.info(),
			(error) => error?.status === 403,
		);

		// Unauthenticated caller cannot create a session
		await assert.rejects(
			() => unauthClient.sessions.create({ message: "no-effect: unauth" }),
			(error) => error instanceof ClientError && error.status === 401,
		);
	});

	test("no-effect turn completes via Eve HTTP client with zero worker operations (PA-01/02/12/13)", async () => {
		const clientA = makeClient(eveServer.baseUrl, tokenA);
		const { session, delivery } = await clientA.sessions.create({
			message: "no-effect: check itinerary status",
		});
		const result = await delivery.result();
		assert.equal(result.status, "completed");
		assert.equal(result.outcome, "handled");
		assert.equal(result.reply, "no-effect-ack:check itinerary status");
		assert.ok(session.id.length > 0);
		for (const message of [
			"catalog",
			"read memory_search",
			"compact catalog",
		]) {
			const turn = await (await session.send(message)).result({
				signal: AbortSignal.timeout(10000),
			});
			assert.equal(turn.reply, `echo:${message}`);
		}
		assert.equal((await control("state")).data.executions, 0);
	});
	function control(action, payload = {}) {
		return callControlEndpoint({
			baseUrl: bunControl.url,
			secret: admin,
			caller: "compat-harness",
			path: `/control/v1/${action}`,
			payload,
		});
	}

	async function expectMissingSession(session) {
		await assert.rejects(
			async () => {
				for await (const _event of session.stream({
					follow: false,
					reconnect: false,
				})) {
					assert.fail("Unexpected session event");
				}
			},
			(error) => error instanceof ClientError && error.status === 404,
		);
	}
	test("second principal is denied stream, prewarm, send, and cancel on Principal A's session (PA-01/02)", async () => {
		const clientA = makeClient(eveServer.baseUrl, tokenA);
		const clientB = makeClient(eveServer.baseUrl, tokenB);

		const { session: sessionA, delivery } = await clientA.sessions.create({
			message: "no-effect: private note",
		});
		const result = await delivery.result();
		assert.equal(result.status, "completed");

		const sessionB = clientB.sessions.attach(sessionA.id);

		await expectMissingSession(sessionB);
		const prewarmB = await sessionB.prewarm();
		assert.equal(prewarmB.status, "no_active_session");

		await assert.rejects(
			() => sessionB.send("no-effect: hijack attempt"),
			(error) =>
				error instanceof SessionNotActiveError &&
				error.code === "session_not_active",
		);

		await assert.rejects(
			() => sessionB.cancel(),
			(error) =>
				error instanceof SessionNotActiveError &&
				error.code === "session_not_active",
		);
	});

	test("cursor reconnect resumes live stream from saved streamIndex without loss or duplication (PA-12/13/16)", async () => {
		const clientA = makeClient(eveServer.baseUrl, tokenA);
		const { session } = await clientA.sessions.create({
			message: "stream:slow:alpha|beta|gamma|delta",
		});

		const abortDisconnect = new AbortController();
		const prefixEvents = [];
		let savedCursor = 0;
		let sawDelta = false;

		try {
			for await (const event of session.stream({
				signal: abortDisconnect.signal,
			})) {
				prefixEvents.push(event);
				if (event.type === "content.delta") {
					sawDelta = true;
				}
				if (event.meta.endOfLine !== false) {
					savedCursor = event.meta.next ?? event.meta.position.line + 1;
					if (sawDelta) {
						abortDisconnect.abort(new Error("simulated client disconnect"));
						break;
					}
				}
			}
		} catch (error) {
			if (!abortDisconnect.signal.aborted) throw error;
		}

		assert.ok(
			sawDelta && abortDisconnect.signal.aborted,
			"Expected a disconnect during content",
		);
		assert.ok(savedCursor > 0, "Expected positive streamIndex cursor");

		// Reconnect from exact saved streamIndex using a fresh Client + ClientSession handle
		const reconnectClientA = makeClient(eveServer.baseUrl, tokenA);
		const resumedSession = reconnectClientA.sessions.attach(session.id, {
			streamIndex: savedCursor,
		});
		const suffixEvents = [];
		let sawTurnSettled = false;
		for await (const event of resumedSession.stream()) {
			suffixEvents.push(event);
			if (event.type === "turn.settled") {
				sawTurnSettled = true;
			}
			if (sawTurnSettled && event.meta.endOfLine !== false) {
				break;
			}
		}

		assert.ok(sawTurnSettled, "Expected turn settlement after reconnect");
		assert.notEqual(suffixEvents.at(-1).meta.endOfLine, false);
		assert.equal(
			suffixEvents[0].meta.position.line,
			savedCursor,
			"Expected exact cursor handoff at saved streamIndex without overlap or gap",
		);

		const combined = [...prefixEvents, ...suffixEvents];
		// Verify no duplicate (line, index) events across the disconnect/reconnect boundary
		const seenCoords = new Set();
		for (const event of combined) {
			const coord = `${event.meta.position.line}:${event.meta.position.index}`;
			assert.ok(!seenCoords.has(coord), `Duplicate event coordinate ${coord}`);
			seenCoords.add(coord);
		}

		const fullText = combined
			.filter((event) => event.type === "content.delta")
			.map((event) => event.data.delta)
			.join("");
		assert.equal(fullText, "alpha beta gamma delta");

		const snapshot = await reconnectClientA.sessions
			.attach(session.id)
			.snapshot();
		assert.equal(snapshot.events.length, combined.length);
	});

	test("cancel stops an in-flight turn cleanly and keeps session usable (PA-12/16)", async () => {
		const clientA = makeClient(eveServer.baseUrl, tokenA);
		const { session, delivery } = await clientA.sessions.create({
			message: "cancel:hold:long-work",
		});

		let activeTurnId = null;
		const seenText = [];
		for await (const event of delivery.stream()) {
			if (event.type === "delivery.consumed" && event.data?.turnId) {
				activeTurnId = event.data.turnId;
			}
			if (event.type === "content.delta" && event.data?.delta) {
				seenText.push(event.data.delta);
			}
			if (activeTurnId && seenText.length > 0) {
				break;
			}
		}
		assert.ok(activeTurnId, "Expected turnId from delivery.consumed");

		const cancelDelivery = await session.cancel({ turnId: activeTurnId });
		const cancelResult = await cancelDelivery.result();
		assert.equal(cancelResult.status, "completed");

		const originalResult = await delivery.result();
		assert.equal(originalResult.status, "cancelled");
		assert.ok(
			!(originalResult.reply ?? "").includes("completed-after-hold"),
			"Cancelled turn must not complete post-hold output",
		);

		// Session remains usable for a subsequent turn
		const followUp = await session.send("no-effect: after-cancel");
		const followUpResult = await followUp.result();
		assert.equal(followUpResult.status, "completed");
		assert.equal(followUpResult.reply, "no-effect-ack:after-cancel");
	});

	async function isolatedHost(t, pause = false) {
		const adminKey = randomBytes(32).toString("hex");
		const toolKey = randomBytes(32).toString("hex");
		const worker = await startBunWorkerControl({ secret: toolKey, adminKey });
		let server;
		t.after(async () => {
			try {
				await server?.stop();
			} finally {
				await worker.stop();
			}
		});
		const port = await getFreeLoopbackPort();
		const options = {
			port,
			// Eve resolves its persisted workflow store relative to process.cwd().
			hostRoot: mkdtempSync(join(tempRoot, "host-")),
			authSecret,
			controlUrl: worker.url,
			controlSecret: toolKey,
		};
		const command = (action, payload = {}) =>
			callControlEndpoint({
				baseUrl: worker.url,
				secret: adminKey,
				caller: "compat-harness",
				path: `/control/v1/${action}`,
				payload,
			});
		server = await startEveServer({ ...options, pause });
		async function crash() {
			await server.killHard();
			assert.equal(await getFreeLoopbackPort(port), port);
		}
		return {
			baseUrl: server.baseUrl,
			hostRoot: options.hostRoot,
			toolKey,
			controlUrl: worker.url,
			command,
			crash,
			async restart() {
				await crash();
				server = await startEveServer(options);
			},
		};
	}
	test("between-turn history persists after completed turn and server restart (PA-13/19)", async (t) => {
		const { baseUrl, restart } = await isolatedHost(t);
		const clientA = makeClient(baseUrl, tokenA);
		const { session, delivery } = await clientA.sessions.create({
			message: "resume:turn1:venue=Redwood",
		});
		const turn1 = await delivery.result();
		assert.equal(turn1.status, "completed");
		assert.equal(turn1.reply, "recorded-turn1:venue=Redwood");

		const beforeCrash = await session.snapshot();
		const beforeCount = beforeCrash.events.length;
		assert.ok(beforeCount > 0);

		await restart();
		const restartedClientA = makeClient(baseUrl, tokenA);
		const resumedSession = restartedClientA.sessions.attach(session.id);

		const afterRestart = await resumedSession.snapshot();
		assert.equal(
			afterRestart.events.length,
			beforeCount,
			"Expected Turn 1 events to survive SIGKILL + restart",
		);

		const turn2Delivery = await resumedSession.send("resume:turn2:verify");
		const turn2 = await turn2Delivery.result();
		assert.equal(turn2.status, "completed");
		assert.equal(
			turn2.reply,
			"resumed-turn2:saw=resume:turn1:venue=Redwood|count=2",
		);
	});

	test("duplicate input yields a single operation across Eve idempotency and Bun worker control (PA-16/19)", async (t) => {
		const { baseUrl, controlUrl, command, crash, toolKey } =
			await isolatedHost(t);
		const foreign = await callControlEndpoint({
			baseUrl: controlUrl,
			secret: admin,
			caller: "compat-harness",
			path: "/control/v1/state",
			payload: {},
		});
		assert.equal(foreign.status, 401);
		const createOpId = `create-op-${randomUUID().slice(0, 8)}`;

		// 1) Duplicate session creation with identical operationId returns the same sessionId + deliveryId
		const createReq = () =>
			fetch(`${baseUrl}/eve/v1/session`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${tokenA}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					message: "no-effect: idempotent-create",
					operationId: createOpId,
				}),
			});
		const [c1Res, c2Res] = await Promise.all([createReq(), createReq()]);
		assert.equal(c1Res.status, 202);
		assert.equal(c2Res.status, 202);
		const c1 = await c1Res.json();
		const c2 = await c2Res.json();
		assert.match(c1.sessionId, /\S/);
		assert.match(c1.deliveryId, /\S/);
		assert.equal(c1.sessionId, c2.sessionId);
		assert.equal(c1.deliveryId, c2.deliveryId);

		// Wait for create turn to settle before follow-up
		const clientA = makeClient(baseUrl, tokenA);
		const session = clientA.sessions.attach(c1.sessionId);
		for await (const event of session.stream()) {
			if (event.type === "turn.settled") break;
		}

		const admission = { session: session.id, attempts: 1, wake: "commitments" };
		assert.equal(
			(await command("admit", { ...admission, attempts: 2 })).status,
			400,
		);
		assert.equal(
			(await command("admit", { ...admission, wake: "other" })).status,
			400,
		);
		const admit = await command("admit", admission);
		assert.equal(admit.status, 200);
		assert.equal((await command("admit", admission)).status, 409);
		const workerDirective = admit.data.input;
		const owner = {
			principal: "mirla-compat:user:principal-a",
			session: session.id,
		};
		const operation = (payload) =>
			callControlEndpoint({
				baseUrl: controlUrl,
				secret: toolKey,
				caller: "eve-host",
				path: "/control/v1/operation",
				payload,
			});
		const initial = (await command("state")).data;
		assert.equal(initial.executions, 0);
		const other = await makeClient(baseUrl, tokenB).sessions.create({
			message: workerDirective,
		});
		assert.match((await other.delivery.result()).reply, /"code":"denied"/);
		assert.notEqual(other.session.id, owner.session);
		assert.deepEqual((await command("state")).data, initial);
		// Vary one binding at a time at the worker boundary.
		for (const mismatch of [
			{ ...owner, principal: "mirla-compat:user:principal-b" },
			{ ...owner, session: other.session.id },
		]) {
			const denied = await operation(mismatch);
			assert.equal(denied.status, 403);
			assert.deepEqual(denied.data, { code: "denied" });
			assert.deepEqual((await command("state")).data, initial);
		}
		// 3) Send the exact same follow-up input twice with identical idempotencyKey
		const idempotencyKey = `idem-${randomUUID().slice(0, 8)}`;
		const sendFollowUp = () =>
			fetch(`${baseUrl}/eve/v1/session/${session.id}`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${tokenA}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					message: workerDirective,
					idempotencyKey,
				}),
			});

		const [firstRes, secondRes] = await Promise.all([
			sendFollowUp(),
			sendFollowUp(),
		]);
		assert.equal(firstRes.status, 202);
		assert.equal(secondRes.status, 202);
		const first = await firstRes.json();
		const second = await secondRes.json();
		assert.match(first.deliveryId, /\S/);
		assert.notEqual(first.deliveryId, c1.deliveryId);
		assert.equal(
			first.deliveryId,
			second.deliveryId,
			"Duplicate follow-up with same idempotencyKey must return the original deliveryId",
		);

		// Follow the accepted delivery, independent of the setup turn.
		for await (const event of clientA.sessions
			.attach(session.id)
			.stream({ signal: AbortSignal.timeout(5000) })) {
			if (
				event.type === "delivery.settled" &&
				event.data.deliveryId === first.deliveryId
			)
				break;
		}

		const firstLedger = {
			total: 1,
			settled: 1,
			pending: 0,
			spent: 1,
			held: 0,
			executions: 1,
			resumes: 0,
		};
		assert.deepEqual((await command("state")).data, firstLedger);
		const replay = await (await session.send(workerDirective)).result();
		assert.equal(replay.status, "completed");
		assert.match(replay.reply, /"replayed":true/);
		assert.ok(replay.reply.includes(admit.data.receipt));
		// A deduplicated Bun receipt alone could hide an extra Eve turn.
		const { events } = await session.snapshot({
			signal: AbortSignal.timeout(5000),
		});
		const deliveries = [c1.deliveryId, first.deliveryId, replay.deliveryId];
		assert.equal(new Set(deliveries).size, 3);
		const records = (type) =>
			events.filter((e) => e.type === type).map((e) => e.data);
		const consumed = records("delivery.consumed");
		const settled = records("delivery.settled");
		for (const rows of [consumed, settled]) {
			assert.deepEqual(
				rows.map((row) => row.deliveryId),
				deliveries,
			);
		}
		const completed = records("turn.settled");
		assert.equal(settled[1].outcome, "handled");
		assert.equal(completed[1].outcome, "completed");
		const originalReply = records("content.completed")
			.filter(
				(part) =>
					part.kind === "text" &&
					part.phase === "reply" &&
					completed[1].reply?.includes(part.partId),
			)
			.map((part) => part.value)
			.join("");
		assert.match(originalReply, /"replayed":false/);
		assert.ok(originalReply.includes(admit.data.receipt));
		const turns = consumed.map((row) => row.turnId);
		assert.equal(new Set(turns).size, 3);
		assert.deepEqual(
			settled.map((row) => row.turnId),
			turns,
		);
		assert.deepEqual(
			completed.map((row) => row.turnId),
			turns,
		);

		assert.deepEqual((await command("state")).data, firstLedger);
		const pending = await session.send("cancel:hold:before-rollback");
		let interrupted = false;
		for await (const event of pending.stream()) {
			if (event.type === "content.delta") {
				interrupted = true;
				break;
			}
		}
		assert.ok(interrupted);
		await crash();
		const rollback = await command("rollback");
		assert.equal(rollback.status, 200);
		const expected = { ...firstLedger, total: 2, spent: 2, resumes: 1 };
		assert.deepEqual(rollback.data, expected);
		const late = await operation(owner);
		assert.equal(late.status, 409);
		assert.equal(late.data.code, "fenced");
		console.log("Synthetic rollback ledger", JSON.stringify(rollback.data));
		assert.equal((await command("rollback")).status, 409);
		assert.equal((await command("admit", admission)).status, 409);
		assert.deepEqual((await command("state")).data, expected);
	});
	test("control rejects tampering, replay and the tool credential on admin routes", async () => {
		assert.throws(
			() => assertLoopbackUrl("https://127.0.0.1"),
			/Expected loopback http URL/,
		);
		assert.throws(
			() => assertLoopbackUrl("http://example.test"),
			/Refusing non-loopback control URL host/,
		);
		const path = "/control/v1/state";
		const request = (secret, body = "{}") =>
			signControlRequest({
				secret,
				path,
				body,
				method: "POST",
				caller: "compat-harness",
			});
		const post = (headers) =>
			fetch(bunControl.url + path, { headers, method: "POST", body: "{}" });
		for (const body of ["null", "false", "1", '"text"', "[]", "{"]) {
			const invalid = await fetch(bunControl.url + path, {
				headers: request(admin, body),
				method: "POST",
				body,
				redirect: "error",
			});
			assert.equal(invalid.status, 400);
			assert.deepEqual(await invalid.json(), { code: "invalid_body" });
		}
		const signed = request(admin);
		assert.equal((await post({})).status, 400);
		const unsigned = request(admin);
		delete unsigned["x-mirla-signature"];
		assert.equal((await post(unsigned)).status, 401);
		assert.equal((await post(request(controlSecret))).status, 401);
		assert.equal((await post(request(admin, "[]"))).status, 401);
		assert.equal((await post(signed)).status, 200);
		assert.equal((await post(signed)).status, 401);
	});
	test("nonce remains consumed through the last accepted millisecond", () => {
		const timestamp = 100000;
		const input = {
			secret: admin,
			caller: "compat-harness",
			method: "POST",
			path: "/control/v1/state",
			body: "{}",
			timestamp,
		};
		const headers = new Headers(signControlRequest(input));
		const replayGuard = createReplayGuard();
		const verify = (now) =>
			verifyControlRequest({
				...input,
				headers,
				allowedCallers: new Set([input.caller]),
				replayGuard,
				now,
			});
		const key = "x-mirla-timestamp";
		headers.delete(key);
		assert.equal(verify(0).code, "invalid_timestamp");
		for (const malformed of ["", "0.0", "1e5", "0100000"]) {
			headers.set(key, malformed);
			assert.equal(verify(0).code, "invalid_timestamp");
		}
		headers.set(key, String(timestamp));
		assert.ok(verify(timestamp - MAX_CLOCK_SKEW_MS).ok);
		assert.equal(verify(timestamp + MAX_CLOCK_SKEW_MS).code, "replayed_nonce");
	});
	test("in-flight restart after a settled citation checks the original delivery and ledger", async (t) => {
		const { baseUrl, command, restart } = await isolatedHost(t, true);
		const { session, delivery } = await makeClient(
			baseUrl,
			tokenA,
		).sessions.create({ message: "no-effect: setup" });
		assert.equal((await delivery.result()).status, "completed");
		// The same principal on the other host must not see this store.
		await expectMissingSession(
			makeClient(eveServer.baseUrl, tokenA).sessions.attach(session.id),
		);
		const admission = await command("admit", {
			session: session.id,
			attempts: 1,
			wake: "commitments",
		});
		assert.equal(admission.status, 200);
		const active = await session.send(admission.data.input);
		assert.match(active.deliveryId, /\S/);
		let barrier = false;
		for await (const e of active.stream({
			signal: AbortSignal.timeout(5000),
		})) {
			if (e.type === "content.delta" && e.data.delta === "receipt-barrier") {
				barrier = true;
				break;
			}
		}
		assert.ok(barrier);
		const before = (await command("state")).data;
		assert.deepEqual(before, {
			total: 1,
			settled: 1,
			pending: 0,
			spent: 1,
			held: 0,
			executions: 1,
			resumes: 0,
		});
		await restart();
		const resumed = makeClient(baseUrl, tokenA).sessions.attach(session.id);
		const result = await active.result({ signal: AbortSignal.timeout(15000) });
		assert.equal(result.deliveryId, active.deliveryId);
		assert.equal(result.sessionId, session.id);
		assert.equal(result.status, "completed");
		assert.ok(result.reply?.includes("worker-result:"));
		assert.ok(result.reply.includes(admission.data.receipt));
		const snapshot = await resumed.snapshot({
			signal: AbortSignal.timeout(5000),
		});
		const count = (type) =>
			snapshot.events.filter((e) => e.type === type).length;
		assert.equal(count("delivery.admitted"), 2);
		assert.equal(count("delivery.settled"), 2);
		assert.equal(count("call.settled"), 1);
		// Retire the recovered session before shutting down its workflow host.
		const signal = AbortSignal.timeout(5000);
		const end = await resumed.end({ signal });
		assert.ok((await end.result({ signal })).sessionEnded);
		const after = (await command("state")).data;
		assert.deepEqual(after, before);
		console.log(
			"Original delivery completed after restart",
			JSON.stringify({
				before: before.executions,
				after: after.executions,
				spent: after.spent,
				held: after.held,
			}),
		);
	});
});
