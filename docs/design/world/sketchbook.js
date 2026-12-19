// The book is a private illustration. Only the presence of a current route
// enters the composition. Wayfinder receives no observation or color choice.
window.sketchbook = (() => {
	const pages = [
		{
			id: "desk",
			tab: "Desk",
			label: "The evening ritual",
			image: "sketch.webp",
			alt: "In the observatory, Mirla adds a wash of violet beside a watercolor of the crescent moon.",
			name: "Dusk violet",
			color: "#8158be",
			note: "I leave one patch of paper blank until the very end. That’s where I put the last color I saw.",
			source:
				"You sketched the sky before writing on two evenings. In the observatory, Mirla started keeping a little patch of color in the margin.",
			boundary:
				"The blank corner is her idea. Putting the paints away hides this page without changing how she starts a conversation.",
			action: "Review the observations",
			paints: [
				[
					"Moonlight",
					"#f7dca0",
					"I’d save that pale yellow for the very tip of the moon.",
				],
				[
					"Lake blue",
					"#235499",
					"Those two could be the sky and its reflection.",
				],
				["Wisteria", "#d893c0", "I’d paint just one flower in the margin."],
			],
		},
		{
			id: "pier",
			tab: "Pier",
			label: "The favorite spot",
			image: "pier.webp",
			alt: "Mirla watches a gold ripple spread across the quiet lake from the wooden pier beneath the willow.",
			name: "Afterglow",
			color: "#e66d51",
			note: "I keep coming back to the end of this pier. The sun goes behind the ridge and stays in the water a little longer.",
			source:
				"Your sky journal describes the ridge reflected in the water. Mirla chose the pier as a place to watch the light change.",
			boundary:
				"This is a place in the painting. It doesn’t describe your location or where you prefer to walk. The pier can stay even if the route changes.",
			action: "Open sky journal",
			paints: [
				[
					"First star",
					"#a8d1ef",
					"I’d leave a pinprick of that blue above the ridge.",
				],
				[
					"Willow",
					"#658264",
					"I like the cool shade it puts around the sunset.",
				],
				["Twilight", "#554b9d", "Let’s keep the sky beside the water."],
			],
		},
		{
			id: "together",
			tab: "Together",
			label: "A visit from Wayfinder",
			image: "feather.webp",
			alt: "Wayfinder and Mirla lean over a blue feather beside a watercolor dish on the pier.",
			name: "Kingfisher blue",
			color: "#2453c4",
			note: "I was trying to mix the blue at the edge of the lake. Wayfinder laid a feather beside my dish. There it was.",
			source:
				"Wayfinder marked a path for the crescent walk. Mirla borrowed one detail from the kingfisher for her painting.",
			boundary:
				"The visit is imagined. The map lookup ended. Wayfinder can’t read this book or your journal. Changing the viewpoint or removing the route clears this page.",
			action: "Inspect the route",
			paints: [
				["Iris", "#8653aa", "I’d let that violet bleed into the blue."],
				[
					"Apricot",
					"#ed893d",
					"That’s the color under Wayfinder’s chin. I’d put them side by side.",
				],
				[
					"Sunset",
					"#e96080",
					"A little of that pink and the water turns violet.",
				],
			],
		},
	];
	const main = document.querySelector("main");
	const album = byId("album");
	const painting = byId("painting");
	const menu = byId("pagesMenu");
	const why = byId("origins");
	const tools = byId("pigments");
	const pick = byId("pick");
	const hidden = new Set();
	const marks = new Map();
	let current = sampleBook ? pages[2] : pages[0];

	// A deterministic, irregular wash of pigment on paper. A second color
	// touches the first without replacing Mirla's original choice.
	function swatch(hex, variant) {
		const paper = document.createElement("canvas");
		paper.width = 320;
		paper.height = 216;
		const ctx = paper.getContext("2d");
		let seed = Number.parseInt(hex.slice(1), 16) + variant;
		const random = () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed / 4294967296;
		};
		ctx.fillStyle = hex;
		ctx.translate(160, 108);
		ctx.rotate(variant ? 0.12 : -0.19);
		for (let wash = 0; wash < 16; wash++) {
			ctx.beginPath();
			const x = (random() - 0.5) * 34;
			const y = (random() - 0.5) * 32;
			const width = 98 + random() * 29;
			const height = 46 + random() * 18;
			for (let i = 0; i < 200; i++) {
				const a = (Math.PI * i) / 100;
				const radius =
					1 +
					Math.sin(5 * a + variant) * 0.045 +
					Math.sin(13 * a) * 0.035 +
					(random() - 0.5) * 0.09;
				ctx.lineTo(
					x + width * radius * Math.cos(a),
					y + height * radius * Math.sin(a),
				);
			}
			ctx.closePath();
			ctx.globalAlpha = 0.115;
			ctx.fill();
		}
		ctx.globalAlpha = 0.58;
		for (let i = 0; i < 18; i++) {
			ctx.beginPath();
			ctx.arc(
				random() * 288 - 144,
				random() * 152 - 76,
				random() * 3,
				0,
				Math.PI * 2,
			);
			ctx.fill();
		}
		const grain = ctx.getImageData(0, 0, 320, 216);
		for (let i = 3; i < grain.data.length; i += 4)
			grain.data[i] *= 0.84 + random() * 0.3;
		ctx.putImageData(grain, 0, 0);
		return paper;
	}
	function allowed(page) {
		if (!hasJournal || !showDome || !landscape.checked) return false;
		if (page.id === "pier") return true;
		if (!habit.paintsVisible()) return false;
		return page.id === "desk" || window.skyJournal.routeRevision !== null;
	}
	function visible(page) {
		return allowed(page) && !hidden.has(page.id);
	}
	function makeButton(name) {
		const button = document.createElement("button");
		button.type = "button";
		button.textContent = name;
		return button;
	}
	function colors(open) {
		tools.hidden = !open;
		pick.hidden = open;
		pick.setAttribute("aria-expanded", String(open));
	}
	function showMark() {
		const mark = marks.get(current.id);
		const samples = byId("samples");
		samples.replaceChildren(swatch(current.color, 0));
		if (mark) samples.append(swatch(mark[1], 1));
		byId("exchange").hidden = !mark;
		byId("exchange").textContent = mark
			? `You chose ${mark[0].toLowerCase()}. ${mark[2]}`
			: "";
		byId("unpick").hidden = !mark;
		pick.querySelector("span").textContent = mark
			? "Change your color"
			: "Add your color";
	}
	function paint() {
		colors(false);
		painting.alt = current.alt;
		painting.src = current.image;
		painting.dataset.sheet = current.id;
		byId("bookName").textContent = "Mirla’s sketchbook";
		byId("pigment").textContent = current.name;
		byId("thought").textContent = current.note;
		byId("originNote").textContent = current.source;
		byId("fiction").textContent = current.boundary;
		byId("inspectSource").textContent = current.action;
		for (const page of pages) {
			page.tabButton.hidden = !visible(page);
			if (page === current) page.tabButton.setAttribute("aria-current", "page");
			else page.tabButton.removeAttribute("aria-current");
		}
		const choices = byId("paints");
		choices.replaceChildren();
		for (const entry of current.paints) {
			const button = makeButton(entry[0]);
			button.style.setProperty("--pigment", entry[1]);
			button.setAttribute(
				"aria-pressed",
				String(marks.get(current.id) === entry),
			);
			button.onclick = () => {
				marks.set(current.id, entry);
				paint();
				pick.focus({ preventScroll: true });
			};
			choices.append(button);
		}
		showMark();
	}
	function sync() {
		// A hidden room or a closed paint box can reopen with its colors intact.
		// A discarded source takes only the colors on its dependent pages.
		if (!hasJournal) marks.clear();
		if (!habit.eligible()) marks.delete("desk");
		if (!habit.eligible() || window.skyJournal.routeRevision === null)
			marks.delete("together");
		if (album.hidden) return;
		if (!visible(current)) current = pages.find(visible);
		if (!current || !inside) {
			close();
			return;
		}
		paint();
	}
	function open() {
		if (!current || !visible(current)) current = pages.find(visible);
		if (!current) {
			// Finish the original request to open the book after restoring a page.
			menu.addEventListener(
				"close",
				() => {
					if (inside && pages.some(visible)) open();
				},
				{ once: true },
			);
			return preferences();
		}
		main.hidden = true;
		album.hidden = false;
		paint();
		window.scrollTo(0, 0);
		if (!initial) byId("returnRoom").focus({ preventScroll: true });
	}
	function close() {
		why.close();
		menu.close();
		album.hidden = true;
		main.hidden = false;
		painting.removeAttribute("src");
		painting.alt = "";
		for (const id of [
			"originNote",
			"fiction",
			"pigment",
			"thought",
			"samples",
			"exchange",
			"paints",
		])
			byId(id).replaceChildren();
		window.scrollTo(0, 0);
		if (!byId("showBook").hidden)
			byId("showBook").focus({ preventScroll: true });
	}
	for (const page of pages) {
		page.tabButton = makeButton(page.tab);
		page.tabButton.onclick = () => {
			current = page;
			paint();
		};
		byId("sheets").append(page.tabButton);
	}
	byId("showBook").onclick = open;
	byId("returnRoom").onclick = close;
	byId("story").onclick = () => why.showModal();
	byId("inspectSource").onclick = () => {
		close();
		if (current.id === "desk") byId("explainHabit").click();
		else {
			byId("openBook").click();
			if (current.id === "together") byId("moonPage").click();
		}
	};
	byId("pageMenu").onclick = preferences;
	function preferences() {
		byId("pageChange").textContent = "";
		const choices = byId("pageChoices");
		choices.replaceChildren();
		for (const page of pages) {
			if (!allowed(page)) continue;
			const label = document.createElement("label");
			const input = document.createElement("input");
			input.type = "checkbox";
			input.checked = !hidden.has(page.id);
			input.onchange = () => {
				if (input.checked) hidden.delete(page.id);
				else hidden.add(page.id);
				if (!pages.some(visible)) {
					hidden.delete(page.id);
					input.checked = true;
					byId("pageChange").textContent =
						"Keep one page open, or close the sketchbook to return to the room.";
					return;
				}
				byId("pageChange").textContent = input.checked
					? "Page restored."
					: "Page hidden.";
				sync();
			};
			label.append(input, page.label);
			choices.append(label);
		}
		menu.showModal();
	}
	pick.onclick = () => {
		colors(true);
		byId("paints").querySelector("button").focus({ preventScroll: true });
	};
	byId("cancelColor").onclick = () => {
		colors(false);
		pick.focus({ preventScroll: true });
	};
	byId("unpick").onclick = () => {
		marks.delete(current.id);
		paint();
		pick.focus({ preventScroll: true });
	};
	document.addEventListener("keydown", (event) => {
		if (album.hidden || why.open || menu.open || event.key !== "Escape") return;
		if (!tools.hidden) byId("cancelColor").click();
		else close();
	});
	let initial = true;
	if (sampleBook) open();
	initial = false;
	return { sync };
})();
