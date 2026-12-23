import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	assertNoThirdPartyPixels,
	checkNoThirdPartyPixels,
	compileRouteTemplates,
	createWebTelemetryProjector,
	projectRouteTemplate,
	projectWebTelemetryEvent,
	reduceReferrerToOrigin,
	serializeWebTelemetryEvent,
	WEB_TELEMETRY_SCHEMA,
	type WebTelemetryPolicy,
} from "./web-telemetry";

const BACKSLASH = String.fromCharCode(92);

const SAMPLE_ROUTES = [
	"/",
	"/settings",
	"/u/:handle",
	"/u/directory",
	"/@:handle",
	"/invite/:token",
	"/forward/:token",
	"/workspaces/:workspaceId/goals/:goalId",
] as const;

const SAMPLE_POLICY: WebTelemetryPolicy = {
	routes: SAMPLE_ROUTES,
	firstPartyOrigin: "https://app.example.invalid",
	endpoint: "/api/telemetry",
	targets: [
		{
			kind: "first_party_event",
			url: "https://app.example.invalid/api/telemetry",
		},
	],
};

function withBlockedNetwork<T>(run: () => T): { result: T; calls: number } {
	let calls = 0;
	const trip = (name: string) => {
		calls++;
		throw new Error(`Unexpected network call via ${name}`);
	};

	const originalFetch = globalThis.fetch;
	const originalWebSocket = globalThis.WebSocket;
	const originalXhr = (globalThis as Record<string, unknown>).XMLHttpRequest;
	const originalImage = (globalThis as Record<string, unknown>).Image;
	const nav = globalThis.navigator as
		| (Navigator & { sendBeacon?: unknown })
		| undefined;
	const hasSendBeacon = nav ? Object.hasOwn(nav, "sendBeacon") : false;
	const originalSendBeacon = nav?.sendBeacon;

	globalThis.fetch = (() => trip("fetch")) as unknown as typeof fetch;
	globalThis.WebSocket = class BlockedWebSocket {
		constructor() {
			trip("WebSocket");
		}
	} as unknown as typeof WebSocket;
	(globalThis as Record<string, unknown>).XMLHttpRequest = class BlockedXhr {
		constructor() {
			trip("XMLHttpRequest");
		}
	};
	(globalThis as Record<string, unknown>).Image = class BlockedImage {
		constructor() {
			trip("Image");
		}
	};
	if (nav) {
		Object.defineProperty(nav, "sendBeacon", {
			configurable: true,
			writable: true,
			value: () => trip("navigator.sendBeacon"),
		});
	}

	try {
		const result = run();
		return { result, calls };
	} finally {
		globalThis.fetch = originalFetch;
		globalThis.WebSocket = originalWebSocket;
		if (originalXhr === undefined) {
			delete (globalThis as Record<string, unknown>).XMLHttpRequest;
		} else {
			(globalThis as Record<string, unknown>).XMLHttpRequest = originalXhr;
		}
		if (originalImage === undefined) {
			delete (globalThis as Record<string, unknown>).Image;
		} else {
			(globalThis as Record<string, unknown>).Image = originalImage;
		}
		if (nav) {
			if (hasSendBeacon) {
				Object.defineProperty(nav, "sendBeacon", {
					configurable: true,
					writable: true,
					value: originalSendBeacon,
				});
			} else {
				Reflect.deleteProperty(nav, "sendBeacon");
			}
		}
	}
}

