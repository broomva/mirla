import assert from "node:assert/strict";
import {
	createReplayGuard,
	MAX_BODY_BYTES,
	verifyControlRequest,
} from "./protocol.mjs";

const answer = (status, data) => Response.json(data, { status });
export function listen(route, onFailure, allowProjections, access, admin) {
	assert(access && admin && access !== admin);
	const replayGuard = createReplayGuard();
	let busy = false;
	let readers = 0;
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		maxRequestBodySize: MAX_BODY_BYTES,
		async fetch(request) {
			const path = new URL(request.url).pathname;
			if (request.method !== "POST") return answer(405, {});
			const tool = path === "/control/v1/operation";
			const raw = await request.text();
			const auth = verifyControlRequest({
				secret: tool ? access : admin,
				allowedCallers: new Set([tool ? "eve-host" : "compat-harness"]),
				replayGuard,
				method: "POST",
				path,
				headers: request.headers,
				body: raw,
			});
			if (!auth.ok) return answer(auth.status, { code: auth.code });
			let body;
			try {
				body = JSON.parse(raw);
			} catch {
				return answer(400, { code: "invalid_body" });
			}
			if (body === null || typeof body !== "object" || Array.isArray(body))
				return answer(400, { code: "invalid_body" });
			// Eve may resolve instructions and the catalog concurrently.
			const projection =
				tool &&
				(body.action === "list" || body.action === "recall") &&
				allowProjections;
			if (busy || (!projection && readers)) return answer(409, {});
			if (projection) readers++;
			else busy = true;
			try {
				return await route(path, body, request.signal);
			} catch (error) {
				// Keep request bodies, assertion values and stack traces out of diagnostics.
				const kind =
					error instanceof assert.AssertionError
						? "assertion"
						: error instanceof SyntaxError
							? "parse"
							: "runtime";
				console.error("fixture_failed", kind);
				process.exitCode = 1;
				onFailure();
				return answer(500, { code: "fixture_failed" });
			} finally {
				if (projection) readers--;
				else busy = false;
			}
		},
	});
}

export async function serve(route, onFailure, allowProjections = false) {
	const server = listen(
		route,
		onFailure,
		allowProjections,
		process.env.MIRLA_CONTROL_SECRET,
		process.env.MIRLA_HARNESS_SECRET,
	);
	console.log(JSON.stringify({ url: server.url.origin }));
	await new Promise((resolve) => process.once("SIGTERM", resolve));
	await server.stop(true);
}
