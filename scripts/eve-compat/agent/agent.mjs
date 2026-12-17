import { readFileSync } from "node:fs";
import { MockLanguageModelV4 } from "ai/test";
import { defineAgent } from "eve";
import {
	assertNoPrivateBody,
	checkCurrentResult,
	checkDescriptions,
	checkInstructions,
	checkProjection,
} from "../privacy.mjs";

const privateComparison = process.env.MIRLA_PRIVATE_COMPARISON === "1";
const RESPONSE_TIMESTAMP = new Date("2026-12-16T00:00:00.000Z");

function extractText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((part) => {
			if (part.type === "text" || part.type === "reasoning") return [part.text];
			if (part.type === "tool-result") {
				return [
					typeof part.output?.value === "string"
						? part.output.value
						: JSON.stringify(part.output?.value ?? part.output),
				];
			}
			return [];
		})
		.join("");
}

function getUserMessages(prompt) {
	return prompt
		.filter((msg) => msg.role === "user")
		.map((msg) => extractText(msg.content).trim())
		.filter((text) => text.length > 0);
}

function getToolResults(prompt) {
	return prompt.flatMap((msg) => {
		if (!Array.isArray(msg.content)) return [];
		return msg.content
			.filter((part) => part.type === "tool-result")
			.map((part) => ({
				id: part.toolCallId,
				name: part.toolName,
				value: part.output?.value ?? part.output,
			}));
	});
}

function delay(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason ?? new Error("Aborted"));
			return;
		}
		// The post-receipt barrier has no timer. Only abort or process exit releases it.
		let timer;
		if (ms !== undefined)
			timer = setTimeout(() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			}, ms);
		function onAbort() {
			clearTimeout(timer);
			reject(signal.reason ?? new Error("Aborted"));
		}
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function makeUsage(inputChars, outputChars) {
	const input = Math.max(1, Math.ceil(inputChars / 4));
	const output = Math.max(1, Math.ceil(outputChars / 4));
	return {
		inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: input, total: input },
		outputTokens: { reasoning: 0, text: output, total: output },
	};
}