describe("PA-12 offline web telemetry route projection", () => {
	test("projects allowlisted route templates for handles, invite tokens and forwarding tokens", () => {
		const projector = createWebTelemetryProjector(SAMPLE_POLICY);

		expect(projector.projectRoute("/")).toBe("/");
		expect(projector.projectRoute("https://app.example.invalid")).toBe("/");
		expect(projector.projectRoute("https://app.example.invalid/")).toBe("/");
		expect(projector.projectRoute("/settings/")).toBe("/settings");
		expect(projector.projectRoute("/u/directory")).toBe("/u/directory");
		expect(projector.projectRoute("/u/ada-synthetic")).toBe("/u/:handle");
		expect(
			projector.projectRoute(
				"https://app.example.invalid/u/ada@example.invalid",
			),
		).toBe("/u/:handle");
		expect(projector.projectRoute("/@ada-synthetic")).toBe("/@:handle");
		expect(
			projector.projectRoute("https://app.example.invalid/@ada.synthetic/"),
		).toBe("/@:handle");
		expect(projector.projectRoute("/invite/invite_demo")).toBe(
			"/invite/:token",
		);
		expect(
			projector.projectRoute(
				"https://app.example.invalid/invite/sk-synthetic-invite-token",
			),
		).toBe("/invite/:token");
		expect(projector.projectRoute("/forward/forward_demo")).toBe(
			"/forward/:token",
		);
		expect(
			projector.projectRoute(
				"https://app.example.invalid/workspaces/ws_synthetic_1/goals/goal_synthetic_2",
			),
		).toBe("/workspaces/:workspaceId/goals/:goalId");
	});

	test("strips query strings and fragments before route projection", () => {
		const projector = createWebTelemetryProjector(SAMPLE_POLICY);

		expect(
			projector.projectRoute(
				"https://app.example.invalid/invite/inv_synthetic_q?email=ada@example.invalid&token=q_secret_token&next=/private",
			),
		).toBe("/invite/:token");
		expect(
			projector.projectRoute(
				"https://app.example.invalid/forward/fwd_synthetic_f#access_token=eyJsynthetic_jwt&handle=frag_handle_secret",
			),
		).toBe("/forward/:token");
		expect(
			projector.projectRoute(
				"/settings?api_key=ghp_synthetic_query#frag_secret_123",
			),
		).toBe("/settings");
	});

	test("projects valid percent-encoded paths and omits traversal or malformed encodings", () => {
		const projector = createWebTelemetryProjector(SAMPLE_POLICY);

		expect(
			projector.projectRoute("/%69%6e%76%69%74%65/inv%5Fsynthetic%2D42"),
		).toBe("/invite/:token");
		expect(
			projector.projectRoute("/%66%6f%72%77%61%72%64/fwd%2Dsynthetic%2B1%3D"),
		).toBe("/forward/:token");
		expect(
			projector.projectRoute("/%40%61%64%61%2d%73%79%6e%74%68%65%74%69%63"),
		).toBe("/@:handle");
		expect(projector.projectRoute("/u/ada%2Esynthetic")).toBe("/u/:handle");
		expect(projector.projectRoute("/u/mar%C3%ADa-synthetic")).toBe(
			"/u/:handle",
		);
		expect(projector.projectRoute("/invite/tok%3Fsecret%23frag")).toBe(
			"/invite/:token",
		);

		const rejected = [
			"/invite/tok%2Fadmin",
			"/invite/tok%2fadmin",
			"/invite/tok%5Cadmin",
			"/invite/tok%5cadmin",
			"/invite/%2e%2e/settings",
			"/invite/%2E%2E/settings",
			"/%2e/settings",
			"/invite/.%2e/settings",
			"/invite/%252e%252e/settings",
			"/invite/.%252e/settings",
			"/invite/tok%252Fsecret",
			"/invite/tok%255Csecret",
			"/%2569nvite/inv_synthetic",
			"/invite/%ZZ",
			"/invite/%2",
			"/invite/%E0%A4%A",
			"/invite/tok%00secret",
			"/invite/tok%0Asecret",
			"/invite/tok%0Dsecret",
			"/invite/tok%7Fsecret",
			"/public/../settings",
			"https://app.example.invalid/public/../settings",
			"/./settings",
			"/invite//inv_synthetic",
			"//app.example.invalid/settings",
			`/invite${BACKSLASH}inv_synthetic`,
			`https://app.example.invalid${BACKSLASH}settings`,
		];
		for (const candidate of rejected) {
			expect(projector.projectRoute(candidate), candidate).toBeNull();
		}
	});

	test("omits credential-bearing URLs, unknown routes and foreign origins", () => {
		const projector = createWebTelemetryProjector(SAMPLE_POLICY);

		const omitted = [
			"https://cred-user-99:cred-pass-secret@app.example.invalid/u/ada-synthetic",
			"https://sk-authority-secret@app.example.invalid/invite/inv_synthetic_1",
			"https://:cred-pass-secret@app.example.invalid/settings",
			"https://@app.example.invalid/settings",
			"/admin/secret-panel",
			"/u/ada-synthetic/extra-secret-segment",
			"/invite",
			"/invite/",
			"/@",
			"settings",
			" /settings ",
			"",
			"javascript:alert(1)",
			"data:text/plain,secret",
			"file:///tmp/secret",
			"https://other.example.invalid/settings",
			"http://app.example.invalid/settings",
			null,
			undefined,
			123,
			{},
		];
		for (const candidate of omitted) {
			expect(projector.projectRoute(candidate), String(candidate)).toBeNull();
		}
	});

	test("rejects malformed allowlisted route templates at compile time", () => {
		const invalidTemplates = [
			"",
			"settings",
			"/settings/",
			"/u/*",
			"/u/:id/:id",
			"/a/../b",
			"/a/./b",
			"/a//b",
			"/a?q=1",
			"/a#frag",
			"/a%20b",
			`/a${BACKSLASH}b`,
			"/a b",
		];
		for (const template of invalidTemplates) {
			expect(() => compileRouteTemplates([template]), template).toThrow(
				"Invalid route template",
			);
		}
	});

	test("prefers the longest literal prefix and rejects inherited policy", () => {
		const routes = ["/@:handle", "/@team-:slug"];
		expect(projectRouteTemplate("/@team-example", routes)).toBe(routes[1]);
		const inherited = Object.assign(
			Object.create({ firstPartyOrigin: "invalid" }),
			{ routes },
		);
		expect(() => createWebTelemetryProjector(inherited)).toThrow();
		for (const options of [inherited, "invalid"]) {
			expect(() => projectRouteTemplate("/@test", routes, options)).toThrow();
		}
	});

	test("static routes win even across unrelated shorter templates", () => {
		for (const shorter of ["/", "/settings"]) {
			const routes = ["/u/:handle", shorter, "/u/directory"];
			expect(projectRouteTemplate("/u/directory", routes)).toBe("/u/directory");
			expect(projectRouteTemplate("/u/directory", routes.reverse())).toBe(
				"/u/directory",
			);
		}
	});

	test("supports standalone projectRouteTemplate without firstPartyOrigin restriction", () => {
		expect(
			projectRouteTemplate(
				"https://any.example.invalid/u/ada-synthetic?x=1#y",
				SAMPLE_ROUTES,
			),
		).toBe("/u/:handle");
		expect(() =>
			projectRouteTemplate("/settings", SAMPLE_ROUTES, {
				firstPartyOrigin: "https://user:pass@app.example.invalid",
			}),
		).toThrow("Invalid firstPartyOrigin");
	});
});

