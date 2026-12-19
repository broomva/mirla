import assert from "node:assert/strict";
import { type Computer, compute } from "../../../apps/agent/computer";
import type { Fixture } from "../../../apps/agent/fixture";
import { digest } from "../../../packages/sandbox";

type Example = readonly [string, number | null];
export const visible: readonly Example[] = [
	["7", 7],
	["42", 42],
	["15", 15],
];
// Public controls. Only inputs go to the second container, after publication.
// No candidate code or serialized expectations run in the host evaluator.
const cases = {
	visible,
	boundary: [
		["0", 0],
		["-0", 0],
		["-3", -3],
		["+8", 8],
		["9007199254740991", Number.MAX_SAFE_INTEGER],
		["-9007199254740991", Number.MIN_SAFE_INTEGER],
		["9007199254740992", null],
		["-9007199254740992", null],
	],
	changed: [
		["1_200", 1200],
		["-4_0_02", -4002],
		["+0_9", 9],
		["02_00_1", 2001],
		["9_007_199_254_740_992", null],
		["9_007_199_254_740_991", Number.MAX_SAFE_INTEGER],
	],
	regression: [
		["0032", 32],
		["8675309", 8675309],
		["", null],
		["-", null],
		["1.5", null],
		["1e3", null],
		[" 7", null],
		["2\n", null],
		["１２", null],
		["2__0", null],
		["_9", null],
		["3_", null],
		["-_2", null],
		["00000000000000001", 1],
	],
} satisfies Record<string, readonly Example[]>;

// An example builder may inspect the public corpus without mutating the grader.
export const fixedCases = structuredClone(cases);

export async function checkProgram(
	f: Fixture,
	computer: Computer,
	revisionId: string,
	sha256: string,
) {
	const groups = Object.entries(cases);
	const inputs = groups.flatMap(([, rows]) => rows.map(([s]) => s));
	const rows = await observeProgram(f, computer, revisionId, sha256, inputs);
	let offset = 0;
	const failures = groups.flatMap(([name, examples]) =>
		examples.flatMap(([, expected], index) =>
			Object.is(rows[offset++], expected) ? [] : [`${name}-${index}`],
		),
	);
	return {
		visible: !failures.some((id) => id.startsWith("visible-")),
		boundary: !failures.some((id) => id.startsWith("boundary-")),
		changed: !failures.some((id) => id.startsWith("changed-")),
		regression: !failures.some((id) => id.startsWith("regression-")),
		failures,
		checked: rows.length,
	};
}

export async function observeProgram(
	f: Fixture,
	computer: Computer,
	revisionId: string,
	sha256: string,
	inputs: readonly string[],
): Promise<unknown[]> {
	const code = `node <<'JS'
const fs=require("node:fs");
const inputs=${JSON.stringify(inputs)};
let parse;
// Docker confines execution. Separate intrinsics keep candidate changes
// out of the observation loop. Only primitive strings enter the parser.
const vm=require("node:vm");
const realm=vm.createContext(Object.create(null),{
 codeGeneration:{strings:false,wasm:false}
});
try {
 const mod=vm.runInContext("({exports:{}})",realm);
 const init=vm.compileFunction(fs.readFileSync("/input/0","utf8"),
  ["exports","module"],{parsingContext:realm});
 Reflect.apply(init,mod.exports,[mod.exports,mod]);
 parse=mod.exports;
} catch {}
const rows=inputs.map(input=>{
 try {
  const n=parse(input);
  if(n===null)return null;
  if(Number.isSafeInteger(n)&&!Object.is(n,-0))return n;
 } catch {}
 return "invalid";
});
fs.writeFileSync("/stage/0", JSON.stringify(rows));
JS`;
	const result = (await compute(
		computer,
		f.workspace,
		f.execution,
		JSON.stringify({ code, inputs: [{ revisionId, sha256 }] }),
		async () => {
			const current = await f.identity.recheck(f.execution);
			assert(
				current?.work &&
					current.state === "active" &&
					!current.paused &&
					current.role !== "viewer" &&
					current.expiresAt > new Date(),
			);
		},
	)) as { text: string; sha256: string };
	assert.equal(result.sha256, digest(Buffer.from(result.text)));
	const rows: unknown = JSON.parse(result.text);
	assert(Array.isArray(rows) && rows.length === inputs.length);
	return rows;
}
