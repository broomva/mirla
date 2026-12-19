// A single in-memory project, reached from the room or its conversation.
window.skyJournal = (() => {
	const desk = byId("desk");
	const events = ["You saved the crescent viewpoint on the west bank."];
	let revision = 1;
	// A direct link to the sketchbook includes a completed, synthetic lookup.
	let phase = sampleBook ? "ready" : "idle";
	if (sampleBook)
		record(
			"Sample route · Wayfinder marked the path from revision 1. Access ended. No charge.",
		);
	let lookup;
	const tabs = desk.querySelectorAll("[data-page]");
	const proceed = byId("proceed");
	const decline = byId("decline");
	const notice = byId("notice");

	function record(message) {
		events.unshift(message);
	}
	function render() {
		byId("firstPage").textContent = firstNote;
		byId("lastPage").textContent = lastNote;
		byId("pageBank").textContent = `Month one · ${bank} bank`;
		byId("revision").textContent = `Viewpoint · Revision ${revision}`;
		byId("events").replaceChildren(
			...events.map((text) => {
				const item = document.createElement("li");
				item.textContent = text;
				return item;
			}),
		);
		byId("evidence").textContent =
			"You watched the crescent from the " +
			bank +
			" bank. From your first month · Revision " +
			revision +
			".";
		byId("correct").textContent =
			`Change to the ${bank === "east" ? "west" : "east"} bank`;
		const ready = phase === "ready";

		byId("map").hidden = !ready;
		byId("marked").setAttribute(
			"transform",
			bank === "east" ? "" : "translate(440 0) scale(-1 1)",
		);
		byId("pathName").textContent = ready
			? bank === "east"
				? "East bank · Pine trail"
				: "West bank · Reed trail"
			: "";
		byId("scope").textContent = {
			idle: "Wayfinder can look up a path on the lake map. Your journal stays private.",
			review:
				"Share “" +
				bank +
				" bank” with Wayfinder for one lookup on the local map? Access ends when the lookup stops or finishes. No notes, live location or charges.",
			working: `Checking the ${bank} bank on the lake map… Closing the journal stops this lookup.`,
			ready:
				"I marked the path from the south gate. My access to the bank name has ended.",
		}[phase];
		proceed.textContent = {
			idle: "Review access",
			review: "Share once",
			working: "Stop lookup",
			ready: "Remove route",
		}[phase];
		decline.hidden = phase !== "review";

		byId("paths").dataset.phase = phase;
		window.sketchbook?.sync();
	}
	// Replaying the first entry retires the previous lookup, including the
	// example supplied by the sketchbook link. Keep the history of the action.
	function retireRoute() {
		if (phase === "idle") return;
		clearTimeout(lookup);
		if (phase === "working") record("Lookup stopped. Access ended.");
		if (phase === "ready")
			record("Route removed when you restarted the journal.");
		phase = "idle";
		notice.textContent = "";
		render();
	}
	function setBank(value) {
		if (bank === value) return;
		const changed = phase !== "idle";
		clearTimeout(lookup);
		if (phase === "working") record("Lookup stopped. Access ended.");
		if (phase === "ready")
			record("Removed the route for the previous viewpoint.");
		phase = "idle";
		bank = value;
		revision++;
		record(`You changed the crescent viewpoint to the ${bank} bank.`);
		notice.textContent = changed
			? "Viewpoint corrected. A new lookup needs your permission."
			: "Viewpoint corrected. Other entries are unchanged.";
		render();
		if (!byId("chat").hidden) transcript();
	}
	byId("correct").onclick = () => setBank(bank === "east" ? "west" : "east");
	proceed.onclick = () => {
		notice.textContent = "";
		if (phase === "idle") {
			phase = "review";
			render();
			decline.focus();
			return;
		} else if (phase === "review") {
			phase = "working";
			const source = revision;
			record(`You shared “${bank} bank” with Wayfinder for one lookup.`);
			lookup = setTimeout(() => {
				if (!desk.open || phase !== "working" || revision !== source) return;
				phase = "ready";
				record(
					"Wayfinder marked the path from revision " +
						source +
						". Access ended. No charge.",
				);
				render();
				notice.textContent = "Route ready in Trail map.";
			}, 3600);
		} else {
			clearTimeout(lookup);
			const message =
				phase === "working"
					? "Lookup stopped. Access ended."
					: "Route removed. Your journal is unchanged.";
			phase = "idle";
			record(message);
			notice.textContent = message;
		}
		render();
	};
	decline.onclick = () => {
		phase = "idle";
		render();
		notice.textContent = "Nothing shared.";
		proceed.focus();
	};

	function page(name) {
		notice.textContent = "";
		for (const tab of tabs) {
			const current = name === tab.dataset.page;
			byId(tab.dataset.page).hidden = !current;
			if (current) tab.setAttribute("aria-current", "page");
			else tab.removeAttribute("aria-current");
		}
		render();
		desk.scrollTop = 0;
	}
	for (const tab of tabs) tab.onclick = () => page(tab.dataset.page);
	byId("moonPage").onclick = () => {
		page("paths");
		desk.querySelector("[aria-current]").focus();
	};
	byId("inspect").onclick = byId("openBook").onclick = () => {
		page("pages");
		desk.showModal();
	};
	desk.onclose = () => {
		if (phase === "working") {
			clearTimeout(lookup);
			record("Journal closed. Lookup stopped and access ended.");
		}
		if (phase !== "ready") phase = "idle";
	};
	return {
		record,
		retireRoute,
		setBank,
		get routeRevision() {
			return phase === "ready" ? revision : null;
		},
	};
})();

// A local, explicit audition only. Never play from a timer or a visit.
byId("listen").onclick = async () => {
	const button = byId("listen");
	if (button.disabled) return;
	button.disabled = true;
	let audio;
	try {
		audio = new AudioContext();
		await audio.resume();
		for (const [offset, pitch] of [
			[0, 660],
			[0.11, 990],
		]) {
			const start = audio.currentTime + offset;
			const tone = audio.createOscillator();
			tone.frequency.value = pitch;
			const gain = audio.createGain();
			gain.gain.setValueAtTime(0, start);
			gain.gain.linearRampToValueAtTime(0.042, start + 0.012);
			gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.34);
			tone.connect(gain).connect(audio.destination);
			tone.start(start);
			tone.stop(start + 0.35);
		}
		await new Promise((resolve) => setTimeout(resolve, 520));
	} catch {
		byId("result").textContent =
			"Sound preview unavailable. The journal stays silent.";
	} finally {
		button.disabled = false;
		if (audio) await audio.close();
	}
};
