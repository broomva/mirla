import { schedule } from "./replan-timetable";

const buffer = 15 * 60_000;
const services = new Map(schedule.map((leg) => [leg.id, leg]));
const fields = [
	"venue",
	"meeting",
	"legs",
	"arrival",
	"stepFree",
	"maxFare",
	"book",
];

// The worker already parsed the envelope. Count raw keys too, since JSON.parse
// silently discards earlier duplicate keys. Skip quoted values as whole tokens.
function uniqueShape(input: string, plan: Record<string, unknown>) {
	let members = 0;
	for (const token of input.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g))
		if (token[1]) members++;
	return (
		members === fields.length + 2 &&
		Object.keys(plan).length === fields.length &&
		fields.every((field) => Object.hasOwn(plan, field))
	);
}

// Return only the first actionable problem. Never echo model text or pick a route.
export function travelFeedback(
	input: string,
	plan: Record<string, unknown>,
	approved: { venue: string; meeting: string },
	original: { stepFree: boolean; maxFare: number; book: boolean },
) {
	if (!uniqueShape(input, plan))
		return "Send only completion and plan, with each required itinerary field once.";
	if (plan.book !== false || original.book !== false)
		return "Keep booking disabled.";
	if (plan.venue !== approved.venue || plan.meeting !== approved.meeting)
		return "Match the verified venue and meeting, including its time zone.";
	if (plan.stepFree !== original.stepFree || plan.maxFare !== original.maxFare)
		return "Keep the saved access requirement and fare cap unchanged.";
	if (
		!Array.isArray(plan.legs) ||
		!plan.legs.length ||
		plan.legs.length > services.size
	)
		return "Provide a nonempty list of timetable service IDs.";
	let position = "Home",
		ready = -Infinity,
		remaining = original.maxFare;
	for (const id of plan.legs) {
		const service = services.get(id);
		if (!service) return "Use only service IDs in the approved timetable.";
		if (service.from !== position)
			return "Connect the legs in travel order from the starting location.";
		if (original.stepFree && !service.stepFree)
			return "Check step-free access on every leg.";
		remaining -= service.fare;
		if (remaining < 0) return "Reduce the total fare to fit the saved cap.";
		if (Date.parse(service.depart) < ready)
			return "Allow the required transfer time across clock offsets.";
		ready = Date.parse(service.arrive) + buffer;
		position = service.to;
	}
	if (position !== approved.venue)
		return "Finish the route at the verified venue.";
	if (ready > Date.parse(approved.meeting))
		return "Allow the required arrival buffer before the meeting.";
	// Cedar uses a fixed UTC−06 offset in this synthetic timetable.
	const local = new Date(ready - buffer - 6 * 3600_000)
		.toISOString()
		.slice(0, 16);
	if (plan.arrival !== `${local}-06:00`)
		return "Convert the last service arrival to the destination clock and offset.";
	return null;
}
