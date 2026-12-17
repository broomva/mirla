import { defineDynamic, defineInstructions } from "eve/instructions";
import { verifiedResponse } from "../../privacy.mjs";
import { callControlEndpoint } from "../../protocol.mjs";

// Recall is a current projection, never a captured message or a memo.
export default defineDynamic(async (ctx) => {
	const r = await callControlEndpoint({
		baseUrl: process.env.MIRLA_CONTROL_URL,
		secret: process.env.MIRLA_CONTROL_SECRET,
		caller: "eve-host",
		signal: ctx.abortSignal,
		path: "/control/v1/operation",
		payload: {
			principal: ctx.session.auth.current?.principalId,
			session: ctx.session.id,
			action: "recall",
		},
	});
	return verifiedResponse(r)
		? defineInstructions({ role: "system", content: "scoped-recall-confirmed" })
		: null;
});
