const $ = (selector) => document.querySelector(selector);
const scenes = [...document.querySelectorAll("section")];
const links = [...document.querySelectorAll("nav a")];
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const nav = $("nav");
const clamp = (n) => Math.max(0, Math.min(1, n));
const ease = (n) => clamp(n) ** 2 * (3 - 2 * clamp(n));
const mobile = () =>
	matchMedia(
		"(max-width:720px) and (orientation:portrait), (max-aspect-ratio:4/5)",
	).matches;
let slow = false;
let paused = reduced.matches,
	mesh = false,
	clock = 0,
	last = 0,
	request;
let active = 0,
	position = 0;
const canvas = $("#sea"),
	ctx = canvas.getContext("2d");
const { sin, cos, PI } = Math;
let pointer = 0;
canvas.onpointermove = (event) => {
	pointer = event.clientX / innerWidth - 0.5;
};
canvas.onpointerleave = () => {
	pointer = 0;
};

// The bell is a rippled surface of revolution. Project successive latitude
// rings and use the same moving rim as the root of every trailing strand.
function jelly(t) {
	if (!ctx) return;
	const w = canvas.width,
		h = canvas.height;
	const radius = mobile()
		? Math.min(w * 0.31, h * 0.136)
		: Math.min(w * 0.205, h * 0.28);
	ctx.clearRect(0, 0, w, h);
	ctx.save();
	ctx.translate(w * (mobile() ? 0.5 : 0.697), h * (mobile() ? 0.278 : 0.4));
	ctx.scale(radius, radius);
	ctx.rotate(0.32 + sin(t * 0.48) * 0.09 + pointer * 0.32);
	ctx.translate(0, 0.09 * cos(t * 1.9));
	const pulse = 0.94 + 0.075 * sin(t * 1.9);
	const rim = (a, v) => {
		const r = pulse * sin(v * 1.82) * (1 + 0.045 * cos(a * 14 + t) * v);
		return [
			r * cos(a),
			-0.89 * cos(v * 1.82) +
				0.32 * r * sin(a) +
				v ** 5 * 0.055 * sin(12 * a + t),
		];
	};
	function stroke(points, color, width, fill) {
		ctx.beginPath();
		for (const [x, y] of points) ctx.lineTo(x, y);
		if (fill) {
			ctx.fillStyle = fill;
			ctx.fill();
		}
		ctx.lineWidth = width;
		ctx.strokeStyle = color;
		ctx.stroke();
	}
	ctx.globalCompositeOperation = "lighter";
	if (!mesh) {
		const glow = ctx.createRadialGradient(0, -0.26, 0, 0, -0.26, 1.65);
		glow.addColorStop(0, "#ff82585c");
		glow.addColorStop(0.55, "#4cd3ff31");
		glow.addColorStop(1, "#4575fa00");
		ctx.fillStyle = glow;
		ctx.fillRect(-2, -2, 4, 4);
	}
	for (let j = 0; j < 76; j++) {
		const a = j * 2.4,
			[x, y] = rim(a, 1),
			pts = [];
		const lace = j < 34;
		for (let k = 0; k <= 76; k++) {
			const v = k / 76;
			const r = lace ? 0.38 : 1;
			pts.push([
				x * r * (1 - 0.48 * v) +
					v * 0.23 * sin(6 * v - t) +
					0.06 * sin(10 * v - t + a) +
					(lace ? 0.045 * sin(52 * v + a + t) : 0),
				y * r + v * (1.75 + 0.76 * cos(a * 7)),
			]);
		}
		stroke(
			pts,
			mesh ? "#96ecfa55" : lace ? "#ffae745a" : "#a5edff77",
			lace && !mesh ? 0.011 : 0.003,
		);
	}
	for (let k = 0; k <= 60; k += mesh ? 4 : 1) {
		const pts = [];
		for (let j = 0; j <= 120; j++) pts.push(rim((j * PI) / 60, k / 60));
		stroke(
			pts,
			mesh ? "#ace8fca6" : k === 60 ? "#ffefba" : "#afe6ff30",
			k === 60 ? 0.012 : 0.003,
			mesh ? null : "#68d6ff05",
		);
	}
	for (let j = 0; j < 144; j += mesh ? 4 : 1) {
		const pts = [];
		for (let k = 0; k <= 35; k++) pts.push(rim((j * PI) / 72, k / 35));
		stroke(
			pts,
			mesh ? "#bcfdff88" : j % 9 ? "#97e0f729" : "#fff0b56b",
			j % 9 ? 0.002 : 0.008,
		);
	}
	ctx.restore();
	for (let i = 0; i < 140; i++) {
		ctx.fillStyle = `rgba(190,245,255,${0.28 + 0.22 * sin(t + i)})`;
		ctx.beginPath();
		ctx.arc(
			w * (0.5 + 0.5 * sin(489 * i)),
			h * ((i * 0.618 + 5 - ((t * 0.012) % 1)) % 1),
			1 + (i % 3) * 0.6,
			0,
			PI * 2,
		);
		ctx.fill();
	}
}
function animate(now) {
	request = 0;
	if (last) clock += Math.min(50, now - last) * (slow ? 0.00022 : 0.001);
	last = now;
	jelly(clock);
	if (!paused && position > 0.14 && position < 1.86 && ctx)
		request = requestAnimationFrame(animate);
	else last = 0;
}
function motion() {
	$("#motion").textContent = paused ? "▶" : "Ⅱ";
	$("#motion").setAttribute(
		"aria-label",
		paused ? "Play motion" : "Pause motion",
	);
	if (!request) animate(performance.now());
}
$("#motion").onclick = () => {
	paused = !paused;
	motion();
	layout();
};
reduced.onchange = () => {
	paused = reduced.matches;
	motion();
	layout();
};
$("#mesh").onclick = () => {
	mesh = !mesh;
	$("#mesh").setAttribute("aria-pressed", mesh);
	$("#mesh").textContent = mesh ? "Restore the light" : "Reveal mesh";
	$("#frame").textContent = mesh ? "Wireframe" : "Moon jelly";
	jelly(clock);
};
$("#speed").onclick = () => {
	slow = !slow;
	$("#speed").setAttribute("aria-pressed", slow);
	$("#speed").textContent = slow ? "Full speed" : "Slow motion";
	if (paused) {
		paused = false;
		motion();
	}
};
if (!ctx) {
	$("#speed").hidden = true;
	$("#mesh").hidden = true;
	$("#frame").textContent = "Canvas unavailable";
}

