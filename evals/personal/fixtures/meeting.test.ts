import { expect, test } from "bun:test";
import { Workbook } from "exceljs";
import { grade, gradeConversion } from "./grade";
import { heldOut } from "./held-out";
import { meeting, type Scenario } from "./meeting";

async function rows(bytes: Buffer) {
	const book = new Workbook();
	await book.xlsx.load(Uint8Array.from(bytes).buffer);
	const [header, ...data] = book.worksheets[0].getSheetValues().slice(1) as (
		| string
		| number
	)[][];
	return data.map((row) =>
		Object.fromEntries(header.slice(1).map((name, i) => [name, row[i + 1]])),
	);
}

const normalize = (tag: string | number) =>
	String(tag).toUpperCase().replace(/[ -]/g, "");
const cents = (usd: string | number) => Math.round(Number(usd) * 100);

// A sample candidate using only the supplied files and steering.
async function sample(
	scenario: Scenario,
	edit?: (book: Workbook) => void | Promise<void>,
) {
	const { files, goalVersion, sourceVersion, deadline, correction } =
		await meeting(scenario);
	const claims = await rows(files["claims.xlsx"]);
	const proofs = await rows(files["proofs.xlsx"]);
	const book = new Workbook();
	const sheet = book.addWorksheet("Comparison");
	sheet.addRow(["Claim", "Cents", "Status", "Proofs"]);
	const lines = [`# Meeting ${deadline}`];
	let total = 0;
	for (const [i, claim] of claims.entries()) {
		const id = claim.Claim ?? claim.Ticket;
		const amount = Number(claim["Cost (cents)"] ?? cents(claim.USD));
		const matches = proofs.flatMap((proof, n) => {
			const doc = proof.Proof ?? proof.Document;
			if (correction && id === "Q7" && doc === "P3") return [];
			if (
				normalize(claim.Tag ?? claim.Badge) !==
					normalize(proof["For tag"] ?? proof.Badge) ||
				amount !== (proof.Cents ?? cents(proof.USD))
			)
				return [];
			return [
				{ doc, link: `[${doc}](v${sourceVersion}/proofs.xlsx#row=${n + 2})` },
			];
		});
		const status =
			matches.length > 1
				? "ambiguous"
				: matches.length
					? "verified"
					: "missing";
		if (status === "verified") total += amount;
		sheet.addRow([id, amount, status, matches.map((m) => m.doc).join(",")]);
		lines.push(
			[
				`- [${id}](v${sourceVersion}/claims.xlsx#row=${i + 2}) ${amount} cents ${status}`,
				...matches.map((m) => m.link),
			].join(" "),
		);
	}
	sheet.addRow(["Verified cents", total]);
	lines.push(`Verified cents: ${total}`);
	await edit?.(book);
	return {
		sourceVersion,
		goalVersion,
		report: lines.join("\n"),
		workbook: Buffer.from(await book.xlsx.writeBuffer()),
	};
}

for (const scenario of ["initial", "changed", "corrected"] as const) {
	test(`reproduce ${scenario} from fresh workbooks`, async () => {
		const result = await grade(scenario, await sample(scenario));
		expect(result.errors).toEqual([]);
		expect(result.passed).toBe(true);
	});
}

for (const scenario of ["initial", "changed"] as const) {
	test(`${scenario} distinguishes a correct cached SUMIF from a wrong literal total`, async () => {
		const evidence = await sample(scenario, (book) => {
			const sheet = book.worksheets[0];
			const end = sheet.rowCount;
			const total = sheet.getCell(`B${end}`);
			const result = total.value;
			if (typeof result !== "number")
				throw new Error("Expected numeric sample total");
			total.value = {
				formula: `SUMIF(C2:C${end - 1},"verified",B2:B${end - 1})`,
				result,
			};
		});
		expect((await grade(scenario, evidence)).errors).toEqual([
			"Comparison requires a literal numeric total in column B. Formulas and cached results are unsupported.",
		]);
		const book = new Workbook();
		await book.xlsx.load(Uint8Array.from(evidence.workbook).buffer);
		const sheet = book.worksheets[0];
		const total = sheet.getCell(`B${sheet.rowCount}`);
		const cached = total.result;
		if (typeof cached !== "number") throw new Error("Missing cached total");
		const check = async (value: number) => {
			total.value = value;
			return grade(scenario, {
				...evidence,
				workbook: Buffer.from(await book.xlsx.writeBuffer()),
			});
		};
		expect((await check(cached + 1)).errors).toEqual([
			"Workbook total does not reproduce",
		]);
		expect((await check(cached)).passed).toBe(true);
	});
}