describe("PA-12 referrer origin reduction", () => {
	test("reduces valid http(s) referrers strictly to canonical origin", () => {
		expect(
			reduceReferrerToOrigin(
				"https://Partner.Example.Invalid/private-referrer-path/u/ada?ref_secret_query=1#ref_secret_frag",
			),
		).toBe("https://partner.example.invalid");
		expect(
			reduceReferrerToOrigin(
				"https://partner.example.invalid/@ada-synthetic/posts/99?secret=1",
			),
		).toBe("https://partner.example.invalid");
		expect(
			reduceReferrerToOrigin(
				"https://partner.example.invalid:443/invite/inv_ref_secret",
			),
		).toBe("https://partner.example.invalid");
		expect(
			reduceReferrerToOrigin(
				"http://partner.example.invalid:80/forward/fwd_ref_secret",
			),
		).toBe("http://partner.example.invalid");
		expect(
			reduceReferrerToOrigin("https://partner.example.invalid:8443/secret?k=v"),
		).toBe("https://partner.example.invalid:8443");
		expect(
			reduceReferrerToOrigin("https://[2001:db8::1]:8443/private?token=abc"),
		).toBe("https://[2001:db8::1]:8443");
	});

	test("omits credential-bearing and invalid referrers", () => {
		const invalidReferrers: unknown[] = [
			"https://ref-user:ref-pass@partner.example.invalid/path",
			"https://ref-token-secret@partner.example.invalid/path",
			"https://:ref-pass@partner.example.invalid/path",
			"https://@partner.example.invalid/path",
			"",
			"   ",
			null,
			undefined,
			42,
			{},
			"/relative/path",
			"../secret",
			"//partner.example.invalid/path",
			"https:///secret-path",
			"javascript:alert(1)",
			"data:text/html,secret",
			"file:///etc/hosts",
			"mailto:ada@example.invalid",
			"blob:https://partner.example.invalid/id",
			"about:blank",
			"ftp://files.example.invalid/a",
			"https://bad host/path",
			"https://partner.example.invalid:99999/",
			`https://partner.example.invalid${String.fromCharCode(13, 10)}X-Injected: 1`,
			`https://partner.example.invalid${String.fromCharCode(0)}/path`,
			`https://partner.example.invalid/${String.fromCharCode(0xd800)}`,
			`https://good.example.invalid${BACKSLASH}@evil.example.invalid/a`,
			" https://partner.example.invalid/a ",
		];
		for (const candidate of invalidReferrers) {
			expect(reduceReferrerToOrigin(candidate), String(candidate)).toBeNull();
		}
	});
});

