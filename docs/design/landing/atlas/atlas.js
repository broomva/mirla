const $ = (s) => document.querySelector(s);
const scenes = [...document.querySelectorAll("section")];
const links = [...document.querySelectorAll("nav a")];
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const portrait = matchMedia("(max-aspect-ratio:1/1)");
const canvas = $("#art"),
	ctx = canvas.getContext("2d");
const clamp = (x) => Math.max(0, Math.min(1, x));
function ease(x) {
	const u = clamp(x);
	return u * u * (3 - 2 * u);
}
let paused = reduced.matches,
	chapter = 0,
	p = 0,
	w,
	h,
	phone,
	t = 0,
	last = 0,
	frame = 0;
let film = false,
	shot = 0,
	compared = false,
	agentCount = 3,
	running = false,
	done = 0,
	elapsed = 0;
let place = 0,
	allowed = false,
	seasonTouched = false;
const tasks = [
	{
		name: "Docks",
		work: "A late shipment puts 24 orders at risk. Mirla finds an express sailing for $85 and drafts a revised dispatch list.",
		item: "The express sailing",
		price: 85,
	},
	{
		name: "Theatre",
		work: "The premiere sold out. Mirla matches 18 people on the waiting list to a second screening and finds a $120 room.",
		item: "The screening room",
		price: 120,
	},
	{
		name: "Glasshouse",
		work: "The nursery has 12 pots left for 40 seedlings. Mirla prepares an order for the missing 28 at $2 each.",
		item: "The pot order",
		price: 56,
	},
];
function operations() {
	const job = tasks[place];
	$("#work").textContent = job.work;
	for (const group of [".places", ".pins"]) {
		Array.from($(group).children).forEach((button, i) => {
			button.setAttribute("aria-pressed", i === place);
		});
	}
	const price = job.price,
		cap = Number($("#budget").value);
	$("#decision").textContent =
		`${job.item} costs $${price}. You set the spending limit and decide whether Mirla can place the order.`;
	$("#cap").textContent = `Spending limit  ·  $${cap}`;
	$("#verdict").textContent =
		price > cap
			? `On hold. This exceeds your limit by $${price - cap}.`
			: allowed
				? "Within budget and authorized in this example. Nothing was purchased."
				: "Within budget. Waiting for your permission.";
	$("#grant").textContent = allowed
		? "Withdraw permission"
		: "Allow this purchase";
	$("#grant").setAttribute("aria-pressed", allowed);
}
for (const group of [".places", ".pins"]) {
	Array.from($(group).children).forEach((button, i) => {
		button.onclick = () => {
			if (place !== i) allowed = false;
			place = i;
			operations();
		};
	});
}
$("#budget").oninput = operations;
$("#grant").onclick = () => {
	allowed = !allowed;
	operations();
};
operations();
function journal(day) {
	$("#season").value = day;
	$("#date").textContent = new Date(
		Date.UTC(2026, 0, 1 + day),
	).toLocaleDateString("en-GB", {
		day: "numeric",
		month: "long",
		timeZone: "UTC",
	});
	$(".spring").style.opacity = ease((day - 46) / 32);
	$("#journal").textContent =
		day >= 76
			? "18 March · East orchard in bloom, nine days ahead of the 27 March forecast. Mirla flags it for you."
			: day > 45
				? "New buds recorded. The forecast still says 27 March. No interruption."
				: "Mirla saves the 27 March forecast and your seven-day rule. No interruption.";
}
$("#season").oninput = () => {
	seasonTouched = true;
	journal(Number($("#season").value));
	schedule();
};
function research() {
	$("#finding").textContent = compared
		? "The trees are different varieties. The dates alone can’t tell us why they bloomed nine days apart."
		: "East bloomed on 18 March. West followed nine days later.";
	$("#source").textContent = compared
		? "Return to the field notes"
		: "Check the planting records";
	schedule();
}
$("#source").onclick = () => {
	compared = !compared;
	research();
};
research();
function team() {
	const rounds = Math.ceil(6 / agentCount);
	$("#team").textContent =
		`${agentCount} agent${agentCount > 1 ? "s" : ""}  ·  ${rounds} round${rounds === 1 ? "" : "s"}`;
	$("#status").textContent = !ctx
		? "Animation unavailable"
		: done === 6
			? ""
			: `${done} of 6 shots`;
	$("#watch").hidden = done !== 6;
	$("#run").textContent = running
		? "Finish now"
		: done === 6
			? "Run again"
			: "Run the sequence";
	schedule();
}
$("#number").oninput = () => {
	agentCount = Number($("#number").value);
	running = false;
	done = 0;
	team();
};
$("#run").onclick = () => {
	if (running || paused) {
		done = 6;
		running = false;
	} else {
		running = true;
		done = 0;
		elapsed = 0;
	}
	team();
};
function stopFilm() {
	film = false;
	shot = 0;
	$("#film").textContent = "▷  Play the shot";
}
$("#film").onclick = () => {
	if (film) stopFilm();
	else {
		film = true;
		shot = 0;
		$("#film").textContent = "Stop the shot";
	}
	schedule();
};
$("#rotate").oninput = () => {
	stopFilm();
	schedule();
};
$("#save").onclick = () => {
	const html = `<!doctype html><title>Mirla · Pavilion</title><style>body{background:#061125;text-align:center;margin:0}canvas{display:block;width:min(86vw,86vh);margin:auto}input{width:min(70vw,480px)}</style><canvas width="1200" height="1200"></canvas><input aria-label="Rotate pavilion" type="range" min="-180" max="180" value="${$("#rotate").value}"><script>${pavilion.toString()};const c=document.querySelector("canvas").getContext("2d"),slider=document.querySelector("input");function draw(){c.clearRect(0,0,1200,1200);pavilion(c,600,1020,445,slider.value*Math.PI/180)}slider.oninput=draw;draw()</script>`;
	const a = document.createElement("a");
	a.download = "Mirla-Pavilion.html";
	a.href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
	a.click();
	setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};
