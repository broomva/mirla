import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { Pool } from "pg";
import { type ChannelVerifier, createAuth, createIdentity } from "./index";

type Verification = NonNullable<BetterAuthOptions["emailVerification"]>;

// Configure only the test instance. Nothing listens on the base URL.
function localAuth(
	db: Pool,
	baseURL: string,
	secret: string,
	emailVerification: Verification,
) {
	return betterAuth({
		...createAuth(db, baseURL, secret).options,
		emailVerification,
	});
}

const host = process.env.MIRLA_TEST_SOCKET;
if (host && !host.startsWith("/"))
	throw Error("A local PostgreSQL socket directory is required");

const baseURL = "http://localhost:3000";
const options = { host, user: "synthetic", database: "postgres" };
const scope = { workspaceId: "one", goalId: "report" };
const otherScope = { workspaceId: "two", goalId: "report" };
const channel = { channel: "chat", subject: "subject" };
const chat = { envelope: Symbol("chat") };
const proof = Symbol("proof");
const yes = { work: true, notify: true, initiative: true };

interface SinkMessage {
	to: string;
	userId: string;
	url: string;
	token: string;
}

function createMailSink() {
	const messages: SinkMessage[] = [];
	const sendVerificationEmail: Verification["sendVerificationEmail"] = async (
		data,
	) => {
		messages.push({
			to: data.user.email,
			userId: data.user.id,
			url: data.url,
			token: data.token,
		});
	};
	return { messages, sendVerificationEmail };
}

function extractCookieHeader(headers: Headers) {
	const cookies = headers.getSetCookie();
	if (cookies.length > 0) {
		return cookies.map((entry) => entry.split(";")[0]).join("; ");
	}
	const fallback = headers.get("set-cookie");
	return fallback ? fallback.split(";")[0] : null;
}

async function signup(auth: ReturnType<typeof localAuth>, name: string) {
	const password = crypto.randomUUID();
	const result = await auth.api.signUpEmail({
		body: { name, password, email: `${name}@example.test` },
		returnHeaders: true,
	});
	const cookie = extractCookieHeader(result.headers);
	if (!cookie) throw Error("Missing signup session");
	return {
		id: result.response.user.id,
		headers: new Headers({ cookie }),
		password,
	};
}

