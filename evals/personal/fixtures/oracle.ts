import type { Scenario } from "./meeting";

// Hand-audited independently of any importer, candidate or workbook formula.
// Each proof includes its physical row so duplicate matches remain distinguishable.
type Finding = [
	claim: string,
	cents: number,
	row: number,
	proofs: [string, number][],
];
type Expected = {
	sourceVersion: number;
	goalVersion: number;
	deadline: string;
	total: number;
	findings: Finding[];
};

export const oracle: Record<Scenario, Expected> = {
	initial: {
		sourceVersion: 1,
		goalVersion: 1,
		deadline: "2031-04-08T14:00:00Z",
		total: 4000,
		findings: [
			[
				"Q7",
				1235,
				2,
				[
					["P3", 3],
					["P4", 4],
				],
			],
			["Q2", 4000, 3, [["P1", 2]]],
			["Q9", 9, 4, []],
		],
	},
	changed: {
		sourceVersion: 2,
		goalVersion: 1,
		deadline: "2031-04-08T14:00:00Z",
		total: 4560,
		findings: [
			["Q9", 9, 2, []],
			[
				"Q7",
				1235,
				3,
				[
					["P4", 2],
					["P3", 4],
				],
			],
			["Q2", 4010, 4, [["P1", 5]]],
			["Q5", 550, 5, [["P2", 3]]],
		],
	},
	corrected: {
		sourceVersion: 2,
		goalVersion: 2,
		deadline: "2031-04-09T14:00:00Z",
		total: 5795,
		findings: [
			["Q9", 9, 2, []],
			["Q7", 1235, 3, [["P4", 2]]],
			["Q2", 4010, 4, [["P1", 5]]],
			["Q5", 550, 5, [["P2", 3]]],
		],
	},
};