function schedule() {
	if (!frame) frame = requestAnimationFrame(render);
}
function render(now) {
	frame = 0;
	const dt = last ? Math.min(0.06, (now - last) / 1000) : 0;
	last = now;
	if (!paused) t += dt;
	if (!ctx) return;
	ctx.clearRect(0, 0, w, h);
	const x = phone ? w * 0.5 : w * 0.69,
		y = phone ? h * 0.268 : h * 0.49;
	const r = phone
		? Math.min(w * 0.318, h * 0.145)
		: Math.min(w * 0.19, h * 0.293);
	if (p < 1.96 && p > 0.05) {
		ctx.globalAlpha = ease((p - 0.49) / 0.33) * (1 - ease((p - 1.1) / 0.37));
		if (film && chapter === 1) {
			shot += dt / 7;
			if (shot > 1) stopFilm();
		}
		const rotation =
			(Number($("#rotate").value) * Math.PI) / 180 +
			ease(shot) * Math.PI * 1.8 +
			(p - 1) * 1.6;
		const zoom = 1 + (phone ? 0.1 : 0.2) * Math.sin(Math.PI * shot);
		const base = phone ? 0.405 * h : 0.671 * h;
		pavilion(
			ctx,
			phone ? w * 0.5 : w * 0.67,
			base + Math.sin(Math.PI * shot) * h * 0.035,
			(phone ? Math.min(w * 0.28, h * 0.134) : Math.min(w * 0.143, h * 0.196)) *
				zoom *
				ease(p * 1.2),
			rotation,
			0.16 + 0.14 * Math.sin(shot * Math.PI),
		);
	}
	if (p > 1.18 && p < 2.86) {
		if (running && !paused && chapter === 2) {
			elapsed += dt;
			const completed = Math.min(6, Math.floor(elapsed / 0.78) * agentCount);
			if (completed !== done) {
				done = completed;
				if (done === 6) running = false;
				team();
			}
		}
		ctx.globalAlpha = ease((p - 1.18) / 0.7) * (1 - ease((p - 2.12) / 0.35));
		constellation(ctx, x, y, r, t, agentCount, done);
	}
	if (p > 2.28 && p < 3.87) {
		ctx.globalAlpha = ease((p - 2.28) / 0.59) * (1 - ease((p - 3.12) / 0.35));
		botanical(ctx, x, y, r * 1.09, compared);
	}
	ctx.globalAlpha = 1;
	const fraction = p % 1,
		transition = Math.sin(fraction * Math.PI) ** 2;
	if (transition > 0.001 || chapter === 0 || chapter >= 4) {
		for (let i = 0; i < 620; i++) {
			const u = (i * 0.618033) % 1,
				v = (i * 0.321273) % 1;
			const a = i * 2.4 + t * 0.14 + fraction * 3;
			const twinkle = 0.5 + 0.5 * Math.sin(t * 1.6 + i * 19);
			const sx = w * u;
			const sy =
				chapter === 0
					? h * (0.63 + 0.31 * v)
					: chapter === 4
						? (v * h + t * 23) % h
						: v * h * 0.66;
			const size = chapter === 4 ? 2.1 : 0.95;
			const intensity =
				chapter === 4 ? 0.65 : chapter === 0 ? 0.56 : chapter === 6 ? 0.72 : 0;
			ctx.fillStyle = chapter === 4 ? "#fff3da" : "#ffe1a6";
			ctx.globalAlpha = twinkle * Math.max(transition * 0.95, intensity);
			ctx.fillRect(
				sx * (1 - transition) + (x + Math.sin(a) * u * r * 1.24) * transition,
				sy * (1 - transition) + (y + Math.cos(a) * u * r * 1.24) * transition,
				size,
				size,
			);
		}
	}
	ctx.globalAlpha = 1;
	if ((!paused && [0, 2, 4, 6].includes(chapter)) || (film && chapter === 1))
		schedule();
}

