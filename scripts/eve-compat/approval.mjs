import { defineTool } from "eve/tools";
import { always } from "eve/tools/approval";
import { z } from "zod";
import { callControlEndpoint } from "../../protocol.mjs";

export default defineTool({
	approval: always(),
	description:
		"Delegate one bounded synthetic citation check to Scout. Do not contact anyone.",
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
		return {
			status: response.status,
			result: response.data.result,
			revision: response.data.revision,
		};
	},
});