describe("PA-12 third-party pixel prohibition", () => {
	test("rejects normalized-away segments and empty query or fragment delimiters", () => {
		const firstPartyOrigin = "https://app.example.invalid";
		for (const prefix of ["", firstPartyOrigin]) {
			for (const path of [
				"/api/pixel/../telemetry",
				"/api/%2570ixel",
				"/api/t%252egif",
				"/api/t.gif%3Fv=1",
				"/api/t.gif;v=1",
				"/api/t.gif%20",
				"/api/%C2%80",
				"/api/%C2%85",
				"/api/%C2%9F",
				"/api/t.gif/1",
				"/api/t%2EGIF/1",
				"/api/banner.svg/",
				"/api/pixel%20",
				"/api/%C2%A0pixel",
				"/api/tele metry",
				"/api/pixel%3Bv=1",
				"/api/pixel%23v",
				"/%2e%2e/api/telemetry",
				"/api/./telemetry",
				"/api/telemetry?",
				"/api/telemetry#",
			]) {
				const url = prefix + path;
				expect(
					checkNoThirdPartyPixels({ firstPartyOrigin, endpoint: url }).allowed,
				).toBe(false);
				expect(
					checkNoThirdPartyPixels({
						firstPartyOrigin,
						targets: [{ kind: "first_party_event", url }],
					}).allowed,
				).toBe(false);
			}
		}
	});

	test("rejects undeclared pixel fields even when disabled", () => {
		const policy = {
			routes: ["/u/:handle"],
			firstPartyOrigin: "https://app.example.invalid",
			endpoint: "/api/telemetry",
		};
		for (const extra of [
			{ pixelUrl: false },
			{ scripts: [] },
			{ tags: null },
			{ imageUrl: undefined },
			{ pixels: false },
			{ pixels: null },
			{ pixels: undefined },
		]) {
			const input = { ...policy, ...extra };
			expect(checkNoThirdPartyPixels(input).allowed).toBe(false);
			expect(() =>
				createWebTelemetryProjector(input as WebTelemetryPolicy),
			).toThrow();
		}
		expect(() =>
			createWebTelemetryProjector({ ...policy, pixels: [] }),
		).not.toThrow();
	});

	test("allows strictly first-party structured event endpoints", () => {
		expect(
			checkNoThirdPartyPixels({
				firstPartyOrigin: "https://app.example.invalid",
				endpoint: "/api/telemetry",
				targets: [
					{
						kind: "first_party_event",
						url: "https://app.example.invalid/api/telemetry",
					},
				],
				pixels: [],
			}),
		).toEqual({ allowed: true });
		expect(() =>
			assertNoThirdPartyPixels({
				firstPartyOrigin: "https://app.example.invalid",
				endpoint: "/api/telemetry",
			}),
		).not.toThrow();
	});

	test("rejects prohibited pixel fields, transports, third-party origins, credentials and pixel URLs", () => {
		const violations = [
			{
				label: "pixel field on individual event target",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					targets: [
						{
							kind: "first_party_event",
							url: "/api/telemetry",
							pixelUrl: "/t.gif",
						},
					],
				},
				reason: "prohibited_pixel_field",
			},
			{
				label: "pixels field",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					pixels: ["https://pixel.tracker.invalid/t.gif"],
				},
				reason: "prohibited_pixel_field",
			},
			{
				label: "thirdPartyPixels field",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					thirdPartyPixels: ["https://tracker.invalid/p.png"],
				},
				reason: "prohibited_pixel_field",
			},
			{
				label: "scripts field",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					scripts: ["https://cdn.tracker.invalid/tag.js"],
				},
				reason: "prohibited_pixel_field",
			},
			{
				label: "pixelUrl field",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					pixelUrl: "https://app.example.invalid/t.gif",
				},
				reason: "prohibited_pixel_field",
			},
			{
				label: "pixel transport kind",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					targets: [
						{ kind: "pixel", url: "https://app.example.invalid/api/telemetry" },
					],
				},
				reason: "prohibited_transport",
			},
			{
				label: "image transport kind",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					targets: [
						{ kind: "image", url: "https://app.example.invalid/api/telemetry" },
					],
				},
				reason: "prohibited_transport",
			},
			{
				label: "third-party origin endpoint",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					endpoint: "https://tracker.invalid/collect",
				},
				reason: "third_party_origin",
			},
			{
				label: "different port endpoint",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					endpoint: "https://app.example.invalid:8443/api/telemetry",
				},
				reason: "third_party_origin",
			},
			{
				label: "scheme downgrade endpoint",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					endpoint: "http://app.example.invalid/api/telemetry",
				},
				reason: "third_party_origin",
			},
			{
				label: "protocol-relative endpoint",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					endpoint: "//tracker.invalid/collect",
				},
				reason: "third_party_origin",
			},
			{
				label: "first-party gif pixel",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					endpoint: "/t.gif",
				},
				reason: "pixel_resource_url",
			},
			{
				label: "first-party encoded pixel path",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					endpoint: "/api/%70ixel",
				},
				reason: "pixel_resource_url",
			},
			{
				label: "first-party encoded gif extension",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					endpoint: "/t%2egif",
				},
				reason: "pixel_resource_url",
			},
			{
				label: "query-string beacon endpoint",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					endpoint: "/api/telemetry?ev=PageView",
				},
				reason: "pixel_resource_url",
			},
			{
				label: "credentials in target URL",
				input: {
					firstPartyOrigin: "https://app.example.invalid",
					endpoint: "https://user:pass@app.example.invalid/api/telemetry",
				},
				reason: "credentials_in_url",
			},
			{
				label: "missing firstPartyOrigin for endpoint",
				input: {
					endpoint: "https://tracker.invalid/collect",
				},
				reason: "invalid_first_party_origin",
			},
		] as const;

		for (const item of violations) {
			const res = checkNoThirdPartyPixels(item.input);
			expect(res.allowed, item.label).toBe(false);
			if (!res.allowed) {
				expect(res.reason, item.label).toBe(item.reason);
			}
			expect(() => assertNoThirdPartyPixels(item.input), item.label).toThrow(
				item.reason,
			);
		}

		expect(() =>
			createWebTelemetryProjector({
				routes: SAMPLE_ROUTES,
				firstPartyOrigin: "https://app.example.invalid",
				endpoint: "https://pixel.tracker.invalid/t.gif",
			}),
		).toThrow("third_party_origin");
	});
});