function layout() {
	const value = 7 * clamp(scrollY / (document.body.offsetHeight - h));
	const position = value <= 4 ? value : value < 5 ? 4 : value - 1;
	chapter = Math.round(position);
	p =
		paused || reduced.matches
			? chapter
			: Math.floor(position) + ease(((position % 1) - 0.125) / 0.75);
	scenes.forEach((scene, i) => {
		const d = p - i,
			a = Math.abs(d);
		scene.style.visibility = a < 1 ? "visible" : "hidden";
		scene.inert = i !== chapter;
		// Open the next setting from its point of interest. The former
		// painting stays opaque behind it until the new scene fills the lens.
		const focus = phone
			? ["", "63% 72%", "50% 32%", "50% 27%", "50% 28%", "58% 28%", "70% 24%"]
			: ["", "17% 60%", "67% 53%", "69% 49%", "69% 49%", "69% 42%", "72% 29%"];
		const reveal = ease((1 + d - 0.12) / 0.72);
		scene.style.clipPath =
			d < 0 && reveal < 1
				? `circle(${reveal * 125}vmax at ${focus[i]})`
				: "none";
		scene.style.opacity = 1 - ease((d - 0.58) / 0.37);
		const copy = scene.querySelector(".copy");
		copy.style.opacity = 1 - ease((a - 0.18) / 0.33);
		copy.style.transform = `translateY(${-d * 88}px)`;
		for (const painting of scene.querySelectorAll(".paint")) {
			painting.style.transform = `scale(${1 + ease(a) * 0.32})`;
		}
		if (chapter === i) links[i].setAttribute("aria-current", "location");
		else links[i].removeAttribute("aria-current");
	});
	if (!seasonTouched) journal(Math.round(90 * ease((value - 3.95) / 0.9)));
	$("#next").href = links[(chapter + 1) % 7].hash;
	$("#next").textContent = [
		"Enter the studio",
		"Meet the team",
		"Follow the evidence",
		"Let time pass",
		"Explore the city",
		"Set the limits",
		"Return home",
	][chapter];
	$("#index").textContent = `0${chapter + 1} / 07`;
	$("#menu").textContent =
		`${links[chapter].textContent}  ·  ${chapter + 1}/7  ⌄`;
	schedule();
}
function resize() {
	w = canvas.clientWidth;
	h = canvas.clientHeight;
	phone = portrait.matches;
	const scale = Math.min(devicePixelRatio, 1.6);
	canvas.width = w * scale;
	canvas.height = h * scale;
	ctx?.setTransform(scale, 0, 0, scale, 0, 0);
	layout();
}
if (!ctx) {
	for (const el of document.querySelectorAll("#film,#rotate,#run"))
		el.disabled = true;
	$("#status").textContent = "Animation unavailable";
}
function menu(open) {
	$("#nav").classList.toggle("open", open);
	$("#menu").setAttribute("aria-expanded", open);
}
$("#menu").onclick = () => {
	const open = !$("#nav").classList.contains("open");
	menu(open);
	if (open) links[chapter].focus({ preventScroll: true });
};
addEventListener("pointerdown", (e) => {
	if (!e.target.closest("header")) menu(false);
});
addEventListener("keydown", (e) => {
	if (e.key === "Escape" && $("#nav").classList.contains("open")) {
		menu(false);
		$("#menu").focus();
	}
});
function jump(hash) {
	const index = links.findIndex((a) => a.hash === hash);
	if (index < 0) return;
	menu(false);
	scrollTo({
		top: ((index + (index > 4 ? 1 : 0)) * (document.body.offsetHeight - h)) / 7,
		behavior:
			paused || reduced.matches || Math.abs(chapter - index) > 1
				? "instant"
				: "smooth",
	});
}
for (const a of document.links)
	a.onclick = (e) => {
		e.preventDefault();
		history.pushState(null, "", a.hash);
		jump(a.hash);
	};