function buildPlan(options) {
	const userMessages = getUserMessages(options.prompt);
	const lastUser = userMessages.at(-1) ?? "";
	const toolResults = getToolResults(options.prompt);
	const latestToolResult = toolResults.at(-1);

	if (
		privateComparison &&
		(lastUser === "no-effect: private setup" ||
			lastUser === "no-effect: fresh" ||
			lastUser === "catalog" ||
			lastUser === "compact catalog" ||
			lastUser.startsWith("read "))
	) {
		const reply = (value) => ({
			kind: "text",
			chunks: [JSON.stringify(value)],
			delayMs: 0,
		});
		if (
			process.env.MIRLA_TEST_IMAGE !== undefined ||
			process.env.MIRLA_DOCKER_SOCKET !== undefined
		)
			throw Error("Docker settings reached Eve");
		assertNoPrivateBody([options.prompt, options.tools]);
		// The harness supplies only fingerprints, kept outside model inputs.
		const setup = lastUser === "no-effect: private setup";
		const hashes = setup
			? []
			: JSON.parse(readFileSync("issued-handles.json", "utf8"));
		// Two complete issuances of five tools must be represented across restart.
		if (
			!Array.isArray(hashes) ||
			hashes.length !== (setup ? 0 : 10) ||
			new Set(hashes).size !== hashes.length ||
			!hashes.every(
				(hash) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash),
			)
		)
			throw Error("Incomplete handle fingerprints");
		const privateContext = checkInstructions(options.prompt, hashes);
		const memoHit = checkDescriptions(options.tools ?? [], {
			authorizedRead: lastUser.startsWith("read "),
		});
		for (const result of toolResults) checkProjection(result.value);
		const names = (options.tools ?? []).map((tool) => tool.name).sort();
		if (lastUser.startsWith("read ")) {
			if (!privateContext) throw Error("Missing scoped recall on read");
			const toolName = lastUser.slice(5);
			const toolCallId = readFileSync("expected-call-id", "utf8");
			if (options.prompt.at(-1)?.role === "tool") {
				checkCurrentResult(options.prompt, toolName, toolCallId);
				if (
					toolName === "computer_run" &&
					process.env.MIRLA_PAUSE_AFTER_RECEIPT === "1"
				)
					return { kind: "hold", initialChunk: "receipt-barrier" };
				return reply(
					toolName === "computer_run"
						? { verified: true, memoHit }
						: { verified: true },
				);
			}
			if (!names.includes(toolName)) return reply({ verified: false });
			return {
				kind: "tool-call",
				toolName,
				toolCallId,
				input: {},
			};
		}
		const prompt = JSON.stringify(options.prompt);
		return reply({
			names,
			warm: toolResults.length > 0,
			memoHit,
			compact: prompt.includes("safe-checkpoint"),
			privateContext,
		});
	}

	// Second step after a worker-control tool call in the current turn:
	const lastPromptRole = options.prompt.at(-1)?.role;
	if (lastPromptRole === "tool" && latestToolResult) {
		if (process.env.MIRLA_PAUSE_AFTER_RECEIPT === "1") {
			return { kind: "hold", initialChunk: "receipt-barrier" };
		}
		const rendered =
			typeof latestToolResult.value === "string"
				? latestToolResult.value
				: JSON.stringify(latestToolResult.value);
		return {
			kind: "text",
			chunks: [`worker-result:${rendered}`],
			delayMs: 0,
		};
	}

	if (lastUser.startsWith("no-effect:")) {
		const body = lastUser.slice("no-effect:".length).trim();
		return {
			kind: "text",
			chunks: [`no-effect-ack:${body}`],
			delayMs: 0,
		};
	}

	if (lastUser.startsWith("stream:slow:")) {
		const parts = lastUser
			.slice("stream:slow:".length)
			.split("|")
			.filter(Boolean);
		const chunks = parts.map((part, index) =>
			index === 0 ? part : ` ${part}`,
		);
		return {
			kind: "text",
			chunks,
			delayMs: 120,
		};
	}

	if (lastUser.startsWith("cancel:hold:")) {
		const label = lastUser.slice("cancel:hold:".length).trim();
		return {
			kind: "hold",
			initialChunk: `holding:${label}`,
			holdMs: 30_000,
		};
	}

	if (lastUser.startsWith("resume:turn1:")) {
		const token = lastUser.slice("resume:turn1:".length).trim();
		return {
			kind: "text",
			chunks: [`recorded-turn1:${token}`],
			delayMs: 0,
		};
	}

	if (lastUser.startsWith("resume:turn2:")) {
		const priorTurn1 =
			userMessages.find((msg) => msg.startsWith("resume:turn1:")) ?? "missing";
		return {
			kind: "text",
			chunks: [`resumed-turn2:saw=${priorTurn1}|count=${userMessages.length}`],
			delayMs: 0,
		};
	}

	const free = process.env.MIRLA_TERMINAL === "free";
	if (free || process.env.MIRLA_TERMINAL === "1") {
		const turn = free
			? Number(/^turn-([1-6])$/.exec(lastUser)?.[1])
			: ["brief", "correct", "quiet"].indexOf(lastUser) + 1;
		if (!turn) throw Error("Unknown synthetic command");
		return {
			kind: "tool-call",
			toolName: "mirla_worker_control",
			toolCallId: `terminal-${turn}`,
			input: { turn },
		};
	}
	if (lastUser === "Check the citation") {
		const input = {};
		return {
			kind: "tool-call",
			toolName: "mirla_worker_control",
			toolCallId: `compat-call-${userMessages.length}`,
			input,
		};
	}

	return {
		kind: "text",
		chunks: [`echo:${lastUser}`],
		delayMs: 0,
	};
}

