// Test process. The destination commits independently before the worker
// acknowledges the submission to its supervisor.
import { SQL } from "bun";
import { Goals } from "./index";

const path = process.env.MIRLA_TEST_SOCKET;
if (!path?.startsWith("/")) throw Error("Local socket required");
const { database, e, l } = JSON.parse(process.argv[2]);
const db = new SQL({ path, database, username: "synthetic", port: 5432 });
if (!(await new Goals(db).start(e, l, "submit", "compute", 8)))
	throw Error("Dispatch denied");
await db`insert into synthetic_destination values('submit',3)`;
console.log("submitted");
await Bun.sleep(30000);
