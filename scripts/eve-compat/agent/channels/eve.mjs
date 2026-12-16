import { extractBearerToken, verifyJwtHmac } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";

async function syntheticPrincipalAuth(request) {
	const secret = process.env.MIRLA_COMPAT_AUTH_SECRET;
	if (!secret || secret.length < 16) {
		throw new Error("MIRLA_COMPAT_AUTH_SECRET is not configured");
	}
	const token = extractBearerToken(request.headers.get("authorization"));
	if (!token) {
		return null;
	}
	const result = await verifyJwtHmac(token, {
		algorithm: "HS256",
		issuer: "mirla-compat",
		audiences: ["mirla-eve-compat"],
		secret,
	});
	if (!result.ok) {
		return null;
	}
	const principalId = result.sessionAuth.principalId;
	const isService = principalId === "mirla-compat:service:mirla-compat-probe";
	return {
		...result.sessionAuth,
		principalType: isService ? "service" : "user",
		allowAgentInfo: isService,
		allowToolStubs: false,
	};
}

export default eveChannel({
	auth: [syntheticPrincipalAuth],
	// Explicit default-deny cross-principal access: Eve restricts every /eve/v1/session/:id route
	// strictly to the session's recorded member principal(s).
});
