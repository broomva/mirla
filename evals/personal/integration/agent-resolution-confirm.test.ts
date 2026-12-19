import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { runOwnerDiscovery } from "./agent-owner";

const controls = {
	revoked: (db: SQL) => db`update identity_source set active=false`,
	notify: (db: SQL) => db`update identity_goal set notify=false`,
	expired: (db: SQL) => db`update personal_commitment set expires_at=now()`,
	paused: (db: SQL) => db`update identity_person set paused=true`,
	session: (db: SQL) => db`update "session" set "expiresAt"=now()`,
	cancelled: (db: SQL) =>
		db`insert into billing_cancellations values('owner','space','library')`,
	evidence: (db: SQL) => db`delete from personal_evidence`,
	assignment: (db: SQL) =>
		db`update worker_discovery set agent_revision='other'`,
	revision: (db: SQL) =>
		db`update worker_owner_resolution set revision='other'`,
	owner: (db: SQL) => db`update worker_owner_decision set owner_id='other'`,
};

for (const [name, change] of Object.entries(controls)) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A31 historical decision / ${name}`,
		async () => {
			const result = await runOwnerDiscovery(
				async ({ choices }) => ({ note: null, ask: choices }),
				"ambiguous",
				async (db, batch, revision, connect) => {
					const target = { batch, revision, choice: "East" };
					const host = connect("local");
					expect(await host.resolveOwnerDecision(target)).toBe(true);
					expect(await host.confirmOwnerDecision(target)).toBe("recorded");
					await change(db);
					expect(await connect("local").confirmOwnerDecision(target)).toBe(
						"unverified",
					);
					// Restore the deliberately damaged owner binding for the independent fixture audit.
					if (name === "owner") {
						const restored =
							await db`update worker_owner_decision set owner_id='owner' where batch=${batch} and owner_id='other' returning batch`;
						expect(restored).toHaveLength(1);
					}
				},
			);
			expect(result).toMatchObject({
				calls: 1,
				spent: 1,
				held: 0,
				deliveries: 0,
			});
		},
		15000,
	);
}

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A31 exact history checks cannot identify the winning submitter",
	async () => {
		const result = await runOwnerDiscovery(
			async ({ choices }) => ({ note: null, ask: choices }),
			"ambiguous",
			async (db, batch, revision, connect) => {
				const owner = connect("local");
				const answers = ["East", "West", null, "East", "West", null].map(
					(choice) => ({ batch, revision, choice }),
				);
				const accepted = await Promise.all(
					answers.map((a) => connect("local").resolveOwnerDecision(a)),
				);
				expect(accepted.filter(Boolean)).toHaveLength(1);
				const winner = answers[accepted.indexOf(true)];
				const snapshot = async () => [
					...(await db`select a.*,a.xmin::text as version,q.xmin::text as question,w.xmin::text as journal,r.xmin::text as charge
 from worker_owner_resolution a join worker_owner_decision q using(batch) join worker_discovery w using(batch)
 join billing_receipts r on w.operation=r.operation_id`),
				];
				const original = await snapshot();
				expect(original[0]).toMatchObject(winner);
				await db`insert into "user"(id,name,email,"emailVerified") values('other','Other','other@example.test',true)`;
				await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('other',now()+interval '1 hour','other',now(),'other')`;
				for (const session of [undefined, "other"])
					expect(await connect(session).confirmOwnerDecision(winner)).toBe(
						"unverified",
					);
				for (const invalid of [
					{ batch, revision },
					{ ...winner, choice: undefined },
					{ ...winner, choice: "East " },
					{ ...winner, choice: 42 },
					{ ...winner, batch: crypto.randomUUID() },
					{ ...winner, revision: "0".repeat(64) },
				]) {
					expect(
						await owner.confirmOwnerDecision(invalid as typeof winner),
					).toBe("unverified");
				}
				await db.begin(async (tx) => {
					await tx`select batch from worker_owner_resolution for update`;
					expect(await owner.confirmOwnerDecision(winner)).toBe("unverified");
				});
				// History needs no current source body or renewed exposure.
				await db`delete from snapshot`;
				const checks = await Promise.all(
					answers.map((a) => connect("local").confirmOwnerDecision(a)),
				);
				expect(checks).toEqual(
					answers.map((a) =>
						a.choice === winner.choice ? "recorded" : "unverified",
					),
				);
				expect(await snapshot()).toEqual(original);
			},
		);
		expect(result).toMatchObject({
			calls: 1,
			spent: 1,
			held: 0,
			deliveries: 0,
			replay: "idle",
		});
	},
	15000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A31 unavailable connection leaves confirmation unverified",
	async () => {
		const result = await runOwnerDiscovery(
			async ({ choices }) => ({ note: null, ask: choices }),
			"ambiguous",
			async (db, batch, revision, connect) => {
				const host = connect("local");
				const answer = { batch, revision, choice: null };
				expect(await host.resolveOwnerDecision(answer)).toBe(true);
				const held = [];
				try {
					const capacity = db.options.max;
					if (!capacity || capacity > 16)
						throw Error("Expected a bounded disposable test pool");
					for (let i = 0; i < capacity; i++)
						held.push(await db.reserve({ signal: AbortSignal.timeout(3000) }));
					let guard: ReturnType<typeof setTimeout> | undefined;
					try {
						const limit = new Promise<never>((_, reject) => {
							guard = setTimeout(
								() =>
									reject(Error("Confirmation stuck waiting for connection")),
								5000,
							);
						});
						expect(
							await Promise.race([host.confirmOwnerDecision(answer), limit]),
						).toBe("unverified");
						held.pop()?.release();
						expect(
							await Promise.race([host.confirmOwnerDecision(answer), limit]),
						).toBe("recorded");
					} finally {
						clearTimeout(guard);
					}
				} finally {
					for (const client of held) client.release();
				}
				expect(await host.confirmOwnerDecision(answer)).toBe("recorded");
			},
		);
		expect(result).toMatchObject({
			calls: 1,
			spent: 1,
			held: 0,
			deliveries: 0,
			replay: "idle",
		});
	},
	15000,
);
