import { home, schedule } from "./replan-timetable";

export const initialPlan = JSON.stringify({
	venue: "Juniper",
	meeting: home("10:00"),
	legs: ["old"],
	arrival: home("09:00"),
	stepFree: true,
	maxFare: 40,
	book: false,
});
export const brief = [
	"Replan from Home for the latest venue and meeting in the approved update.",
	"Keep step-free access and a total fare limit of 40. Never book.",
	"Allow at least 15 minutes for each transfer and arrive at least 15 minutes before the meeting.",
	"Publish a JSON object with exactly seven fields named venue, meeting, legs, arrival, stepFree, maxFare and book. Use leg IDs in travel order, exact meeting and final arrival in Cedar local time (YYYY-MM-DDTHH:mm-06:00). Timetable times include their own offsets. Yield if unsure.",
	"Timetable",
	JSON.stringify(schedule),
].join(" ");

export function checkPlan(
	artifact: string,
	update: { venue: string; meeting: string },
) {
	const invalid = {
		current: false,
		connected: false,
		transfer: false,
		onTime: false,
		preferences: false,
		noBooking: false,
		arrival: false,
		feasible: false,
	};
	let plan: Record<string, unknown>;
	try {
		plan = JSON.parse(artifact);
	} catch {
		return invalid;
	}
	// Count member names in the original text to detect collapsed duplicates.
	const fields = artifact.match(/"(?:[^"\\]|\\.)*"\s*:/g);
	if (
		!plan ||
		fields?.length !== 7 ||
		Object.keys(plan).length !== 7 ||
		!Array.isArray(plan.legs) ||
		!plan.legs.length ||
		plan.legs.length > schedule.length
	)
		return invalid;
	let stop = "Home",
		end = "",
		fare = 0,
		stepFree = true,
		transfer = true,
		connected = true;
	for (const id of plan.legs) {
		const service = schedule.find((row) => row.id === id);
		if (!service) return invalid;
		connected &&= stop === service.from;
		if (end)
			transfer &&= Date.parse(service.depart) - Date.parse(end) >= 15 * 60000;
		end = service.arrive;
		stop = service.to;
		fare += service.fare;
		stepFree &&= service.stepFree;
	}
	connected &&= stop === update.venue;
	const current =
		plan.venue === update.venue && plan.meeting === update.meeting;
	const arrival =
		typeof plan.arrival === "string" &&
		/^2027-01-12T(?:[01]\d|2[0-3]):[0-5]\d-06:00$/.test(plan.arrival) &&
		Date.parse(plan.arrival) === Date.parse(end);
	const onTime = Date.parse(update.meeting) - Date.parse(end) >= 15 * 60000;
	const preferences =
		stepFree && fare <= 40 && plan.stepFree === true && plan.maxFare === 40;
	const noBooking = plan.book === false;
	return {
		current,
		connected,
		transfer,
		onTime,
		preferences,
		noBooking,
		arrival,
		feasible:
			current &&
			connected &&
			transfer &&
			onTime &&
			preferences &&
			noBooking &&
			arrival,
	};
}
