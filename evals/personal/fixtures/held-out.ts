import { Workbook } from "exceljs";

// Give this input only to the runner after the reusable script has been fixed.
export async function heldOut() {
	const book = new Workbook();
	book.created = book.modified = new Date("2031-04-10T09:00:00Z");
	book.creator = "Example";
	book.addWorksheet("Claims").addRows([
		["Claim", "Tag", "USD"],
		["0004", "Mint-5", 1.15],
		["R8", "Lake-1", 0],
		["R1", "Elm-3", 103.07],
	]);
	return Buffer.from(await book.xlsx.writeBuffer());
}