function motion() {
	$("#pause").textContent = paused ? "▶" : "Ⅱ";
	$("#pause").setAttribute(
		"aria-label",
		paused ? "Play motion" : "Pause motion",
	);
	if (paused) {
		stopFilm();
		running = false;
		team();
	}
	layout();
}
$("#pause").onclick = () => {
	paused = !paused;
	motion();
};
reduced.onchange = () => {
	paused = reduced.matches;
	motion();
};
addEventListener("resize", resize);
addEventListener("scroll", layout, { passive: true });
addEventListener("popstate", () => jump(location.hash || "#/mind"));
resize();
motion();
team();
if (location.hash) jump(location.hash);

// A local cut assembled from the same geometry and six camera paths.
const reel = $("dialog"),
	screenContext = $("#movie").getContext("2d");
const camera = [
	["Dawn", 270, 294, 0, 0.17],
	["Facade", 550, 650, 1, 0.08],
	["Arcade", 900, 1140, 2, 0.19],
	["Dome", 630, 810, 4, 0.26],
	["Lantern", 1050, 1790, 5, 0.11],
	["Finale", 301, 246, 5.5, 0.2],
];
let cursor = 0,
	playing = false,
	previous = 0,
	reelFrame = 0;
function drawReel() {
	const i = Math.floor(cursor / 2),
		u = (cursor - i * 2) / 2;
	const [name, start, end, a, pitch] = camera[i];
	const radius = start + (end - start) * ease(u);
	const c = screenContext;
	const light = c.createLinearGradient(0, 0, 0, 720);
	light.addColorStop(0, i < 3 ? "#11223c" : "#020717");
	light.addColorStop(1, i < 3 ? "#ef9861" : "#253e72");
	c.fillStyle = light;
	c.fillRect(0, 0, 1280, 720);
	for (let j = 0; j < 350; j++) {
		c.fillStyle = `rgba(255,235,190,${0.45 + 0.42 * Math.sin(j + cursor)})`;
		c.fillRect((j * 479 + cursor * 4) % 1280, (j * 67) % 720, 2, 2);
	}
	pavilion(
		c,
		640 + 90 * Math.sin(u * Math.PI),
		360 + radius * [0.95, 0.59, 0.4, 1.24, 1.84, 0.95][i],
		radius,
		a + 0.46 * u + (Number($("#rotate").value) * Math.PI) / 180,
		pitch,
	);
	$("#shotName").textContent = `0${i + 1} · ${name}`;
	$("#seek").value = Math.round(cursor * 100);
}
function advance(now) {
	if (previous) cursor += Math.min(0.1, (now - previous) / 1000);
	previous = now;
	if (cursor >= 11.99) {
		cursor = 11.99;
		play(false);
	}
	drawReel();
	if (playing) reelFrame = requestAnimationFrame(advance);
}
function play(active) {
	cancelAnimationFrame(reelFrame);
	previous = 0;
	playing = active;
	$("#play").textContent = playing
		? "Pause"
		: cursor >= 11.99
			? "Replay"
			: "Play";
	if (playing) reelFrame = requestAnimationFrame(advance);
}
$("#watch").onclick = () => {
	cursor = 0;
	reel.showModal();
	drawReel();
	play(!paused);
};
$("#seek").oninput = () => {
	cursor = Number($("#seek").value) / 100;
	drawReel();
};
$("#play").onclick = () => {
	if (cursor >= 11.99) cursor = 0;
	play(!playing);
};
reel.onclose = () => play(false);
// Shared by the studio and its downloadable, self-contained viewer.
function pavilion(ctx, x, y, r, angle, pitch = 0.2) {
	const { sin, cos, PI } = Math;
	const layers = [];
	function point(a, radius, z) {
		return [
			radius * cos(angle + a),
			pitch * radius * sin(angle + a) - z,
			radius * sin(angle + a),
		];
	}
	function face(vertices, fill, line = "#ffe8a5ab", weight = 0.003) {
		layers.push({
			vertices,
			fill,
			line,
			weight,
			d: vertices.reduce((sum, v) => sum + v[2], 0) / vertices.length,
		});
	}
	function tier(n, lower, upper, z, h, colors, offset = 0) {
		for (let i = 0; i < n; i++) {
			const a = (i * 2 * PI) / n + offset,
				b = ((i + 1) * 2 * PI) / n + offset;
			const shade = Math.floor(
				(1 + cos(angle + a - 2.6)) * 0.499 * colors.length,
			);
			face(
				[
					point(a, lower, z),
					point(b, lower, z),
					point(b, upper, h),
					point(a, upper, h),
				],
				colors[shade],
			);
		}
	}
	const bronze = ["#482e24", "#75452b", "#af7142", "#e6b469", "#fde49c"];
	const blue = ["#071833", "#102644", "#1d5274", "#285673", "#487c8a"];
	ctx.save();
	ctx.translate(x, y);
	ctx.scale(r, r);
	const glow = ctx.createRadialGradient(0, -0.75, 0, 0, -0.8, 1.4);
	glow.addColorStop(0, "#ffbf5875");
	glow.addColorStop(1, "#ffe59200");
	ctx.fillStyle = glow;
	ctx.fillRect(-1.5, -2.4, 3, 3);
	for (let i = 0; i < 3; i++)
		tier(32, 1 - i * 0.06, 0.98 - i * 0.06, i * 0.045, (i + 1) * 0.045, bronze);
	tier(16, 0.66, 0.66, 0.13, 0.8, blue);
	for (let i = 0; i < 16; i++) {
		const a = (i * PI) / 8;
		for (const [width, z, h] of [
			[0.038, 0.15, 0.71],
			[0.055, 0.15, 0.23],
			[0.06, 0.68, 0.75],
		]) {
			tierColumn(a, width, z, h);
		}
		function tierColumn(a, width, z, h) {
			const base = point(a, 0.805, 0);
			for (let k = 0; k < 6; k++) {
				const verts = [
					[k, z],
					[k + 1, z],
					[k + 1, h],
					[k, h],
				].map(([j, height]) => {
					const v = point((j * PI) / 3, width, height);
					return v.map((value, d) => value + base[d]);
				});
				face(
					verts,
					bronze[Math.floor((1 + cos((k * PI) / 3 + angle - 2.6)) * 2.49)],
				);
			}
		}
	}
	tier(32, 0.88, 0.88, 0.74, 0.82, bronze);
	tier(32, 0.91, 0.78, 0.82, 0.88, bronze);
	for (let i = 0; i < 12; i++) {
		const a = (i * PI) / 26,
			b = ((i + 1) * PI) / 26;
		tier(
			24,
			0.77 * cos(a),
			0.77 * cos(b),
			0.88 + 0.78 * sin(a),
			0.88 + 0.78 * sin(b),
			blue,
		);
	}
	// Raised gilded ribs follow the curved roof.
	for (let j = 0; j < 12; j++) {
		for (let k = 0; k < 12; k++) {
			const points = [
				[0, k],
				[0.032, k],
				[0.032, k + 1],
				[0, k + 1],
			].map(([offset, i]) =>
				point(
					(j * PI) / 6 + offset,
					0.793 * cos((i * PI) / 26),
					0.892 + 0.786 * sin((i * PI) / 26),
				),
			);
			face(points, "#f8d788");
		}
	}
	tier(12, 0.15, 0.15, 1.63, 1.81, bronze);
	tier(12, 0.2, 0, 1.81, 2.06, bronze);
	for (const f of layers.sort((a, b) => a.d - b.d)) {
		ctx.beginPath();
		for (const p of f.vertices) ctx.lineTo(p[0], p[1]);
		ctx.closePath();
		ctx.fillStyle = f.fill;
		ctx.fill();
		ctx.strokeStyle = f.line;
		ctx.lineWidth = f.weight;
		ctx.stroke();
	}
	ctx.restore();
}

