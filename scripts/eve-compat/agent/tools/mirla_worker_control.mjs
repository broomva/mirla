import { defineTool } from "eve/tools";
import { z } from "zod";
import { callControlEndpoint } from "../../protocol.mjs";

export default defineTool({
	description: "Check the single synthetic citation admitted for this session.",
	inputSchema: z.strictObject({}),
	async execute(_, ctx) {
		const response = await callControlEndpoint({
			baseUrl: process.env.MIRLA_CONTROL_URL,
			secret: process.env.MIRLA_CONTROL_SECRET,
			caller: "eve-host",
			path: "/control/v1/operation",
			payload: {
				principal: ctx.session.auth.current?.principalId,
				session: ctx.session.id,
			},
			signal: ctx.abortSignal,
		});
		return { status: response.status, ...response.data };
	},
});
