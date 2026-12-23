import "./sculpture.js";
import { save } from "./save.js";

const get = (id) => document.getElementById(id);
function sonar() {
	const grid = document.querySelector("#grid");
	const echo = document.querySelector("#echo");
	const cells = [];
	let target, remaining;
	function reset() {
		target = Math.floor(Math.random() * 49);
		remaining = 6;
		for (const [i, cell] of cells.entries()) {
			cell.textContent = "";
			cell.setAttribute(
				"aria-label",
				`Row ${1 + Math.floor(i / 7)}, column ${1 + (i % 7)}`,
			);
			delete cell.dataset.used;
			delete cell.dataset.found;
			cell.tabIndex = i === 24 ? 0 : -1;
		}
		echo.textContent = "Choose a square to ping.";
	}
	function ping(i) {
		const cell = cells[i];
		if (!remaining || cell.dataset.used) return;
		const distance = Math.hypot(
			(i % 7) - (target % 7),
			Math.floor(i / 7) - Math.floor(target / 7),
		).toFixed(1);
		cell.dataset.used = "true";
		cell.textContent = distance;
		cell.setAttribute(
			"aria-label",
			`${cell.getAttribute("aria-label")}, distance ${distance}`,
		);
		remaining--;
		echo.textContent = `Echo at ${distance} squares · ${remaining} left`;
		if (i !== target && remaining) return;
		cells[target].dataset.found = "true";
		cells[target].textContent = "✦";
		cells[target].setAttribute("aria-label", "Beacon found");
		echo.textContent =
			i === target
				? `Signal found on ping ${6 - remaining}.`
				: "Out of pings. The star marks the beacon.";
		remaining = 0;
	}
	for (let i = 0; i < 49; i++) {
		const cell = document.createElement("button");
		cell.type = "button";
		cell.onclick = () => ping(i);
		cell.onfocus = () => {
			for (const c of cells) c.tabIndex = c === cell ? 0 : -1;
		};
		cell.onkeydown = (e) => {
			const offset = {
				ArrowUp: -7,
				ArrowDown: 7,
				ArrowLeft: -1,
				ArrowRight: 1,
			}[e.key];
			if (!offset) return;
			e.preventDefault();
			cells[i + offset]?.focus();
		};
		grid.append(cell);
		cells.push(cell);
	}
	document.querySelector("#reset").onclick = reset;
	reset();
}
sonar();
get("source").onclick = async () => {
	try {
		const response = await fetch("renders/abyss.webp");
		if (!response.ok) throw Error();
		const blob = await response.blob();
		const image = await new Promise((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve(reader.result);
			reader.onerror = reject;
			reader.readAsDataURL(blob);
		});
		const sheet = document.querySelector('link[href="work.css"]').sheet;
		const rules = Array.from(sheet.cssRules)
			.filter((r) => /^#(grid|echo|sonar)/.test(r.selectorText))
			.map((r) => r.cssText)
			.join("\n");
		save(
			"lost-signal.html",
			"text/html",
			`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lost signal</title><style>body{background:linear-gradient(#02162377,#031623ba),url(${image}) center/cover fixed;color:white;text-align:center;font:16px system-ui;--font-mono:monospace}button{color:inherit}#reset{background:#062532;padding:12px 24px;border:1px solid;border-radius:32px}${rules}</style><h1>Find the lost signal</h1><p>Six pings. Each echo gives the distance to the beacon in squares.</p><div id="sonar"><div id="grid" role="group" aria-label="Sonar grid"></div><p id="echo" role="status"></p></div><button id="reset">New game</button><script>(${sonar})()</script></html>`,
		);
	} catch {
		get("gameError").textContent =
			"Couldn’t save the game. Check your connection and retry.";
	}
};

// Synthetic route survey. Water at or above a path's lowest point closes it.
const routes = [
	{
		name: "Canal steps",
		minutes: 7,
		low: 8,
		steps: true,
		path: "M56 215 Q200 175 313 201 T526 215",
		y: 178,
	},
	{
		name: "Garden walk",
		minutes: 12,
		low: 14,
		steps: false,
		path: "M56 215 Q162 40 288 86 T526 215",
		y: 57,
	},
	{
		name: "Ridge road",
		minutes: 18,
		low: 21,
		steps: false,
		path: "M56 215 Q108 371 280 317 T526 215",
		y: 357,
	},
];
const map = get("map");
let contours = "";
for (let i = 0; i < 29; i++) {
	const x = i * 8;
	contours += `<path d="M${x} 0 q-80 75 8 145 t-10 255 M${580 - x} 0 q85 96 -6 164 t-18 236" fill="none" stroke="#3c756c" opacity=".19"/>`;
}
function study() {
	const water = get("tide").valueAsNumber;
	const accessible = get("access").ariaPressed === "true";
	get("height").textContent = `${(water / 10).toFixed(1)} m`;
	const chosen = routes.find((r) => r.low > water && (!accessible || !r.steps));
	const message = chosen
		? `${chosen.name} is the fastest open route. Allow ${chosen.minutes} minutes.`
		: "All three paths are flooded. Should we move the meeting inland?";
	if (get("decision").textContent !== message)
		get("decision").textContent = message;
	const report = [
		"Tidal City · fictional study only",
		`Water level ${water / 10} m · ${accessible ? "step-free only" : "all paths"}`,
		message,
	];
	map.innerHTML =
		contours +
		`<path d="M273 0 Q177 120 290 200 T304 400" fill="none" stroke="#329baf" opacity=".25" stroke-width="${46 + water * 3}"/>` +
		routes
			.map((r) => {
				const state =
					water >= r.low
						? "flooded"
						: accessible && r.steps
							? "stairs"
							: "open";
				const active = r === chosen;
				report.push(
					`${r.name} · ${r.minutes} min · low point ${r.low / 10} m · ${r.steps ? "stairs" : "step-free"} · ${state === "stairs" ? "excluded" : state}`,
				);
				const ink = active
					? "#a64517"
					: state === "open"
						? "#175652"
						: "#7c5652";
				return `<path d="${r.path}" stroke="${ink}" stroke-width="${active ? 5 : 2}" stroke-dasharray="${state === "open" ? "none" : "6 7"}" fill="none"/><text x="290" y="${r.y}" fill="${ink}">${r.name} · ${state === "open" ? `${r.minutes} min` : state}</text>`;
			})
			.join("") +
		`<g fill="#122d31"><circle cx="56" cy="215" r="8"/><circle cx="526" cy="215" r="8"/><text x="49" y="188">Market</text><text x="538" y="188">Pier</text></g>`;
	get("report").onclick = () =>
		save("tide-study.txt", "text/plain", report.join("\n\n"));
}
get("access").onclick = () => {
	get("access").ariaPressed = String(get("access").ariaPressed !== "true");
	study();
};
let cycle;
function stop() {
	clearInterval(cycle);
	cycle = undefined;
	get("watch").textContent = "Run tide cycle";
}
get("watch").onclick = () => {
	if (cycle) {
		stop();
		return;
	}
	const slider = get("tide");
	if (slider.valueAsNumber >= 21) slider.value = 0;
	get("watch").textContent = "Pause tide";
	study();
	cycle = setInterval(() => {
		slider.stepUp();
		study();
		if (slider.valueAsNumber >= 21) stop();
	}, 440);
};
get("tide").oninput = () => {
	stop();
	study();
};
for (const link of document.querySelectorAll('a[href="#business"]')) {
	link.onclick = () => {
		get("business").open = true;
	};
}
study();
