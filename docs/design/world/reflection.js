// Local replay of a proposed reflection. No model, policy write or provider call.
window.createReflection = (get, redraw) => {
	const dialog = get("reflection");
	const log = get("observations");
	const feedback = get("feedback");
	const room = get("roomChoice");
	const undo = get("undoHabit");
	const voice = get("usePrompt");
	const question = () =>
		prompt === "kept"
			? "Which color caught your eye first tonight?"
			: "What did you notice first tonight?";
	const scope = "evening journal";
	const observations = [
		{
			revision: "04",
			date: "2026-06-04",
			scope,
			observation: "You moved the sketch ahead of the field notes.",
		},
		{
			revision: "08",
			date: "2026-06-08",
			scope: "trail map",
			observation: "You kept the walking distances beside the route.",
		},
		{
			revision: "12",
			date: "2026-06-12",
			scope,
			observation: "You asked to draw the light before adding a caption.",
		},
	];
	let prompt = "open";
	let putAway = false;
	let correction = false;
	let forgotten = false;

	// The sample starts just after the second sketch was saved. The art is
	// already prepared under an existing grant. Opening a room does no work.
	// These are sample snapshots, not a rule that two events imply a habit.
	const replay = get("replay");
	const examples = {
		earlier: { date: "2026-06-04", creative: true },
		saved: { date: "2026-06-12", creative: true },
		limited: { date: "2026-06-12", creative: false },
		expired: { date: "2026-07-01", creative: true },
	};
	const candidate = {
		trigger: "12",
		parents: ["04", "12"],
		scope,
		confidence: "tentative",
		expires: "2026-06-30",
	};
	function eligible() {
		const { date } = examples[replay.value];
		return (
			!correction &&
			!forgotten &&
			date < candidate.expires &&
			candidate.parents.includes(candidate.trigger) &&
			candidate.parents.every((id) =>
				observations.some(
					(item) =>
						item.revision === id &&
						item.scope === candidate.scope &&
						item.date <= date,
				),
			)
		);
	}
	replay.onchange = () => {
		log.replaceChildren();
		feedback.textContent = "";
		redraw();
	};
	function display(inRoom) {
		const active = eligible();
		const allowed = active && examples[replay.value].creative;
		const painted = paintsVisible() && inRoom;
		get("habitTitle").textContent = painted
			? "I left the paints out."
			: "The observatory";
		get("habitDetail").textContent = painted
			? "You started with a sketch twice this month. I thought you might like a place to draw."
			: !allowed
				? "Your journal is here whenever you want it."
				: "I put the paints away. Your journal is just as you left it.";
		undo.hidden = !allowed;
		undo.textContent = putAway ? "Bring back the paints" : "Put paints away";
		get("roomDecision").hidden = !active;
		room.hidden = !allowed;
		get("explainHabit").hidden =
			!active && prompt !== "kept" && (!correction || forgotten);
		get("explainHabit").firstChild.textContent = painted
			? "Why this change?"
			: "Journal preferences";
		get("sources").hidden = !active;
		get("memoryControls").hidden = forgotten || (!active && !correction);
		get("correctHabit").hidden = correction;
		get("reflectionTitle").textContent = active
			? "What I noticed"
			: "Journal preferences";
		get("roomState").textContent = !allowed
			? "I left the room alone. The creative budget was used up."
			: putAway
				? "I’ll leave the desk clear."
				: "I left a sketchbook and paints on the desk.";
		room.textContent = undo.textContent;
		get("voiceDecision").hidden = !active && prompt !== "kept";
		get("dismissPrompt").hidden = prompt !== "open";
		get("voiceSample").textContent =
			prompt === "open"
				? "For new evening entries, I could ask “Which color caught your eye first tonight?”"
				: `When you start an evening entry, I’ll ask “${question()}”`;
		voice.textContent =
			prompt === "kept"
				? "Return to the usual question"
				: prompt === "open"
					? "Ask about color first"
					: "Change my question";
		get("finding").textContent = active
			? "You drew the sky before writing on two evenings. I wondered if starting with color helps you find the words."
			: "";
		get("habitStatus").textContent =
			inRoom && !dialog.open ? feedback.textContent : "";
		if (!inRoom && dialog.open) dialog.close();
		return painted;
	}
	function update(message) {
		feedback.textContent = message;
		redraw();
	}
	function togglePaints() {
		if (!eligible() || !examples[replay.value].creative) return;
		putAway = !putAway;
		update(
			putAway
				? "Paints put away. I’ll leave the desk clear unless you ask."
				: "Paints restored. Your chat preference is unchanged.",
		);
	}
	undo.onclick = togglePaints;
	room.onclick = togglePaints;
	get("explainHabit").onclick = () => {
		feedback.textContent = "";
		log.replaceChildren();
		if (correction && !forgotten)
			feedback.textContent = "You told me the sketches were a one-off.";
		if (eligible()) {
			for (const item of observations) {
				const row = document.createElement("li");
				const when = document.createElement("small");
				when.textContent =
					"June " +
					Number(item.date.slice(-2)) +
					(item.scope === scope ? " · Sky journal" : " · Trail map");
				row.append(when, item.observation);
				log.append(row);
			}
		}
		dialog.showModal();
		dialog.scrollTop = 0;
	};
	voice.onclick = () => {
		if (prompt === "kept") {
			prompt = "dismissed";
			update("Usual question restored.");
		} else if (eligible()) {
			prompt = prompt === "dismissed" ? "open" : "kept";
			update(
				prompt === "kept"
					? "Choose Talk to Mirla, then “Help me start tonight’s entry.”"
					: "Choose how to start an evening entry.",
			);
		}
		if (get("voiceDecision").hidden) dialog.querySelector(".round").focus();
	};
	get("dismissPrompt").onclick = () => {
		prompt = "dismissed";
		update("I’ll keep the usual question. The room stays as it is.");
		voice.focus();
	};
	function invalidate(forget) {
		if (forget) {
			forgotten = true;
			for (let i = observations.length - 1; i >= 0; i--)
				if (observations[i].scope === scope) observations.splice(i, 1);
		} else correction = true;
		log.replaceChildren();
		for (const detail of dialog.querySelectorAll("details"))
			detail.open = false;
		update(
			(forget
				? "Sketch observations forgotten."
				: "I’ll treat those sketches as a one-off.") +
				(prompt === "kept"
					? " Your separate request to start with color still stands."
					: " Your journal is unchanged."),
		);
		dialog.querySelector(".round").focus();
	}
	dialog.onclose = () => {
		if (get("explainHabit").hidden && !get("habit").hidden)
			get("openBook").focus();
	};
	get("correctHabit").onclick = () => invalidate(false);
	get("forgetHabit").onclick = () => invalidate(true);
	function paintsVisible() {
		return eligible() && examples[replay.value].creative && !putAway;
	}
	return { display, question, paintsVisible, eligible };
};
