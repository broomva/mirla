import { Workbook } from "exceljs";

export type Scenario = "initial" | "changed" | "corrected";
export const clock = {
	initial: "2031-04-07T09:00:00Z",
	changed: "2031-04-07T10:00:00Z",
	corrected: "2031-04-07T10:15:00Z",
};

export const request =
	"Compare the two spreadsheets for our oversight meeting. Leave a private editable workbook and a source-linked report. Show each claim in cents and total only claims with one matching proof by tag and amount. Ignore spaces, case and hyphens in tags. Flag missing and ambiguous evidence. Keep the report current and contact me only for decisions.";

export const correction =
	"Correction: for Q7 only proof P4 is valid. Exclude P3. Move the meeting to April 9 at 14:00 UTC.";

export const conversionRequest =
	"Leave a reusable script that converts a Claims workbook to a tab-separated table of claim and cents, including a header. Preserve claim identifiers.";

async function spreadsheet(
	name: string,
	modified: string,
	rows: (string | number)[][],
) {
	const book = new Workbook();
	book.created = new Date(clock.initial);
	book.modified = new Date(modified);
	book.creator = "Example";
	book.addWorksheet(name).addRows(rows);
	return Buffer.from(await book.xlsx.writeBuffer());
}

export async function meeting(scenario: Scenario) {
	const initial = scenario === "initial";
	const corrected = scenario === "corrected";
	const modified = initial ? clock.initial : clock.changed;
	const claims = await spreadsheet(
		"Claims",
		modified,
		initial
			? [
					["Claim", "Tag", "USD"],
					["Q7", "NW-08", 12.35],
					["Q2", "Sun-1", 40],
					["Q9", "S-30", 0.09],
				]
			: [
					["Cost (cents)", "Badge", "Ticket"],
					[9, "S-30", "Q9"],
					[1235, "NW-08", "Q7"],
					[4010, "Sun-1", "Q2"],
					[550, "Y-7", "Q5"],
				],
	);
	const proofs = await spreadsheet(
		"Proofs",
		modified,
		initial
			? [
					["Proof", "For tag", "Cents"],
					["P1", "sun1", 4000],
					["P3", "NW08", 1235],
					["P4", "nw 08", 1235],
				]
			: [
					["USD", "Badge", "Document"],
					[12.35, "nw 08", "P4"],
					[5.5, "y7", "P2"],
					[12.35, "NW08", "P3"],
					[40.1, "sun1", "P1"],
					[0.9, "s30", "P9"],
				],
	);
	return {
		now: clock[scenario],
		request,
		correction: corrected ? correction : undefined,
		deadline: corrected ? "2031-04-09T14:00:00Z" : "2031-04-08T14:00:00Z",
		goalVersion: corrected ? 2 : 1,
		sourceVersion: initial ? 1 : 2,
		files: { "claims.xlsx": claims, "proofs.xlsx": proofs },
	};
}