function createCompatModelDouble() {
	return new MockLanguageModelV4({
		provider: "mirla-compat-double",
		modelId: "synthetic-double-v1",
		doGenerate: async (options) => {
			const plan = buildPlan(options);
			const promptChars = JSON.stringify(options.prompt).length;
			if (plan.kind === "tool-call") {
				const serializedInput = JSON.stringify(plan.input);
				return {
					content: [
						{
							type: "tool-call",
							toolCallId: plan.toolCallId,
							toolName: plan.toolName,
							input: serializedInput,
						},
					],
					finishReason: { raw: undefined, unified: "tool-calls" },
					response: {
						id: `compat-gen-${Date.now()}`,
						modelId: "synthetic-double-v1",
						timestamp: RESPONSE_TIMESTAMP,
					},
					usage: makeUsage(promptChars, serializedInput.length),
					warnings: [],
				};
			}
			const text =
				plan.kind === "hold" ? plan.initialChunk : plan.chunks.join("");
			return {
				content: [{ type: "text", text }],
				finishReason: { raw: undefined, unified: "stop" },
				response: {
					id: `compat-gen-${Date.now()}`,
					modelId: "synthetic-double-v1",
					timestamp: RESPONSE_TIMESTAMP,
				},
				usage: makeUsage(promptChars, text.length),
				warnings: [],
			};
		},
		doStream: async (options) => {
			const plan = buildPlan(options);
			const promptChars = JSON.stringify(options.prompt).length;
			const signal = options.abortSignal;

			const stream = new ReadableStream({
				async start(controller) {
					try {
						controller.enqueue({ type: "stream-start", warnings: [] });
						controller.enqueue({
							type: "response-metadata",
							id: `compat-stream-${Date.now()}`,
							modelId: "synthetic-double-v1",
							timestamp: RESPONSE_TIMESTAMP,
						});

						if (plan.kind === "tool-call") {
							const serializedInput = JSON.stringify(plan.input);
							controller.enqueue({
								type: "tool-call",
								toolCallId: plan.toolCallId,
								toolName: plan.toolName,
								input: serializedInput,
							});
							controller.enqueue({
								type: "finish",
								finishReason: { raw: undefined, unified: "tool-calls" },
								usage: makeUsage(promptChars, serializedInput.length),
							});
							controller.close();
							return;
						}

						const textId = "compat-text-0";
						controller.enqueue({ type: "text-start", id: textId });

						if (plan.kind === "hold") {
							controller.enqueue({
								type: "text-delta",
								id: textId,
								delta: plan.initialChunk,
							});
							await delay(plan.holdMs, signal);
							controller.enqueue({
								type: "text-delta",
								id: textId,
								delta: " completed-after-hold",
							});
							controller.enqueue({ type: "text-end", id: textId });
							controller.enqueue({
								type: "finish",
								finishReason: { raw: undefined, unified: "stop" },
								usage: makeUsage(promptChars, 64),
							});
							controller.close();
							return;
						}

						let totalChars = 0;
						for (const chunk of plan.chunks) {
							if (signal?.aborted) {
								throw signal.reason ?? new Error("Aborted");
							}
							controller.enqueue({
								type: "text-delta",
								id: textId,
								delta: chunk,
							});
							totalChars += chunk.length;
							if (plan.delayMs > 0) {
								await delay(plan.delayMs, signal);
							}
						}

						controller.enqueue({ type: "text-end", id: textId });
						controller.enqueue({
							type: "finish",
							finishReason: { raw: undefined, unified: "stop" },
							usage: makeUsage(promptChars, totalChars),
						});
						controller.close();
					} catch (error) {
						controller.error(error);
					}
				},
			});

			return { stream };
		},
	});
}

export default defineAgent({
	description:
		"Isolated Mirla Eve compatibility proof agent (default tools off, synthetic model double).",
	defaultTools: false,
	model: createCompatModelDouble(),
	modelContextWindowTokens: 128_000,
	limits: {
		sessionTimeoutMs: 300_000,
	},
	experimental: {
		async compaction({ history }) {
			if (!privateComparison) return;
			const latest = history.findLastIndex(
				(m) => m.role === "user" && m.kind === "user",
			);
			if (
				latest < 2 ||
				extractText(history[latest].content) !== "compact catalog" ||
				JSON.stringify(history).includes("safe-checkpoint")
			)
				return;
			return [
				{
					role: "user",
					kind: "context.compaction",
					content: "safe-checkpoint",
				},
				...history.slice(latest),
			];
		},
		workflow: {
			// Tightest replay unit: 1 model call per Workflow step; retain local World data for crash-resume proof.
			modelCallsPerStep: 1,
			retention: "default",
		},
	},
});