describe("PA-12 event projection, unknown omission and serialized leak audit", () => {
	test("omits unknown event kinds, unknown routes, invalid referrers, invalid timestamps and extra caller fields", () => {
		const projector = createWebTelemetryProjector(SAMPLE_POLICY);

		const clean = projector.project({
			kind: "pageview",
			url: "https://app.example.invalid/u/ada-synthetic?token=q_secret#frag_secret",
			referrer: "javascript:alert(1)",
			timestamp: "2026-02-30T00:00:00Z",
			userId: "person-secret-1",
			email: "ada@example.invalid",
			cookie: "session-cookie-xyz",
			authorization: "Bearer bearer-secret-99",
			userAgent: "ua-fingerprint-42",
		});

		expect(clean).toEqual({
			schema: WEB_TELEMETRY_SCHEMA,
			kind: "pageview",
			route: "/u/:handle",
		});
		expect(clean && Object.hasOwn(clean, "referrerOrigin")).toBe(false);
		expect(clean && Object.hasOwn(clean, "timestamp")).toBe(false);

		expect(
			projector.project({
				kind: "unknown_kind",
				url: "/settings",
			}),
		).toBeNull();
		expect(
			projector.project({
				kind: "pageview",
				url: "/admin/secret-panel",
			}),
		).toBeNull();
		expect(projector.project(null)).toBeNull();
		expect(projector.project(["pageview", "/settings"])).toBeNull();
	});

	test("performs zero network calls and emits zero identifying values after serialization", () => {
		const source = readFileSync(
			resolve(import.meta.dir, "web-telemetry.ts"),
			"utf8",
		);
		expect(source).not.toMatch(
			/\b(?:fetch|sendBeacon|XMLHttpRequest|WebSocket)\b/,
		);
		expect(source).not.toMatch(/^\s*import\s/m);

		const syntheticInputs: Array<{
			input: Record<string, unknown>;
			expectedRoute: string | null;
			expectedReferrerOrigin?: string;
		}> = [
			{
				input: {
					kind: "pageview",
					url: "https://app.example.invalid/u/ada-synthetic?q_secret_token=1&email=ada@example.invalid#frag_secret_123",
					referrer:
						"https://Partner.Example.Invalid/private-referrer-path/u/ada-synthetic?ref_secret_query=9#ref_secret_frag",
					timestamp: "2026-12-23T12:34:56.789Z",
					personId: "person-secret-1",
					handle: "handle-secret-77",
				},
				expectedRoute: "/u/:handle",
				expectedReferrerOrigin: "https://partner.example.invalid",
			},
			{
				input: {
					kind: "navigation",
					url: "/%40%61%64%61%2d%73%79%6e%74%68%65%74%69%63?utm_user=ada-synthetic#access_token=eyJsynthetic_jwt",
					referrer: "https://ref-user:ref-pass@partner.example.invalid/secret",
					timestamp: "2026-12-23T12:35:00Z",
					cookie: "session-cookie-xyz",
				},
				expectedRoute: "/@:handle",
			},
			{
				input: {
					kind: "pageview",
					url: "https://app.example.invalid/%69%6e%76%69%74%65/invite_demo?api_key=ghp_synthetic_query#bearer=sk-synthetic-frag",
					referrer: "https://search.example.invalid:8443/results?q=invite_demo",
					inviteToken: "invite_demo",
				},
				expectedRoute: "/invite/:token",
				expectedReferrerOrigin: "https://search.example.invalid:8443",
			},
			{
				input: {
					kind: "interaction",
					url: "/%66%6f%72%77%61%72%64/forward%2Ddemo?to=bob@example.invalid#fwd_secret_hash",
					referrer: "file:///private/local/page.html",
					forwardToken: "forward_demo",
				},
				expectedRoute: "/forward/:token",
			},
			{
				input: {
					kind: "pageview",
					url: "https://cred-user-99:cred-pass-secret@app.example.invalid/invite/invite-sample",
					referrer: "https://partner.example.invalid/private-referrer-path",
				},
				expectedRoute: null,
			},
			{
				input: {
					kind: "pageview",
					url: "/invite/tok%2Fescape-secret",
					referrer: "https://partner.example.invalid/private-referrer-path",
				},
				expectedRoute: null,
			},
			{
				input: {
					kind: "pageview",
					url: "/admin/admin-secret-panel/private-draft-88",
					referrer: "https://partner.example.invalid/private-referrer-path",
				},
				expectedRoute: null,
			},
		];

		const identifyingValues = [
			"ada-synthetic",
			"%61%64%61",
			"handle-secret-77",
			"ada@example.invalid",
			"bob@example.invalid",
			"invite_demo",
			"invite-sample",
			"forward_demo",
			"forward-demo",
			"forward%2d",
			"q_secret_token",
			"utm_user",
			"ghp_synthetic_query",
			"frag_secret_123",
			"eyjsynthetic_jwt",
			"sk-synthetic-frag",
			"fwd_secret_hash",
			"access_token",
			"cred-user-99",
			"cred-pass-secret",
			"ref-user",
			"ref-pass",
			"private-referrer-path",
			"ref_secret_query",
			"ref_secret_frag",
			"escape-secret",
			"admin-secret-panel",
			"private-draft-88",
			"person-secret-1",
			"session-cookie-xyz",
			"file://",
		];

		const allowlistedKeys = new Set([
			"schema",
			"kind",
			"route",
			"referrerOrigin",
			"timestamp",
		]);

		const { result: serializedOutputs, calls } = withBlockedNetwork(() => {
			const projector = createWebTelemetryProjector(SAMPLE_POLICY);
			const outputs: string[] = [];

			for (const entry of syntheticInputs) {
				const projected = projectWebTelemetryEvent(entry.input, SAMPLE_POLICY);
				const serialized = serializeWebTelemetryEvent(
					entry.input,
					SAMPLE_POLICY,
				);
				const projectorSerialized = projector.serialize(entry.input);
				expect(serialized).toBe(projectorSerialized);

				if (entry.expectedRoute === null) {
					expect(projected).toBeNull();
					expect(serialized).toBeNull();
					continue;
				}

				expect(projected).not.toBeNull();
				expect(serialized).not.toBeNull();
				const parsed = JSON.parse(serialized as string) as Record<
					string,
					unknown
				>;
				expect(parsed.schema).toBe(WEB_TELEMETRY_SCHEMA);
				expect(parsed.route).toBe(entry.expectedRoute);
				for (const key of Object.keys(parsed)) {
					expect(allowlistedKeys.has(key), key).toBe(true);
				}
				if (entry.expectedReferrerOrigin !== undefined) {
					expect(parsed.referrerOrigin).toBe(entry.expectedReferrerOrigin);
				} else {
					expect(Object.hasOwn(parsed, "referrerOrigin")).toBe(false);
				}
				outputs.push(serialized as string);
			}

			return outputs;
		});

		expect(calls).toBe(0);
		expect(serializedOutputs).toHaveLength(4);

		const combinedLower = serializedOutputs
			.join(String.fromCharCode(10))
			.toLowerCase();
		for (const sensitive of identifyingValues) {
			expect(combinedLower, sensitive).not.toContain(sensitive.toLowerCase());
		}
	});
});