function tide() {
	const m = Number($("#time").value),
		phase = ((m - 202) * PI) / 372;
	const height = Number((1.2 + 0.95 * cos(phase)).toFixed(2));
	const time = [Math.floor(m / 60), m % 60]
		.map((n) => String(n).padStart(2, "0"))
		.join(":");
	$("#reading").value =
		`${time}  ·  ${height.toFixed(2)} m  ·  ${height >= 1.2 ? "Closed" : "Open"}`;
	$("#time").setAttribute("aria-valuetext", $("#reading").value);
	$("#sun").setAttribute("cx", 110 + (m / 1440) * 380);
	$("#sun").setAttribute("cy", 235 + 115 * cos((m * PI) / 720));
	$("#waves").innerHTML = Array.from({ length: 20 }, (_, i) => {
		const level = 300 + (1.2 - height) * 78 + i * 11;
		const path = Array.from(
			{ length: 121 },
			(_, j) =>
				`${j * 5},${level + 4 * sin(j * 0.3 + i + phase) + 2 * sin(j * 0.6 - i)}`,
		).join(" ");
		return `<polygon points="${path} 600,600 0,600" fill="#154957" stroke="#f3e4b0" stroke-width="1.5"/>`;
	}).join("");
}
$("#boundary").onclick = () => {
	$("#time").value = 760;
	tide();
	$("#time").focus({ preventScroll: true });
};
$("#time").oninput = tide;
tide();