describe.skipIf(!host)("PA-01 / PA-02 verification lifecycle", () => {
	let db: Pool;
	let schema: string;
	let secret: string;

	function makePool(max = 4) {
		return new Pool({
			...options,
			max,
			options: `-c search_path=${schema}`,
		});
	}

	function makeVerifier(expectedPersonId?: () => string): ChannelVerifier {
		return {
			async message(envelope) {
				return envelope === chat.envelope ? channel : null;
			},
			async link(input, id) {
				return input === proof &&
					(!expectedPersonId || id === expectedPersonId())
					? { ...channel, proofId: `proof-${id}` }
					: null;
			},
		};
	}

	async function provisionEnrollment(
		personId: string,
		workspaceId: string,
		role: "owner" | "editor" | "viewer",
	) {
		await db.query(
			`insert into identity_person(person_id,work,notify,initiative) values ($1,true,true,true)`,
			[personId],
		);
		await db.query(
			`insert into identity_workspace(workspace_id,work,notify,initiative) values ($1,true,true,true)
			 on conflict (workspace_id) do nothing`,
			[workspaceId],
		);
		await db.query(
			`insert into identity_member(person_id,workspace_id,role) values ($1,$2,$3)`,
			[personId, workspaceId, role],
		);
		await db.query(
			`insert into identity_goal(person_id,workspace_id,goal_id,work,notify,initiative,expires_at)
			 values ($1,$2,'report',true,true,true,now()+interval '1 day'),
			        ($1,$2,'other',true,true,true,now()+interval '1 day')`,
			[personId, workspaceId],
		);
		await db.query(
			`insert into identity_source(person_id,workspace_id,goal_id,source_id)
			 values ($1,$2,'report','a'),($1,$2,'report','b')`,
			[personId, workspaceId],
		);
	}

	async function readEmailVerified(userId: string) {
		const {
			rows: [row],
		} = await db.query<{ emailVerified: boolean }>(
			`select "emailVerified" from "user" where id=$1`,
			[userId],
		);
		return row?.emailVerified ?? null;
	}

	async function readPersonRevision(personId: string) {
		const {
			rows: [row],
		} = await db.query<{ revision: string }>(
			`select revision::text as revision from identity_person where person_id=$1`,
			[personId],
		);
		return row?.revision ?? null;
	}

	async function countSessions(userId: string) {
		const {
			rows: [row],
		} = await db.query<{ count: number }>(
			`select count(*)::int as count from "session" where "userId"=$1`,
			[userId],
		);
		return row.count;
	}

	beforeEach(async () => {
		schema = `verify_${crypto.randomUUID().replaceAll("-", "")}`;
		secret = crypto.randomUUID() + crypto.randomUUID();
		db = makePool();
		await db.query(`create schema ${schema}`);
		await db.query(
			await Bun.file(`${import.meta.dir}/migrations/001_identity.sql`).text(),
		);
	});

	afterEach(async () => {
		try {
			await db.query(`drop schema if exists ${schema} cascade`);
		} finally {
			await db.end();
		}
	});

	test("production defaults keep account linking disabled and supply no mail sender", async () => {
		const defaultAuth = createAuth(db, baseURL, secret);
		expect(defaultAuth.options.account?.accountLinking?.enabled).toBe(false);
		expect(defaultAuth.options.telemetry?.enabled).toBe(false);
		expect(defaultAuth.options.emailAndPassword?.enabled).toBe(true);
		expect("emailVerification" in defaultAuth.options).toBe(false);

		const password = crypto.randomUUID();
		const signedUp = await defaultAuth.api.signUpEmail({
			body: {
				email: "default@example.test",
				password,
				name: "default",
			},
			returnHeaders: true,
		});
		const cookie = extractCookieHeader(signedUp.headers);
		if (!cookie) throw Error("Missing session cookie");
		const headers = new Headers({ cookie });

		await expect(
			defaultAuth.api.sendVerificationEmail({
				body: { email: "default@example.test" },
				headers,
			}),
		).rejects.toMatchObject({
			statusCode: 400,
			body: { code: "VERIFICATION_EMAIL_NOT_ENABLED" },
		});
		expect(await readEmailVerified(signedUp.response.user.id)).toBe(false);

		const sink = createMailSink();
		const configuredAuth = localAuth(db, baseURL, secret, {
			sendVerificationEmail: sink.sendVerificationEmail,
			sendOnSignUp: true,
		});
		expect(configuredAuth.options.account?.accountLinking?.enabled).toBe(false);
		expect(configuredAuth.options.telemetry?.enabled).toBe(false);
	});

	test("A1: synthetic signup denies access before verification and admits only scoped grants after real mail-sink verification", async () => {
		const sink = createMailSink();
		const afterVerified: string[] = [];
		const auth = localAuth(db, baseURL, secret, {
			sendVerificationEmail: sink.sendVerificationEmail,
			sendOnSignUp: true,
			afterEmailVerification: async (user) => {
				afterVerified.push(user.id);
			},
		});

		const alice = await signup(auth, "alice");
		const service = createIdentity(
			db,
			createAuth(db, baseURL, secret),
			makeVerifier(() => alice.id),
		);

		expect(await readEmailVerified(alice.id)).toBe(false);
		expect(sink.messages.length).toBe(1);
		const [aliceMail] = sink.messages;
		expect(aliceMail.userId).toBe(alice.id);
		expect(aliceMail.to).toBe("alice@example.test");
		const parsedUrl = new URL(aliceMail.url);
		expect(parsedUrl.origin).toBe(baseURL);
		expect(parsedUrl.pathname).toBe("/api/auth/verify-email");
		expect(parsedUrl.searchParams.get("token") === aliceMail.token).toBeTrue();

		// Provision enrollment and grants while emailVerified is still false.
		await provisionEnrollment(alice.id, "one", "owner");
		const revisionBefore = await readPersonRevision(alice.id);
		const goal = await db.query(
			"select revision from identity_goal where person_id=$1 and goal_id='report'",
			[alice.id],
		);
		if (!revisionBefore) throw Error("Missing initial person revision");

		// Fresh sign-in while still unverified must also remain denied by identity.
		const unverifiedSignIn = await auth.api.signInEmail({
			body: { email: "alice@example.test", password: alice.password },
			returnHeaders: true,
		});
		const signInCookie = extractCookieHeader(unverifiedSignIn.headers);
		if (!signInCookie) throw Error("Missing sign-in cookie");
		const unverifiedLogin = { headers: new Headers({ cookie: signInCookie }) };

		for (const origin of [alice, unverifiedLogin]) {
			const session = await auth.api.getSession({
				headers: origin.headers,
				query: { disableCookieCache: true },
			});
			expect(session?.user.emailVerified).toBe(false);
			expect(await service.admit(origin, scope)).toBeNull();
			expect(await service.admit(origin, scope, "a")).toBeNull();
			expect(await service.inspect(origin, scope)).toBeNull();
			expect(await service.personal(origin.headers)).toBeNull();
			expect(
				await service.setPersonal(origin.headers, revisionBefore, {
					...yes,
					paused: false,
				}),
			).toBe(false);
			expect(
				await service.changeGoal(origin, scope, goal.rows[0].revision, {
					...yes,
					state: "active",
					expiresAt: new Date(Date.now() + 60000),
				}),
			).toBe(false);
			expect(await service.link(origin.headers, proof)).toBe(false);
			await expect(
				service.owner(origin.headers, async (_, person) => person),
			).rejects.toThrow("Owner access denied");
		}

		// Negative controls: tampered token and wrong-secret token fail verification.
		const tamperedUrl = new URL(aliceMail.url);
		tamperedUrl.searchParams.set("token", `${aliceMail.token}tampered`);
		const tamperedResponse = await auth.handler(new Request(tamperedUrl));
		expect(tamperedResponse.status).toBe(302);
		expect(
			new URL(
				tamperedResponse.headers.get("location") ?? "",
				baseURL,
			).searchParams.get("error"),
		).toBe("INVALID_TOKEN");

		await expect(
			auth.api.verifyEmail({ query: { token: `${aliceMail.token}tampered` } }),
		).rejects.toMatchObject({
			statusCode: 401,
			body: { code: "INVALID_TOKEN" },
		});

		const wrongSecretAuth = localAuth(
			db,
			baseURL,
			crypto.randomUUID() + crypto.randomUUID(),
			{
				sendVerificationEmail: sink.sendVerificationEmail,
				sendOnSignUp: true,
			},
		);
		await expect(
			wrongSecretAuth.api.verifyEmail({ query: { token: aliceMail.token } }),
		).rejects.toMatchObject({
			statusCode: 401,
			body: { code: "INVALID_TOKEN" },
		});
		expect(await readEmailVerified(alice.id)).toBe(false);
		expect(await service.admit(alice, scope)).toBeNull();

		// Follow the real verification link delivered to the local in-memory mail sink.
		const verifiedResponse = await auth.handler(new Request(aliceMail.url));
		expect(verifiedResponse.status).toBe(302);
		const verifiedLocation = new URL(
			verifiedResponse.headers.get("location") ?? "",
			baseURL,
		);
		expect(verifiedLocation.searchParams.get("error")).toBeNull();
		expect(await readEmailVerified(alice.id)).toBe(true);
		expect(afterVerified).toEqual([alice.id]);
		expect(await readPersonRevision(alice.id)).not.toBe(revisionBefore);

		// Scoped admission and authority checks succeed after real verification.
		const direct = await service.admit(alice, scope);
		if (!direct) throw Error("Expected scoped execution after verification");
		expect(direct.personId).toBe(alice.id);
		expect(direct.workspaceId).toBe("one");
		expect(direct.goalId).toBe("report");
		expect(direct.sourceId).toBeNull();
		expect(await service.recheck(direct)).toMatchObject({
			role: "owner",
			state: "active",
			paused: false,
			...yes,
		});

		const sourceExec = await service.admit(alice, scope, "a");
		if (!sourceExec) throw Error("Expected scoped source execution");
		expect(await service.recheck(sourceExec)).toMatchObject(yes);
		expect(await service.inspect(alice, scope)).not.toBeNull();
		expect(await service.personal(alice.headers)).not.toBeNull();
		expect(await service.owner(alice.headers, async (_, id) => id)).toBe(
			alice.id,
		);
		expect(await service.link(alice.headers, proof)).toBe(true);

		// Negative controls: unauthorized workspace, goal, source, and cross-tenant isolation.
		expect(await service.admit(alice, otherScope)).toBeNull();
		expect(
			await service.admit(alice, { workspaceId: "one", goalId: "unknown" }),
		).toBeNull();
		expect(await service.admit(alice, scope, "unknown")).toBeNull();
		expect(await service.recheck({ ...direct, workspaceId: "two" })).toBeNull();

		// Second synthetic user stays isolated before and after independent verification.
		const bob = await signup(auth, "bob");
		await provisionEnrollment(bob.id, "two", "editor");
		expect(await readEmailVerified(bob.id)).toBe(false);
		expect(await service.admit(bob, otherScope)).toBeNull();

		const bobMail = sink.messages.find((m) => m.to === "bob@example.test");
		if (!bobMail) throw Error("Missing second verification email");
		const bobVerify = await auth.handler(new Request(bobMail.url));
		expect(bobVerify.status).toBe(302);
		expect(await readEmailVerified(bob.id)).toBe(true);

		expect(await service.admit(bob, otherScope)).not.toBeNull();
		expect(await service.admit(bob, scope)).toBeNull();
		expect(await service.admit(alice, otherScope)).toBeNull();
	});

	test("A1: expired verification link is rejected and leaves admission denied until a fresh link verifies", async () => {
		const sink = createMailSink();
		const shortAuth = localAuth(db, baseURL, secret, {
			sendVerificationEmail: sink.sendVerificationEmail,
			sendOnSignUp: true,
			expiresIn: 1,
		});
		const service = createIdentity(
			db,
			createAuth(db, baseURL, secret),
			makeVerifier(),
		);

		const actor = await signup(shortAuth, "expired");
		await provisionEnrollment(actor.id, "one", "owner");
		expect(sink.messages.length).toBe(1);
		const expiredMail = sink.messages[0];

		// The test issuer sets a one-second lifetime. Wait past the next full second.
		await Bun.sleep(1500);
		// Expired link fails on both HTTP handler redirect and API endpoint.
		const handlerRes = await shortAuth.handler(new Request(expiredMail.url));
		expect(handlerRes.status).toBe(302);
		expect(
			new URL(
				handlerRes.headers.get("location") ?? "",
				baseURL,
			).searchParams.get("error"),
		).toBe("TOKEN_EXPIRED");

		await expect(
			shortAuth.api.verifyEmail({ query: { token: expiredMail.token } }),
		).rejects.toMatchObject({
			statusCode: 401,
			body: { code: "TOKEN_EXPIRED" },
		});
		expect(await readEmailVerified(actor.id)).toBe(false);
		expect(await service.admit(actor, scope)).toBeNull();

		// A fresh link issued with a normal TTL verifies the account and enables scoped admission.
		const normalAuth = localAuth(db, baseURL, secret, {
			sendVerificationEmail: sink.sendVerificationEmail,
			expiresIn: 60,
		});

		await normalAuth.api.sendVerificationEmail({
			body: { email: "expired@example.test" },
			headers: actor.headers,
		});
		expect(sink.messages.length).toBe(2);
		const freshMail = sink.messages[1];
		expect(freshMail.token !== expiredMail.token).toBeTrue();

		const freshRes = await normalAuth.handler(new Request(freshMail.url));
		expect(freshRes.status).toBe(302);
		expect(
			new URL(freshRes.headers.get("location") ?? "", baseURL).searchParams.get(
				"error",
			),
		).toBeNull();
		expect(await readEmailVerified(actor.id)).toBe(true);
		const admitted = await service.admit(actor, scope);
		if (!admitted) throw Error("Expected admission after fresh verification");
		expect(await service.recheck(admitted)).toMatchObject(yes);
	});

	test("A1: replayed verification link does not re-verify, rotate revisions or mint a new session after session revocation", async () => {
		const sink = createMailSink();
		let afterCalls = 0;
		const auth = localAuth(db, baseURL, secret, {
			sendVerificationEmail: sink.sendVerificationEmail,
			sendOnSignUp: true,
			autoSignInAfterVerification: true,
			afterEmailVerification: async () => {
				afterCalls += 1;
			},
		});
		const service = createIdentity(
			db,
			createAuth(db, baseURL, secret),
			makeVerifier(),
		);

		const { id: userId } = await signup(auth, "replay");
		await provisionEnrollment(userId, "one", "owner");
		expect(sink.messages.length).toBe(1);
		const [mail] = sink.messages;

		// First verification with no session cookie verifies and mints a session.
		const first = await auth.handler(new Request(mail.url));
		expect(first.status).toBe(302);
		expect(
			new URL(first.headers.get("location") ?? "", baseURL).searchParams.get(
				"error",
			),
		).toBeNull();
		const firstCookie = extractCookieHeader(first.headers);
		if (!firstCookie)
			throw Error("Expected auto-signin session on first click");
		const verifiedHeaders = new Headers({ cookie: firstCookie });

		expect(await readEmailVerified(userId)).toBe(true);
		expect(afterCalls).toBe(1);
		const revisionAfterFirst = await readPersonRevision(userId);
		const sessionsAfterFirst = await countSessions(userId);
		const exec = await service.admit({ headers: verifiedHeaders }, scope);
		if (!exec) throw Error("Expected admission on verified session");

		// Replay the exact link with no cookie: no new session, no hook rerun, no revision churn.
		const second = await auth.handler(new Request(mail.url));
		expect(second.status).toBe(302);
		expect(extractCookieHeader(second.headers) === null).toBeTrue();
		const apiReplay = await auth.api.verifyEmail({
			query: { token: mail.token },
			returnHeaders: true,
		});
		expect(apiReplay.response).toMatchObject({ status: true, user: null });
		expect(extractCookieHeader(apiReplay.headers) === null).toBeTrue();
		expect(afterCalls).toBe(1);
		expect(await readPersonRevision(userId)).toBe(revisionAfterFirst);
		expect(await countSessions(userId)).toBe(sessionsAfterFirst);
		expect(await service.recheck(exec)).toMatchObject(yes);

		// Authenticated resend request for an already-verified account is rejected.
		await expect(
			auth.api.sendVerificationEmail({
				body: { email: "replay@example.test" },
				headers: verifiedHeaders,
			}),
		).rejects.toMatchObject({
			statusCode: 400,
			body: { code: "EMAIL_ALREADY_VERIFIED" },
		});

		// Revoke all sessions, then replay the verification link again: must not mint access.
		await auth.api.revokeSessions({ headers: verifiedHeaders });
		expect(await countSessions(userId)).toBe(0);
		expect(await service.recheck(exec)).toBeNull();
		expect(await service.admit({ headers: verifiedHeaders }, scope)).toBeNull();

		const revisionAfterRevocation = await readPersonRevision(userId);
		if (!revisionAfterRevocation)
			throw Error("Missing enrollment after revocation");
		const postRevokeReplay = await auth.handler(new Request(mail.url));
		expect(await readPersonRevision(userId)).toBe(revisionAfterRevocation);
		expect(postRevokeReplay.status).toBe(302);
		expect(extractCookieHeader(postRevokeReplay.headers) === null).toBeTrue();
		expect(await countSessions(userId)).toBe(0);
		expect(afterCalls).toBe(1);
		expect(await service.recheck(exec)).toBeNull();
		expect(await service.admit({ headers: verifiedHeaders }, scope)).toBeNull();
	});

	test("A6: revocation denies resumed access and serializes with owner writes", async () => {
		const sink = createMailSink();
		const auth = localAuth(db, baseURL, secret, {
			sendVerificationEmail: sink.sendVerificationEmail,
			sendOnSignUp: true,
		});
		const service = createIdentity(
			db,
			createAuth(db, baseURL, secret),
			makeVerifier(),
		);

		const session1 = await signup(auth, "revoke");
		const { id: userId, password } = session1;
		await provisionEnrollment(userId, "one", "owner");

		// Verify through the real mail sink without direct SQL verification.
		const verifyRes = await auth.handler(new Request(sink.messages[0].url));
		expect(verifyRes.status).toBe(302);
		expect(await readEmailVerified(userId)).toBe(true);

		// Create a second independent session to verify targeted vs full revocation.
		const signIn2 = await auth.api.signInEmail({
			body: { email: "revoke@example.test", password },
			returnHeaders: true,
		});
		const cookie2 = extractCookieHeader(signIn2.headers);
		if (!cookie2) throw Error("Missing second session cookie");
		const session2 = { headers: new Headers({ cookie: cookie2 }) };

		const exec1 = await service.admit(session1, scope);
		const sourceExec1 = await service.admit(session1, scope, "a");
		const exec2 = await service.admit(session2, scope);
		if (!exec1 || !sourceExec1 || !exec2)
			throw Error("Expected active executions");
		const currentGoal = await service.inspect(session1, scope);
		const currentPersonal = await service.personal(session1.headers);
		if (!currentGoal || !currentPersonal) throw Error("Missing settings");

		// Revoke session 1 via Better Auth's session revocation API.
		const activeSession1 = await auth.api.getSession({
			headers: session1.headers,
			query: { disableCookieCache: true },
		});
		if (!activeSession1) throw Error("Expected active session 1");
		await auth.api.revokeSession({
			body: { token: activeSession1.session.token },
			headers: session1.headers,
		});

		// Resumed requests using either prior executions or revoked session headers are denied.
		const resumedSession = await auth.api.getSession({
			headers: session1.headers,
			query: { disableCookieCache: true },
		});
		expect(resumedSession === null).toBeTrue();
		expect(await service.recheck(exec1)).toBeNull();
		expect(await service.recheck(sourceExec1)).toBeNull();
		expect(await service.admit(session1, scope)).toBeNull();
		expect(await service.inspect(session1, scope)).toBeNull();
		expect(await service.personal(session1.headers)).toBeNull();
		expect(
			await service.setPersonal(session1.headers, currentPersonal.revision, {
				...yes,
				paused: false,
			}),
		).toBe(false);
		expect(
			await service.changeGoal(session1, scope, currentGoal.revision, {
				...currentGoal.settings,
				notify: false,
			}),
		).toBe(false);
		expect(await service.link(session1.headers, proof)).toBe(false);
		await expect(
			service.owner(session1.headers, async (_, id) => id),
		).rejects.toThrow("Owner access denied");

		// Simulate a resumed request after reconstructing the pool and auth/identity services.
		const resumedPool = makePool();
		try {
			const resumedAuth = createAuth(resumedPool, baseURL, secret);
			const resumedIdentity = createIdentity(
				resumedPool,
				resumedAuth,
				makeVerifier(),
			);
			expect(await resumedIdentity.recheck(exec1)).toBeNull();
			expect(await resumedIdentity.admit(session1, scope)).toBeNull();
			// Positive control: unrevoked session 2 still works after restart.
			expect(await resumedIdentity.recheck(exec2)).toMatchObject(yes);
			expect(await resumedIdentity.admit(session2, scope)).not.toBeNull();
		} finally {
			await resumedPool.end();
		}

		// A session removed within the owner transaction invalidates its pending write.
		let ranOwnerBody = false;
		await expect(
			service.owner(session2.headers, async (client, person) => {
				await client.query(
					"insert into identity_workspace(workspace_id) values ('revoked-mid-tx')",
				);
				ranOwnerBody = true;
				await client.query(`delete from "session" where "userId"=$1`, [person]);
			}),
		).rejects.toThrow("Owner access denied");
		expect(ranOwnerBody).toBe(true);
		expect(
			(
				await db.query(
					"select from identity_workspace where workspace_id='revoked-mid-tx'",
				)
			).rowCount,
		).toBe(0);
		expect(await service.recheck(exec2)).toMatchObject(yes);
		// A separate revocation must wait for the owner's shared session lock.
		const revoker = makePool(1);
		let revocation: Promise<boolean> | undefined;
		try {
			const otherAuth = createAuth(revoker, baseURL, secret);
			const [{ pid }] = (await revoker.query("select pg_backend_pid() as pid"))
				.rows;
			await service.owner(session2.headers, async (client) => {
				await client.query(
					"insert into identity_workspace(workspace_id) values ('before-revoke')",
				);
				revocation = otherAuth.api
					.revokeSessions({ headers: session2.headers })
					.then(
						() => true,
						() => false,
					);
				const deadline = performance.now() + 2000;
				do {
					const [{ blocked }] = (
						await client.query(
							"select pg_backend_pid() = any(pg_blocking_pids($1)) as blocked",
							[pid],
						)
					).rows;
					if (blocked) return;
					await Bun.sleep(10);
				} while (performance.now() < deadline);
				throw Error("Revocation did not wait for the owner transaction");
			});
			expect(await revocation).toBeTrue();
		} finally {
			await revoker.end();
		}
		expect(
			(
				await db.query(
					"select from identity_workspace where workspace_id='before-revoke'",
				)
			).rowCount,
		).toBe(1);
		expect(await countSessions(userId)).toBe(0);
		await expect(
			service.owner(session2.headers, async () => true),
		).rejects.toThrow("Owner access denied");
		expect(await service.recheck(exec2)).toBeNull();
		expect(await service.admit(session2, scope)).toBeNull();
	});

	test("PA-01/02: signup, verification and owner writes preserve transaction boundaries", async () => {
		const sink = createMailSink();
		const auth = localAuth(db, baseURL, secret, {
			sendVerificationEmail: sink.sendVerificationEmail,
			sendOnSignUp: true,
		});
		const service = createIdentity(
			db,
			createAuth(db, baseURL, secret),
			makeVerifier(),
		);
		const { headers, id } = await signup(auth, "tx");
		// Compare the PostgreSQL transaction that wrote each row before later updates.
		const signupRows = await db.query(
			`select u.xmin = a.xmin as together
            from "user" u join "account" a on a."userId" = u.id where u.id=$1`,
			[id],
		);
		expect(signupRows.rows).toEqual([{ together: true }]);
		await provisionEnrollment(id, "one", "owner");
		const sameWrite = async () =>
			(
				await db.query(
					`select u.xmin = p.xmin as together
            from "user" u join identity_person p on p.person_id = u.id where u.id=$1`,
					[id],
				)
			).rows;
		expect(await sameWrite()).toEqual([{ together: false }]);
		await auth.handler(new Request(sink.messages[0].url));
		expect(await readEmailVerified(id)).toBeTrue();
		expect(await sameWrite()).toEqual([{ together: true }]);

		for (const rollback of [false, true]) {
			const name = rollback ? "rolled-back" : "committed";
			const write = service.owner(headers, async (client) => {
				const probe = "select pg_backend_pid() as pid, txid_current() as tx";
				const [before] = (await client.query(probe)).rows;
				const [other] = (await db.query(probe)).rows;
				expect(other.pid).not.toBe(before.pid);
				expect(other.tx).not.toBe(before.tx);
				const [saved] = (
					await client.query(
						"insert into identity_workspace(workspace_id) values ($1) returning pg_backend_pid() as pid, txid_current() as tx",
						[name],
					)
				).rows;
				expect(saved).toEqual(before);
				expect((await client.query(probe)).rows).toEqual([before]);
				if (rollback) throw Error("Intentional rollback");
				return name;
			});
			if (rollback) await expect(write).rejects.toThrow("Intentional rollback");
			else expect(await write).toBe(name);
			expect(
				(
					await db.query(
						"select from identity_workspace where workspace_id=$1",
						[name],
					)
				).rowCount,
			).toBe(rollback ? 0 : 1);
			expect(db.idleCount).toBe(db.totalCount);
		}
	});
});