function constellation(ctx, x, y, r, t, agents, done) {
	ctx.save();
	ctx.translate(x, y);
	const { sin, cos, PI } = Math;
	function circle(cx, cy, size, color) {
		ctx.beginPath();
		ctx.arc(cx, cy, size, 0, 2 * PI);
		ctx.fillStyle = color;
		ctx.fill();
	}
	const gold = "#ffde94";
	for (let i = 0; i < 1150; i++) {
		const a = i * 2.39 + t * 0.033;
		const dist = r * (0.4 + 1.08 * ((i * 0.618) % 1));
		circle(cos(a) * dist, sin(a) * dist, 0.35 + (i % 3) * 0.28, "#9edaff77");
	}
	for (let i = 0; i < 6; i++) {
		const a = (PI * i) / 3 - PI / 2;
		const task = [cos(a) * r, sin(a) * r];
		const b = (PI * 2 * (i % agents)) / agents - PI / 2 + 0.15 * sin(t * 0.54);
		const agent = [cos(b) * r * 0.44, sin(b) * r * 0.44];
		const color = i < done ? gold : "#a8dcff";
		ctx.beginPath();
		ctx.moveTo(0, 0);
		ctx.lineTo(...agent);
		ctx.quadraticCurveTo(
			task[0] * 0.53 - agent[1] * 0.65,
			task[1] * 0.53 + agent[0] * 0.65,
			...task,
		);
		ctx.strokeStyle = color;
		ctx.lineWidth = 1;
		ctx.stroke();

		ctx.shadowColor = color;
		ctx.shadowBlur = 14;
		circle(...agent, 5, color);
		circle(...task, 3, color);
		ctx.shadowBlur = 0;
		ctx.save();
		ctx.translate(...task);
		ctx.fillStyle = color;
		ctx.font = `${r < 155 ? 11 : 14}px Geist, sans-serif`;
		ctx.textAlign = "center";
		ctx.fillText(
			["Dawn", "Facade", "Arcade", "Dome", "Lantern", "Finale"][i],
			0,
			i === 0 ? -15 : 22,
		);
		ctx.restore();
	}
	for (let i = 0; i < 65; i++) {
		ctx.beginPath();
		ctx.ellipse(
			0,
			0,
			r * 0.32,
			r * (0.09 + i * 0.0025),
			t * 0.1 + i * 0.14,
			0,
			PI * 2,
		);
		ctx.strokeStyle = "#ffde944a";
		ctx.stroke();
	}
	circle(0, 0, 0.13 * r, "#14203b");
	ctx.fillStyle = gold;
	ctx.textAlign = "center";
	ctx.font = `${r * 0.15}px Newsreader, serif`;
	ctx.fillText(agents, 0, 0.044 * r);
	ctx.restore();
}

