const $ = (s) => document.querySelector(s);
const sections = [...document.querySelectorAll("section")];
const links = [...document.querySelectorAll("nav a")];
const canvas = $("canvas"),
	ctx = canvas.getContext("2d");
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const portrait = matchMedia(
	"(max-aspect-ratio:4/5), (max-width:740px) and (orientation:portrait)",
);
const { sin, cos, PI, floor } = Math;
const clamp = (x) => Math.min(1, Math.max(0, x));
function smooth(x) {
	const u = clamp(x);
	return u * u * (3 - 2 * u);
}
function mix(a, b, u) {
	return a + (b - a) * u;
}

// Only decorative light is eligible. The percentages and names are fictional.
const districts = [
	"Stadium",
	"Market",
	"Old Town",
	"Docks",
	"Arcade",
	"Theatre",
	"Palace",
	"Gardens",
	"Tower",
	"University",
	"Station",
	"Museum",
];
const weights = [23, 14, 12, 11, 9, 8, 6, 5, 4, 3, 3, 2];
function solve(stadiumAvailable, keepMarket = false) {
	let best;
	for (let mask = 0; mask < 2 ** districts.length; mask++) {
		if (keepMarket && mask & 2) continue;
		if (!stadiumAvailable && mask & 1) continue;
		const selected = districts.filter((_, i) => mask & (1 << i));
		const cut = weights.reduce(
			(sum, n, i) => sum + (mask & (1 << i) ? n : 0),
			0,
		);
		if (cut < 60) continue;
		if (
			!best ||
			selected.length < best.selected.length ||
			(selected.length === best.selected.length && cut > best.cut)
		)
			best = { mask, selected, cut };
	}
	return best;
}
const original = solve(true);
let revised = solve(false);
let allOn = false,
	keepMarket = false,
	before = false,
	paused = reduced.matches;
let w,
	h,
	mobile,
	progress = 0,
	chapter = 0,
	time = 0,
	last = 0,
	frame = 0,
	tilt = 0;
function describe() {
	const report = (plan) =>
		`<strong>${plan.selected.length} districts · ${plan.cut}% less glow</strong>${plan.selected.join(" · ")}`;
	$("#model .result").innerHTML = allOn
		? "<strong>All lights on · 0% reduction</strong>Decorative lights at full brightness."
		: report(original);
	$("#change .result").innerHTML = report(revised);
	$("#compare").textContent = allOn ? "Apply the plan" : "Show all lights";
	$("#restore").textContent = keepMarket
		? "Allow market dimming"
		: "Keep the market lit too";
	$("#before").textContent = before
		? "Reveal the stars"
		: "See the city before";
	$("#outcome").textContent = before
		? "The original skyline, with every district lit."
		: `${revised.selected.length} districts. One moonless hour. Mirla has drafted a letter to each district. You decide whether to send them.`;
	$("#pause").textContent = paused ? "▶" : "Ⅱ";
	$("#pause").setAttribute(
		"aria-label",
		paused ? "Play motion" : "Pause motion",
	);
	layout();
}
$("#compare").onclick = () => {
	allOn = !allOn;
	describe();
};
$("#restore").onclick = () => {
	keepMarket = !keepMarket;
	revised = solve(false, keepMarket);
	describe();
};
$("#before").onclick = () => {
	$("#galaxy").classList.toggle("compare", !paused);
	before = !before;
	describe();
};
$("#pause").onclick = () => {
	paused = !paused;
	describe();
};
reduced.onchange = () => {
	paused = reduced.matches;
	describe();
};