test("only compiler output can supply route matchers", () => {
	const routes = compileRouteTemplates(["/u/:handle", "/u/directory"]);
	expect(projectRouteTemplate("/u/directory", routes)).toBe("/u/directory");
	expect(() =>
		projectRouteTemplate("/u/directory", [...routes].reverse()),
	).toThrow();
	expect(() =>
		projectRouteTemplate("/u/example", [
			{ ...routes[1], template: "/u/example?token=synthetic" },
		]),
	).toThrow();
});

test("target records accept only kind and url", () => {
	const target = {
		kind: "first_party_event",
		url: "/api/telemetry",
		fallbackUrl: "/other",
	};
	expect(
		checkNoThirdPartyPixels({
			firstPartyOrigin: "https://app.example.invalid",
			targets: [target],
		}).allowed,
	).toBe(false);
});

test("rejects unknown transport settings even on a wider policy", () => {
	for (const key of ["fallbackUrl", "iframeSrc", Symbol("other")]) {
		const policy = { ...SAMPLE_POLICY, [key]: "https://tracker.invalid/t.gif" };
		expect(checkNoThirdPartyPixels(policy).allowed).toBe(false);
		expect(() => createWebTelemetryProjector(policy)).toThrow();
	}
});

test("rejects misspelled origin options before matching routes", () => {
	const options = { origin: "https://app.example.invalid" } as {
		firstPartyOrigin?: string;
	};
	expect(() =>
		projectRouteTemplate(
			"https://other.invalid/settings",
			SAMPLE_ROUTES,
			options,
		),
	).toThrow();
});
