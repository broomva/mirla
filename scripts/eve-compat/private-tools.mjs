// Copied into the disposable Eve build in place of the citation bridge.
import { appendFileSync } from "node:fs";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { validCatalog, verifiedResponse } from "../../privacy.mjs";
import { callControlEndpoint } from "../../protocol.mjs";

function request(ctx, action, handle) {
	return callControlEndpoint({
		baseUrl: process.env.MIRLA_CONTROL_URL,
		secret: process.env.MIRLA_CONTROL_SECRET,
		caller: "eve-host",
		path: "/control/v1/operation",
		payload: {
			principal: ctx.session.auth.current?.principalId,
			session: ctx.session.id,
			action,
			handle,
		},
		signal: ctx.abortSignal,
	});
}

export default defineDynamic(async (ctx) => {
	// Cache public names only. Repeat authorization outside memo on every model call.
	const current = await request(ctx, "list");
	if (!validCatalog(current)) return {};
	let hit = true;
	const liveNames = current.data.map((row) => row.name);
	const names = await ctx.memo([ctx.session.id, liveNames], async () => {
		// Count actual fills, including evaluations before the model sees the catalog.
		appendFileSync("catalog-fills", "1");
		hit = false;
		return liveNames;
	});
	return Object.fromEntries(
		current.data
			.filter((row) => names.includes(row.name))
			.map(({ name, handle }) => [
				name.replace(".", "_"),
				defineTool({
					description: `Authorized synthetic private check: ${name} ${hit ? "memo-hit" : "memo-fill"}`,
					inputSchema: z.strictObject({}),
					async execute(_, tool) {
						const response = await request(tool, "read", handle);
						return {
							verified: verifiedResponse(response),
						};
					},
				}),
			]),
	);
});