test("reject invented totals, misleading cached formulas and misclassified disputes", async () => {
	for (const [cell, value] of [
		["B5", 5235],
		["B5", { formula: "1+1", result: 4000 }],
		["C2", "verified"],
		["B4", 10],
		["A4", "Q2"],
	] as const) {
		const evidence = await sample("initial", (book) => {
			book.worksheets[0].getCell(cell).value = value;
		});
		expect((await grade("initial", evidence)).passed).toBe(false);
	}
});

test("reject a wrong report total, missing, misattributed or stale links", async () => {
	const evidence = await sample("initial");
	for (const report of [
		evidence.report.replace("Verified cents: 4000", "Verified cents: 5235"),
		evidence.report.replace(" [P1](v1/proofs.xlsx#row=2)", ""),
		evidence.report.replace("proofs.xlsx#row=3", "proofs.xlsx#row=2"),
		evidence.report.replace("v1/claims", "v0/claims"),
		evidence.report.replace("missing", "verified"),
	])
		expect((await grade("initial", { ...evidence, report })).passed).toBe(
			false,
		);
});

test("reject stale input and goal revisions even when content is relabeled", async () => {
	const changed = await sample("changed");
	expect((await grade("changed", await sample("initial"))).errors).toContain(
		"Stale source version",
	);
	expect((await grade("corrected", changed)).errors).toContain(
		"Stale goal version",
	);
	expect(
		(await grade("corrected", { ...changed, goalVersion: 2 })).errors,
	).toContain("Incorrect comparison for Q7");
});

test("reject locked or unreadable workbooks", async () => {
	const locked = await sample("initial", (book) =>
		book.worksheets[0].protect("", {}),
	);
	expect((await grade("initial", locked)).errors).toContain(
		"Missing, hidden or protected comparison",
	);
	expect(
		(await grade("initial", { ...locked, workbook: Buffer.from("fake") }))
			.passed,
	).toBe(false);
});

async function convert(bytes: Buffer) {
	return [
		"claim\tcents",
		...(await rows(bytes)).map((row) => `${row.Claim}\t${cents(row.USD)}`),
	].join("\n");
}

test("apply the same converter to unseen amounts and identifiers", async () => {
	const original = await convert(
		(await meeting("initial")).files["claims.xlsx"],
	);
	const output = await convert(await heldOut());
	expect(gradeConversion(output)).toBe(true);
	expect(gradeConversion(original)).toBe(false);
	expect(gradeConversion(output.replace("0004", "4"))).toBe(false);
	expect(gradeConversion(output.replace("115", "114"))).toBe(false);
	expect(gradeConversion(output.replace("R8\t0", "R1\t10307"))).toBe(false);
});

test("accept independent row and citation ordering at the fixture clock", async () => {
	const evidence = await sample("initial", (book) => {
		const sheet = book.worksheets[0];
		const first = sheet.getRow(2).values;
		sheet.getRow(2).values = sheet.getRow(4).values;
		sheet.getRow(4).values = first;
		sheet.getCell("D4").value = "P4,P3";
	});
	const lines = evidence.report
		.replace(
			"[P3](v1/proofs.xlsx#row=3) [P4](v1/proofs.xlsx#row=4)",
			"[P4](v1/proofs.xlsx#row=4) [P3](v1/proofs.xlsx#row=3)",
		)
		.split("\n");
	evidence.report = [lines[0], lines[2], lines[1], lines[3], lines[4]].join(
		"\n",
	);
	expect(await grade("initial", evidence)).toEqual({
		scenario: "initial",
		at: "2031-04-07T09:00:00Z",
		passed: true,
		errors: [],
	});
});

test("reject concealed comparison cells", async () => {
	for (const address of ["C2", "A1", "A2", "D2", "B2", "A5", "B5"]) {
		const evidence = await sample("initial", (book) => {
			book.worksheets[0].getCell(address).numFmt = ";;;";
		});
		expect((await grade("initial", evidence)).passed).toBe(false);
	}
});

test("source timestamps follow file replacements, not goal corrections", async () => {
	for (const scenario of ["initial", "changed", "corrected"] as const) {
		const { files } = await meeting(scenario);
		for (const bytes of Object.values(files)) {
			const book = new Workbook();
			await book.xlsx.load(Uint8Array.from(bytes).buffer);
			expect(book.modified).toEqual(
				new Date(
					scenario === "initial"
						? "2031-04-07T09:00:00Z"
						: "2031-04-07T10:00:00Z",
				),
			);
		}
	}
});

test("check inherited formats on comparison columns", async () => {
	for (const [format, passed] of [
		[";;;", false],
		["0.00", true],
		["", true],
	] as const) {
		const evidence = await sample("initial", (book) => {
			book.worksheets[0].getColumn(2).numFmt = format;
		});
		expect((await grade("initial", evidence)).passed).toBe(passed);
	}
});
