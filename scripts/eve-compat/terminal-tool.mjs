import { defineTool } from "eve/tools";
import { z } from "zod";
import { callControlEndpoint } from "../../protocol.mjs";

export default defineTool({
	description: "Submit one local synthetic dialogue turn.",
	inputSchema: z.strictObject({
		turn: z
			.number()
			.int()
			.min(1)
			.max(process.env.MIRLA_TERMINAL === "free" ? 6 : 3),
	}),
	async execute({ turn }, ctx) {
		const response = await callControlEndpoint({
			baseUrl: process.env.MIRLA_CONTROL_URL,
			secret: process.env.MIRLA_CONTROL_SECRET,
			caller: "eve-host",
			path: "/control/v1/operation",
			payload: {
				session: ctx.session.id,
				principal: ctx.session.auth.current?.principalId,
				callId: ctx.callId,
				turn,
			},
			signal: ctx.abortSignal,
		});
		if (response.status !== 200 || response.data.callId !== ctx.callId)
			throw Error("Turn rejected");
		return { callId: ctx.callId };
	},
});
