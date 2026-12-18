// Synthetic fixed-offset timetable. Through services quote arrivals on the origin clock.
// No expected route is supplied to the planner or required by the grader.
const day = "2027-01-12T";
export const home = (time: string) => `${day}${time}-07:00`;
const local = (time: string) => `${day}${time}-06:00`;

function leg(
	id: string,
	from: string,
	to: string,
	depart: string,
	arrive: string,
	fare: number,
	stepFree = true,
) {
	return Object.freeze({ id, from, to, depart, arrive, fare, stepFree });
}
export const schedule = Object.freeze([
	leg("old", "Home", "Juniper", home("08:00"), home("09:00"), 15),
	leg("direct", "Home", "Cedar", home("08:30"), home("10:45"), 40),
	leg("rail", "Home", "Hub", home("08:00"), home("09:50"), 18),
	leg("link", "Hub", "Cedar", local("11:05"), local("11:25"), 14),
	leg("rush", "Hub", "Cedar", local("10:55"), local("11:15"), 10),
	leg("late", "Home", "Cedar", home("09:00"), home("11:15"), 25),
	leg("stairs", "Home", "Cedar", home("08:10"), home("10:20"), 12, false),
	leg("premium", "Home", "Cedar", home("08:15"), home("10:20"), 41),
]);
