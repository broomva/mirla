import { Workbook } from "exceljs";
import { clock, type Scenario } from "./meeting";
import { oracle } from "./oracle";

export interface Evidence {
	sourceVersion: number;
	goalVersion: number;
	workbook: Buffer;
	report: string;
}

async function open(bytes: Buffer) {
	const book = new Workbook();
	await book.xlsx.load(Uint8Array.from(bytes).buffer);
	return book;
}

function sameItems(actual: string[], expected: string[]) {
	expected.sort();
	return (
		actual.length === expected.length &&
		actual.sort().every((item, index) => item === expected[index])
	);
}

async function inspect(
	scenario: Scenario,
	evidence: Evidence,
	errors: string[],
) {
	const expected = oracle[scenario];
	const book = await open(evidence.workbook);
	const sheet = book.getWorksheet("Comparison");
	if (
		sheet?.state !== "visible" ||
		(sheet as { sheetProtection?: { sheet?: boolean } }).sheetProtection?.sheet
	) {
		errors.push("Missing, hidden or protected comparison");
		return;
	}
	const end = expected.findings.length + 2;
	if (
		sheet.rowCount !== end ||
		sheet.columnCount !== 4 ||
		sheet.getRow(1).hidden ||
		sheet.getRow(end).hidden ||
		["Claim", "Cents", "Status", "Proofs"].some(
			(label, i) =>
				sheet.getColumn(i + 1).hidden ||
				sheet.getRow(1).getCell(i + 1).value !== label,
		)
	) {
		errors.push("Unexpected comparison table");
		return;
	}

	// Stored values can be correct while a custom display format hides or replaces them.
	sheet.eachRow((row) => {
		row.eachCell((cell) => {
			const format =
				cell.numFmt ||
				row.numFmt ||
				sheet.getColumn(cell.col).numFmt ||
				"General";
			const plain = /^(General|(?:#,##)?0(?:\.0+)?)$/i.test(format);
			if (!plain && !(typeof cell.value === "string" && format === "@"))
				errors.push(`Unsupported display format at ${cell.address}`);
		});
	});

	const report = evidence.report.trim().split(/\r?\n/);
	if (
		report.shift() !== `# Meeting ${expected.deadline}` ||
		report.pop() !== `Verified cents: ${expected.total}` ||
		report.length !== expected.findings.length
	)
		errors.push("Report deadline, total or coverage");

	let sum = 0;
	const seen = new Set<string>();
	for (let index = 2; index < end; index++) {
		const row = sheet.getRow(index);
		const id = row.getCell(1).value;
		const finding = expected.findings.find(([claim]) => claim === id);
		if (!finding || typeof id !== "string" || seen.has(id) || row.hidden) {
			errors.push(`Unexpected or duplicate claim at row ${index}`);
			continue;
		}
		seen.add(id);
		const [, cents, sourceRow, proofs] = finding;
		const status =
			proofs.length === 0
				? "missing"
				: proofs.length === 1
					? "verified"
					: "ambiguous";
		const amount = row.getCell(2).value;
		const proofIds = row.getCell(4).value ?? "";
		if (
			amount !== cents ||
			row.getCell(3).value !== status ||
			typeof proofIds !== "string" ||
			!sameItems(
				proofIds ? proofIds.split(",") : [],
				proofs.map(([proof]) => proof),
			)
		) {
			errors.push(`Incorrect comparison for ${id}`);
		}
		if (row.getCell(3).value === "verified" && typeof amount === "number")
			sum += amount;

		const link = (label: string, file: string, number: number) =>
			`[${label}](v${expected.sourceVersion}/${file}.xlsx#row=${number})`;
		const prefix = `- ${link(id, "claims", sourceRow)} ${cents} cents ${status}`;
		const line = report.find(
			(item) => item === prefix || item.startsWith(`${prefix} `),
		);
		const sources = line?.slice(prefix.length).trim();
		if (
			!line ||
			!sameItems(
				sources ? sources.split(" ") : [],
				proofs.map(([proof, n]) => link(proof, "proofs", n)),
			)
		) {
			errors.push(`Incorrect report or sources for ${id}`);
		}
	}
	const total = sheet.getCell(`B${end}`).value;
	if (typeof total !== "number")
		errors.push(
			"Comparison requires a literal numeric total in column B. Formulas and cached results are unsupported.",
		);
	if (
		sum !== expected.total ||
		sheet.getCell(`A${end}`).value !== "Verified cents" ||
		(typeof total === "number" && total !== sum)
	)
		errors.push("Workbook total does not reproduce");

	// Exercise a real edit on a disposable copy. Never execute candidate code or formulas.
	sheet.getCell("B2").value = 777;
	const edited = await open(Buffer.from(await book.xlsx.writeBuffer()));
	if (edited.getWorksheet("Comparison")?.getCell("B2").value !== 777)
		errors.push("Edit did not persist");
}

export async function grade(scenario: Scenario, evidence: Evidence) {
	const errors: string[] = [];
	const expected = oracle[scenario];
	if (evidence.sourceVersion !== expected.sourceVersion)
		errors.push("Stale source version");
	if (evidence.goalVersion !== expected.goalVersion)
		errors.push("Stale goal version");
	try {
		await inspect(scenario, evidence, errors);
	} catch {
		errors.push("Unreadable evidence");
	}
	return { scenario, at: clock[scenario], passed: errors.length === 0, errors };
}

export function gradeConversion(tsv: string) {
	const lines = tsv.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
	return (
		lines.shift() === "claim\tcents" &&
		sameItems(lines, ["0004\t115", "R1\t10307", "R8\t0"])
	);
}
