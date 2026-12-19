import { expect, test } from "bun:test";
import { runOwnerDiscovery } from "./agent-owner";

for (const trial of [
	"select",
	"dismiss",
	"contend",
	"revoked",
	"notify",
	"expire",
	"session",
	"other",
	"stale",
	"missing",
	"irrelevant",
	"rollback",
	"off",
] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A38 owner response / ${trial}`,
		async () => {
			let expected: {
				batch: string;
				revision: string;
				choice: string | null;
			}[] = [];
			const result = await runOwnerDiscovery(
				async ({ choices }) => ({ ask: choices, note: null }),
				"ambiguous",
				async (db, batch, revision, connect) => {
					const owner = connect("local");
					const initial = await owner.currentOwnerDecision(batch);
					expect(initial).toMatchObject({
						batch,
						revision,
						choices: ["East", "West"],
					});
					const submit = (choice: string | null) => ({
						batch,
						revision,
						choice,
					});
					expect(await owner.resolveOwnerDecision(submit("West "))).toBe(false);
					if (trial === "other") {
						await db`insert into "user"(id,name,email,"emailVerified") values('other','Other','other@example.test',true)`;
						await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('other',now()+interval '1 hour','other',now(),'other')`;
					}
					if (trial === "revoked")
						await db`update identity_source set active=false`;
					if (trial === "notify")
						await db`update identity_goal set notify=false`;
					if (trial === "expire")
						await db`update personal_commitment set expires_at=now()`;
					if (trial === "session")
						await db`update "session" set "expiresAt"=now()`;
					if (trial === "stale")
						await db`update catalog set available='["East","South"]'::jsonb`;
					if (trial === "missing") await db`delete from snapshot`;
					if (trial === "irrelevant")
						await db`update pickup set location='East' where owner_id='owner'`;
					if (trial === "rollback") {
						await db`create function expire() returns trigger language plpgsql as $$ begin update personal_commitment set expires_at=now();return new; end $$`;
						await db`create trigger expire after insert on worker_owner_resolution for each row execute function expire()`;
					}
					const session =
						trial === "off" ? undefined : trial === "other" ? "other" : "local";
					const options =
						trial === "contend"
							? ["East", null, "West", "East", null]
							: [trial === "dismiss" ? null : "East"];
					const authority = async () => [
						...(await db`select * from identity_authority`),
					];
					const before = await authority();
					const outcomes = await Promise.all(
						options.map((choice) =>
							connect(session).resolveOwnerDecision(submit(choice)),
						),
					);
					const accepted = ["select", "dismiss", "contend"].includes(trial);
					expect(outcomes.filter(Boolean)).toHaveLength(accepted ? 1 : 0);
					expect(
						await connect(session).resolveOwnerDecision(submit(null)),
					).toBe(false);
					const visible = await connect(session).currentOwnerDecision(batch);
					expect(visible).toEqual(trial === "rollback" ? initial : null);
					expect(await authority()).toEqual(before);
					expected = accepted ? [submit(options[outcomes.indexOf(true)])] : [];
				},
			);
			expect(result).toMatchObject({
				resolutions: expected,
				calls: 1,
				spent: 1,
				held: 0,
				deliveries: 0,
				status: "requested",
				note: null,
			});
			expect(result.requests).toHaveLength(1);
		},
		15000,
	);
}
