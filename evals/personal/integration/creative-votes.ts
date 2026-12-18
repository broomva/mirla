import assert from "node:assert/strict";

type Vote = "left" | "right" | "tie";
export type Ballot = {
	pair: string;
	reviewer: string;
	fit?: Vote;
	originality?: Vote;
};

function identifier(value: unknown) {
	assert(typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value));
}

// The coordinator authenticates judges. This only validates their local ballots.
export function collectVotes(pair: string, ballots: readonly Ballot[]) {
	identifier(pair);
	assert(Array.isArray(ballots));
	const reviewers = new Set<string>();
	const votes: { fit: Vote[]; originality: Vote[] } = {
		fit: [],
		originality: [],
	};
	for (let i = 0; i < ballots.length; i++) {
		assert(Object.hasOwn(ballots, i));
		const ballot: Ballot = ballots[i];
		assert(ballot && Object.getPrototypeOf(ballot) === Object.prototype);
		assert(
			Reflect.ownKeys(ballot).every(
				(k) =>
					typeof k === "string" &&
					["pair", "reviewer", "fit", "originality"].includes(k),
			),
		);
		assert(
			Object.hasOwn(ballot, "pair") &&
				ballot.pair === pair &&
				Object.hasOwn(ballot, "reviewer"),
		);
		identifier(ballot.reviewer);
		assert(!reviewers.has(ballot.reviewer));
		reviewers.add(ballot.reviewer);
		assert(
			Object.hasOwn(ballot, "fit") || Object.hasOwn(ballot, "originality"),
		);
		for (const axis of ["fit", "originality"] as const) {
			if (!Object.hasOwn(ballot, axis)) continue;
			const value = ballot[axis];
			assert(value === "left" || value === "right" || value === "tie");
			votes[axis].push(value);
		}
	}
	function summarize(list: Vote[]) {
		const observed = list.length >= 3;
		return {
			status: observed ? ("observed" as const) : ("pending" as const),
			votes: list,
			disagreement: observed ? new Set(list).size > 1 : null,
		};
	}
	return {
		fit: summarize(votes.fit),
		originality: summarize(votes.originality),
	};
}