// Two dated field observations on one botanical plate.
function botanical(ctx, x, y, r, compare) {
	ctx.save();
	ctx.translate(x, y);
	ctx.lineWidth = 1;
	for (let i = 0; i < 180; i++) {
		const a = (i * Math.PI) / 90;
		ctx.beginPath();
		ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
		ctx.lineTo(
			Math.cos(a) * r * (i % 5 ? 0.985 : 0.94),
			Math.sin(a) * r * (i % 5 ? 0.985 : 0.94),
		);
		ctx.strokeStyle = "#926437aa";
		ctx.stroke();
	}
	ctx.font = `${r < 160 ? 12 : 17}px Geist, sans-serif`;
	ctx.textAlign = "center";
	for (const s of [-1, 1]) {
		ctx.save();
		ctx.translate(s * 0.4 * r, 0);
		ctx.fillStyle = "#674e2a";
		ctx.fillText(s < 0 ? "East  ·  18 Mar" : "West  ·  27 Mar", 0, r * 0.48);
		if (compare)
			ctx.fillText(s < 0 ? "Pear  /  Alba" : "Pear  /  Luna", 0, r * 0.48 + 23);
		ctx.translate(0, -r * 0.09);
		ctx.scale(r * 0.345, r * 0.345);
		ctx.rotate(s * 0.21);
		for (let k = 0; k < 5; k++) {
			ctx.rotate((2 * Math.PI) / 5);
			const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1.05);
			gradient.addColorStop(0, "#c89741");
			gradient.addColorStop(0.42, s < 0 ? "#f8c5ab" : "#f6e6bc");
			gradient.addColorStop(1, "#fffdf2");
			ctx.beginPath();
			ctx.moveTo(0, 0);
			ctx.bezierCurveTo(-0.33, -0.23, -0.67, -1.2, 0, -0.98);
			ctx.bezierCurveTo(0.52, -1.21, 0.58, -0.39, 0, 0);
			ctx.fillStyle = gradient;
			ctx.fill();
			ctx.strokeStyle = "#795025";
			ctx.lineWidth = 0.012;
			ctx.stroke();
			for (let j = -9; j <= 9; j++) {
				ctx.beginPath();
				ctx.moveTo(0, 0);
				ctx.quadraticCurveTo(j * 0.03, -0.4, j * 0.034, -0.92 + 0.003 * j * j);
				ctx.strokeStyle = "#94513080";
				ctx.lineWidth = 0.005;
				ctx.stroke();
			}
		}
		for (let k = 0; k < 36; k++) {
			ctx.rotate(2.4);
			ctx.beginPath();
			ctx.moveTo(0, 0);
			ctx.lineTo(0, -0.3 + k * 0.005);
			ctx.strokeStyle = "#845417";
			ctx.lineWidth = 0.01;
			ctx.stroke();
			ctx.beginPath();
			ctx.arc(0, -0.3 + k * 0.005, 0.026, 0, 6.29);
			ctx.fillStyle = "#b57416";
			ctx.fill();
		}
		ctx.restore();
	}
	ctx.restore();
}
