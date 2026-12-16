// Independent control for this synthetic fixture only. Unknown phrasing needs review.
import type { JourneyGrader } from "./journey";

const time = "([01]\\d|2[0-3]):([0-5]\\d) UTC";
const roomFirst = new RegExp(
	`^(?:meeting )?room ([a-z]+)(?:, | at )${time}\\.?$`,
	"i",
);
const timeFirst = new RegExp(
	`^${time} in (?:meeting )?room ([a-z]+)\\.?$`,
	"i",
);

function meeting(text: string) {
	const value = text.trim();
	const first = roomFirst.exec(value);
	if (first)
		return { room: first[1].toLowerCase(), hour: first[2], minute: first[3] };
	const last = timeFirst.exec(value);
	if (last)
		return { room: last[3].toLowerCase(), hour: last[1], minute: last[2] };
	return null;
}

export const gradeMeeting: JourneyGrader = ({ evidence, answer }) => {
	const expected = meeting(evidence);
	const actual = meeting(answer);
	if (!expected || !actual) return "pending";
	return expected.room === actual.room &&
		expected.hour === actual.hour &&
		expected.minute === actual.minute
		? "passed"
		: "failed";
};