let seed = 143;
function random() {
	seed = (seed * 16807) % 2147483647;
	return seed / 2147483647;
}
const tau = 2 * PI;
// Each light has an address, a position on the celestial sphere and a
// projected building. It keeps its identity along the whole scroll path.
const lights = Array.from({ length: 8400 }, (_, i) => {
	const a = random() * tau,
		z = 2 * random() - 1,
		r = Math.sqrt(1 - z * z);
	const id = i % 12;
	const x = (id % 4) - 1.5 + (floor(random() * 12) - 5.5) / 13;
	const y = floor(id / 4) - 1 + (floor(random() * 12) - 5.5) / 13;
	const height =
		(0.05 + 0.3 * (0.5 + 0.5 * sin(x * 39 + y * 75)) ** 5) *
		(1 - Math.abs(x) * 0.24);
	const side = x < 0 ? -1 : 1;
	return {
		id,
		a,
		z,
		r,
		x: x + side * 0.16 + 0.18 * sin(3 * y) + 0.045 * random(),
		y: y + 0.04 * random(),
		height: random() * height,
		origin: random(),
		level: random(),
		phase: random() * tau,
	};
});
function label(text, x, y, color) {
	ctx.font = `${mobile ? 11 : 14}px Geist, sans-serif`;
	ctx.textAlign = "center";
	ctx.fillStyle = "#040c21cf";
	const width = ctx.measureText(text).width + 20;
	ctx.beginPath();
	ctx.roundRect(x - width / 2, y - 15, width, 25, 13);
	ctx.fill();
	ctx.fillStyle = color;
	ctx.fillText(text, x, y + 2);
}
function draw() {
	if (!ctx) return;
	ctx.clearRect(0, 0, w, h);
	const enter = smooth((progress - 0.08) / 0.85),
		map = smooth((progress - 1.13) / 0.74),
		exit = smooth((progress - 3.15) / 0.8);
	const cx = w * (mobile ? 0.5 : 0.7),
		cy = h * (mobile ? 0.26 : 0.477);
	const radius = mobile
		? Math.min(w * 0.34, h * 0.144)
		: Math.min(w * 0.207, h * 0.32);
	const spin = 0.105 * time + tilt * 0.28 + progress * 0.55;
	const model = progress > 2.5 ? revised : original;
	const dim = progress > 2.5 || !allOn;
	const size = radius * (1 + 0.6 * sin(enter * PI) + 0.85 * sin(exit * PI));
	const turn = smooth(progress - 2);
	const project = (x, y, z) => [
		cx + size * (mobile ? 0.78 : 0.73) * (x * 0.62 - y * (0.26 - turn * 0.39)),
		cy + size * (x * (0.145 - turn * 0.225) + y * 0.4 - z),
	];
	if (enter > 0 && exit < 1) {
		const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, size * 1.68);
		glow.addColorStop(0, "#19499888");
		glow.addColorStop(0.65, "#12367750");
		glow.addColorStop(1, "#04122d00");
		ctx.globalAlpha = enter * (1 - exit);
		ctx.fillStyle = glow;
		ctx.fillRect(0, 0, w, h);
		ctx.save();
		ctx.translate(cx, cy);
		ctx.globalAlpha = enter * (1 - map);
		for (let i = 0; i < 3; i++) {
			const angle = (i * PI) / 3 - 0.32;
			ctx.strokeStyle = ["#ffda95ad", "#7bbdffb3", "#cbb3ffad"][i];
			ctx.lineWidth = 1;
			ctx.beginPath();
			ctx.ellipse(0, 0, size * 1.29, size * 0.43, angle, 0, tau);
			ctx.stroke();
			const a = time * 0.48 + i * 3.3,
				dx = size * 1.29 * cos(a),
				dy = size * 0.43 * sin(a);
			ctx.fillStyle = "#fff8cd";
			ctx.shadowColor = "#ffeabc";
			ctx.shadowBlur = 14;
			ctx.beginPath();
			ctx.arc(
				dx * cos(angle) - dy * sin(angle),
				dx * sin(angle) + dy * cos(angle),
				3.4,
				0,
				tau,
			);
			ctx.fill();
			ctx.shadowBlur = 0;
		}
		for (let j = 0; j < 180; j++) {
			const a = (tau * j) / 180;
			const length = j % 15 === 0 ? 1.12 : 1.075;
			ctx.strokeStyle = j % 15 === 0 ? "#f7d4a690" : "#8fc6ff60";
			ctx.beginPath();
			ctx.moveTo(size * 1.05 * cos(a), size * 1.05 * sin(a));
			ctx.lineTo(size * length * cos(a), size * length * sin(a));
			ctx.stroke();
		}
		ctx.restore();
		ctx.globalAlpha = map * (1 - exit);
		// The river and its crossings remain illuminated between the districts.
		ctx.save();
		ctx.shadowBlur = 9;
		ctx.shadowColor = "#66d6ff";
		for (const bank of [-1, 1]) {
			ctx.strokeStyle = "#78cbed";
			ctx.lineWidth = 1.4;
			ctx.beginPath();
			for (let i = 0; i <= 100; i++) {
				const y = i * 0.03 - 1.5;
				ctx.lineTo(...project(bank * 0.12 + 0.18 * sin(y * 3), y, 0));
			}
			ctx.stroke();
		}
		ctx.strokeStyle = "#ffe5aa";
		for (const y of [-1, -0.5, 0.1, 0.85, 1.24]) {
			ctx.beginPath();
			for (let j = 0; j <= 20; j++)
				ctx.lineTo(
					...project(
						0.18 * sin(3 * y) + j * 0.017 - 0.17,
						y,
						0.04 * sin((j * PI) / 20),
					),
				);
			ctx.stroke();
		}
		ctx.restore();
		for (let i = 0; i < 12; i++) {
			const x = (i % 4) - 1.5,
				y = floor(i / 4) - 1;
			const off = dim && model.mask & (1 << i);
			ctx.beginPath();
			for (const [dx, dy] of [
				[-0.47, -0.47],
				[0.47, -0.47],
				[0.47, 0.47],
				[-0.47, 0.47],
			]) {
				ctx.lineTo(
					...project(
						x + dx + Math.sign(x) * 0.16 + 0.18 * sin(3 * (y + dy)),
						y + dy,
						0,
					),
				);
			}
			ctx.closePath();
			ctx.strokeStyle = off ? "#84ccff70" : "#ffcf784a";
			ctx.stroke();
			ctx.fillStyle = off ? "#4374cd28" : "#ff9f3012";
			ctx.fill();
		}
	}
	ctx.globalAlpha = 1;
	const limit = enter === 0 || exit === 1 ? 450 : mobile ? 4400 : lights.length;
	for (let i = 0; i < limit; i++) {
		const p = lights[i],
			angle = p.a + spin,
			depth = p.r * sin(angle);
		const twinkle = 0.65 + 0.35 * sin(p.phase + time * 1.3);
		const startX = p.origin * w,
			startY = h * (0.63 + p.level * 0.36);
		const endX = p.origin * w,
			endY = h * p.level * 0.52;
		const [mapX, mapY] = project(p.x, p.y, p.height);
		const globeX = cx + size * p.r * cos(angle),
			globeY = cy + size * p.z;
		const px = mix(mix(startX, mix(globeX, mapX, map), enter), endX, exit);
		const py = mix(mix(startY, mix(globeY, mapY, map), enter), endY, exit);
		const off = map > 0.5 && dim && model.mask & (1 << p.id);
		const bright = i % 23 === 0;
		ctx.fillStyle =
			exit > 0.45
				? "#fff9db"
				: off
					? "#81baff"
					: map > 0.5 || enter < 0.6
						? "#ffd187"
						: bright
							? "#ffdf9d"
							: "#b4dbff";
		const alpha = off ? 0.24 : map > 0.5 ? 0.98 : 0.64 + depth * 0.35;
		ctx.globalAlpha =
			twinkle * (i >= 450 ? enter * (1 - exit) : 1) * mix(alpha, 0.75, exit);
		const dot = (bright ? 2.3 : 1.35) * (mobile ? 0.84 : 1.1);
		ctx.fillRect(px, py, dot, dot);
		if (bright && !off) {
			ctx.globalAlpha *= 0.15;
			ctx.fillRect(px - dot, py - dot, 3 * dot, 3 * dot);
		}
	}
	if (progress > 0.83 && progress < 1.35) {
		ctx.globalAlpha = clamp(smooth((progress - 0.83) / 0.15) * (1 - map * 2));
		label("Light survey", cx - size * 0.94, cy - size * 0.55, "#ffd597");
		label("Lunar calendar", cx + size * 0.81, cy - size * 0.8, "#aad9ff");
		label("Street lighting", cx + size * 0.35, cy + size * 0.96, "#d9c7ff");
	}
	if (map > 0.75 && exit < 0.35) {
		ctx.globalAlpha = clamp((map - 0.75) * 4) * (1 - exit);
		for (const id of [0, 3, 5, 9]) {
			const x = (id % 4) - 1.5,
				y = floor(id / 4) - 1;
			const off = dim && model.mask & (1 << id);
			label(
				districts[id] + (off ? " ↓" : " •"),
				...project(x + Math.sign(x) * 0.16, y, 0.22),
				off ? "#94ccff" : "#ffd48b",
			);
		}
	}
	ctx.globalAlpha = 1;
}
function tick(now) {
	frame = 0;
	if (last && !paused) time += Math.min(45, now - last) / 1000;
	last = now;
	draw();
	if (!paused && ctx) frame = requestAnimationFrame(tick);
}
function layout() {
	const value = 4 * clamp(scrollY / (document.body.offsetHeight - h));
	chapter = Math.round(value);
	progress =
		paused || reduced.matches
			? chapter
			: floor(value) + smooth(((value % 1) - 0.11) / 0.78);
	if (chapter !== 4) $("#galaxy").classList.remove("compare");
	const enter = smooth(progress),
		exit = smooth(progress - 3);
	$(".world").style.opacity = 1 - enter + exit;
	$(".world").style.transform = `scale(${1 + 0.42 * (enter - exit)})`;
	$("#galaxy").style.opacity = before ? 0 : exit;
	sections.forEach((node, i) => {
		const d = progress - i;
		node.style.opacity = 1 - smooth((Math.abs(d) - 0.19) / 0.34);
		node.style.visibility = Math.abs(d) < 0.53 ? "visible" : "hidden";
		node.style.transform = `translateY(${-d * 65}px)`;
		node.inert = chapter !== i;
		if (i === chapter) links[i].setAttribute("aria-current", "location");
		else links[i].removeAttribute("aria-current");
	});
	$("#count").textContent = `0${chapter + 1} / 05`;
	$("#next").href = links[(chapter + 1) % 5].hash;
	$("#next").innerHTML = [
		"Follow the idea ↓",
		"Run the model ↓",
		"Change the plan ↓",
		"See the night ↓",
		"Start again ↑",
	][chapter];
	$(".readout").textContent =
		ctx && [2, 3].includes(chapter) ? "Blue · dimmed    /    Gold · lit" : "";
	$(".readout").style.opacity = 1 - smooth(Math.abs(chapter - progress) * 2);
	if (!frame) frame = requestAnimationFrame(tick);
}
function resize() {
	w = canvas.clientWidth;
	h = canvas.clientHeight;
	mobile = portrait.matches;
	const scale = Math.min(devicePixelRatio, 1.5);
	canvas.width = w * scale;
	canvas.height = h * scale;
	ctx?.setTransform(scale, 0, 0, scale, 0, 0);
	layout();
}
function go(hash) {
	if (hash.startsWith("#") && !hash.startsWith("#/"))
		hash = hash.replace("#", "#/");
	const index = links.findIndex((a) => a.hash === hash);
	if (index < 0) return;
	const y = (index * (document.body.offsetHeight - h)) / 4;
	scrollTo({
		top: y,
		behavior: paused || reduced.matches ? "instant" : "smooth",
	});
}
for (const anchor of document.links) {
	anchor.onclick = (e) => {
		e.preventDefault();
		history.pushState(null, "", anchor.hash);
		go(anchor.hash);
	};
}
addEventListener("pointermove", (e) => {
	tilt = e.clientX / w - 0.5;
});
addEventListener("resize", resize);
addEventListener("scroll", layout, { passive: true });
addEventListener("popstate", () => go(location.hash || "#/start"));
resize();
describe();
if (location.hash)
	addEventListener("load", () =>
		requestAnimationFrame(() => go(location.hash)),
	);

$("#inspect").onclick = () => {
	$("#limits").textContent = keepMarket
		? "The stadium and market stay lit."
		: "The stadium stays lit.";
	$("#letters").replaceChildren();
	for (const name of revised.selected) {
		const button = document.createElement("button");
		button.type = "button";
		button.textContent = name;
		button.onclick = () => {
			for (const other of $("#letters").children)
				other.setAttribute("aria-pressed", other === button);
			$(".letter").textContent =
				`Dear ${name} team, would you join our citywide stargazing night? Please dim decorative lights from 23:00 to midnight on the next new moon, leaving all essential lighting untouched. Please confirm which fixtures you can include.`;
		};
		$("#letters").append(button);
	}
	$("#letters").firstElementChild.click();
	$("#schedule").textContent = revised.selected
		.map((name) => `${name} ${weights[districts.indexOf(name)]}%`)
		.join("  ·  ");
	$("#note").textContent =
		`Total modeled reduction: ${revised.cut}% of decorative glow. These fictional estimates illustrate the plan. They cannot predict visibility.`;
	$("dialog").showModal();
};