let closed = false;
function dispatch() {
	$("#plan").innerHTML = closed
		? "<p>One agent found a berth at East Quay. Another moved the truck pickup to 14:30. Mirla saved both changes as a draft.</p><strong>The detour adds $80. Your limit is $50. Booking is on hold.</strong><br>"
		: "<p>While you’re away, Mirla has two agents check berths and truck schedules. Both agree on North Pier at noon.</p><strong>Extra spending allowed &nbsp; $50</strong><br>";
	$("#change").textContent = closed ? "Reopen North Pier" : "Close North Pier";
	$("#old").style.opacity = closed ? 0.6 : 0;
	$("#port").setAttribute("cx", closed ? 738 : 855);
	$("#port").setAttribute("cy", closed ? 344 : 167);
	$(".pin").textContent = closed ? "East Quay" : "North Pier";
	$(".pin").classList.toggle("east", closed);
	const line = $("#route");
	line.setAttribute(
		"d",
		closed ? "M493 356 Q556 440 620 350 T738 344" : $("#old").getAttribute("d"),
	);
	if (!paused)
		line.animate([{ strokeDashoffset: 96 }, { strokeDashoffset: 0 }], {
			duration: 850,
			easing: "ease-out",
		});
}
$("#change").onclick = () => {
	closed = !closed;
	dispatch();
};
dispatch();

function layout() {
	const h = $("main").offsetHeight;
	position = 3 * clamp(scrollY / (document.body.offsetHeight - h));
	active = Math.round(position);
	const still = paused || reduced.matches;
	const p = still
		? active
		: Math.floor(position) + ease(((position % 1) - 0.19) / 0.62);
	nav.style.top = `${18 + (h * (mobile() ? 0.37 : 0.515) - 18) * (1 - ease((p - 0.24) * 2.35))}px`;
	scenes.forEach((scene, i) => {
		const d = p - i,
			entry = ease((d + 0.84) / 0.65);
		scene.style.visibility = Math.abs(d) < 0.88 ? "visible" : "hidden";
		scene.inert = i !== active;
		scene.style.opacity = 1 - ease((d - 0.33) / 0.53);
		if (i === 1) scene.style.clipPath = `circle(${entry * 110}vmax at 50% 78%)`;
		if (i === 2) scene.style.transform = `translateY(${(1 - entry) * 100}%)`;
		if (i === 3)
			scene.style.clipPath = `ellipse(${entry * 120}% ${entry * 110}% at 70% 45%)`;
		const copy = scene.querySelector(".copy,.intro");
		copy.style.opacity = 1 - ease((Math.abs(d) - 0.22) / (!i ? 0.08 : 0.33));
		copy.style.translate = `0 ${-d * 90}px`;
		if (i === active) links[i].setAttribute("aria-current", "location");
		else links[i].removeAttribute("aria-current");
	});
	$(".coast").style.transform = `scale(${1 + ease(p) * 1.1})`;
	$(".map").style.transform = `scale(${1 + ease(3 - p) * 0.4})`;
	if (!request && position > 0.14 && position < 1.86)
		animate(performance.now());
}
function resize() {
	const scale = Math.min(devicePixelRatio, 1.5);
	canvas.width = canvas.clientWidth * scale;
	canvas.height = canvas.clientHeight * scale;
	jelly(clock);
	layout();
}
function jump(id) {
	const i = scenes.findIndex((scene) => `#${scene.id}` === id);
	if (i < 0) return;
	scrollTo(0, (($("body").offsetHeight - $("main").offsetHeight) * i) / 3);
	layout();
}
document.querySelectorAll('a[href^="#"]').forEach((a) => {
	a.onclick = (e) => {
		e.preventDefault();
		history.pushState(null, "", a.hash);
		jump(a.hash);
		if (!paused && !reduced.matches)
			scenes[active].animate([{ opacity: 0.45 }, { opacity: 1 }], {
				duration: 420,
			});
		links[active].focus({ preventScroll: true });
	};
});
addEventListener("popstate", () => jump(location.hash || "#home"));
addEventListener("resize", resize);
addEventListener("scroll", layout, { passive: true });
resize();
motion();
if (location.hash) jump(location.hash);
