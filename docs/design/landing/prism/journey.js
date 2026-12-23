(() => {
	const $ = (s) => document.querySelector(s);
	const scenes = [...document.querySelectorAll("section")];
	const links = [...document.querySelectorAll("nav a")];
	const reduced = matchMedia("(prefers-reduced-motion:reduce)");
	const air = $("#air"),
		ctx = air.getContext("2d");
	const clamp = (x) => Math.max(0, Math.min(1, x));
	const ease = (x) => clamp(x) ** 2 * (3 - 2 * clamp(x));
	let slowFrames = 0;
	let paused = reduced.matches,
		request = 0,
		previous = 0,
		chapter = 0,
		targetX = 0.5,
		targetY = 0.6,
		lastWake = -5,
		wire = false,
		cut = false,
		elapsed = 0,
		freeze = false,
		day = 0,
		place = 0,
		permission = false;
	const transparent = matchMedia(
		"(prefers-reduced-transparency: reduce), (forced-colors: active), (prefers-contrast: more)",
	);
	const flat = new URLSearchParams(location.search).has("flat");
	const state = {
		glass: !flat && !transparent.matches,
		focus: 0,
		time: 0,
		px: 0.5,
		py: 0.6,
		p: 0,
		pulse: 0,
		energy: 0,
		mode: 0,
		wakes: new Float32Array(15).fill(-10),
	};
	const tasks = [
		[
			"Freight terminal",
			"24 orders are late. Mirla finds an express sailing for $85.",
			"The express sailing costs $85.",
		],
		[
			"Studio",
			"A sold-out premiere leaves 18 people waiting. Mirla finds a second room for $120.",
			"A second screening costs $120.",
		],
		[
			"Nursery",
			"40 seedlings. 12 pots. Mirla drafts an order for 28 more at $2 each.",
			"The pot order costs $56.",
		],
	];
	const shots = [
		"Establishing",
		"Orbit",
		"Detail",
		"Reverse",
		"Profile",
		"Finale",
	];
	const temps = [21.2, 22.4, 22.6, 22.9];
	const records = [
		"21.2° · Below your threshold.",
		"22.4° · One day above 22°. No alert.",
		"22.6° · Two days. Still quiet.",
		"22.9° · Three days in a row. Mirla flags the change.",
	];
	const next = [
		"Scroll to explore",
		"Meet the team",
		"Dive deeper",
		"Follow the signal",
		"Explore the city",
		"Set the boundary",
		"Return home",
	];
	const actions = [
		"Make a ripple",
		"Switch the model between wireframe and solid",
		"Play or stop the six-shot sequence",
		"Hold or release a sensor reading",
		"Advance a day",
		"Select the next district",
		"Change purchase permission",
	];
	function schedule() {
		if (!request) request = requestAnimationFrame(render);
	}
	let world;
	try {
		world = window.createHorizon($("#world"), schedule);
	} catch (error) {
		console.warn("Graphics fallback", error);
	}
	function fallback() {
		world = null;
		$("#world").hidden = true;
		document.querySelector("main").classList.add("fallback");
	}
	if (!world) fallback();
	$("#world").addEventListener("webglcontextlost", fallback);
	$("#world").addEventListener("scenefailure", fallback);
	function optics() {
		state.glass = !flat && !transparent.matches;
		document.documentElement.toggleAttribute("data-solid", !state.glass);
		schedule();
	}
	transparent.onchange = optics;
	optics();
	function update() {
		const [name, work, item] = tasks[place];
		$("#operation").textContent = `${name} · ${work}`;
		$("#record").textContent = records[day];
		$("#decision").textContent =
			`${item} Your spending limit is $100. You still decide whether Mirla can book or buy.`;
		$("#permission").textContent =
			place === 1
				? "Over budget. Mirla holds the booking. Tap to request a lower quote."
				: permission
					? "Permission granted in this example. Nothing was purchased. Tap to withdraw."
					: "Waiting for you. Tap to allow this purchase in the simulation.";
		if (place === 1 && permission)
			$("#permission").textContent =
				"A request for a lower quote is drafted. Nothing was sent. Tap to discard.";
		$("#field").setAttribute("aria-label", actions[chapter]);
		$("#destination").textContent = next[chapter];
		$("#arrow").textContent = chapter === 6 ? "↑" : "↓";
		$("#next").href = links[(chapter + 1) % 7].hash;
		$("#count").textContent = `0${chapter + 1} / 07`;
		$("main").classList.toggle("home", chapter === 0);
		$("main").classList.toggle("dark", chapter > 0);
		for (const [i, link] of links.entries()) {
			if (i === chapter) link.setAttribute("aria-current", "location");
			else link.removeAttribute("aria-current");
		}
		$("#pause").textContent = paused ? "▶" : "Ⅱ";
		$("#pause").setAttribute(
			"aria-label",
			paused ? "Play motion" : "Pause motion",
		);
		schedule();
	}
	function layout() {
		const v = 7 * clamp(scrollY / (document.body.offsetHeight - state.h));
		const s =
			v < 4 ? v : v < 5 ? 4 + (v - 4) * 0.14 : v - 1 + 0.14 * clamp(6 - v);
		const index = Math.round(s);
		if (index !== chapter) {
			if (chapter === 2) cut = false;
			chapter = index;
			freeze = false;
			state.energy = 0;
			state.focus = 0;
			state.pulse = 0;
			update();
		}
		if (chapter === 4) {
			const current = Math.min(3, Math.floor(clamp(v - 4) * 4));
			if (day !== current) {
				day = current;
				update();
			}
		}
		const p =
			paused || reduced.matches
				? chapter
				: Math.floor(s) + ease(((s % 1) - 0.1) / 0.8);
		state.p = p;
		for (const [i, section] of scenes.entries()) {
			const offset =
				i === 4 ? Math.min(0, p - 4) + Math.max(0, p - 4.14) : p - i;
			const d = Math.abs(offset);
			section.inert = i !== chapter;
			section.style.visibility = d < 0.51 ? "visible" : "hidden";
			section.style.opacity = 1 - ease((d - 0.19) / 0.31);
			section.style.translate = `0 ${-offset * 88}px`;
		}
		schedule();
	}
	function resize() {
		slowFrames = 0;
		const w = innerWidth,
			h = $("main").offsetHeight,
			mobile = w <= h;
		Object.assign(state, {
			w,
			h,
			mobile,
			x: w * (mobile ? 0.5 : 0.699),
			y: h * (mobile ? 0.289 : 0.497),
			r: mobile
				? Math.min(w * 0.364, h * 0.174)
				: Math.min(w * 0.208, h * 0.344),
		});
		const scale = Math.min(devicePixelRatio, 1.5, Math.sqrt(1080000 / (w * h)));
		for (const c of [air, $("#world")]) {
			c.width = Math.round(w * scale);
			c.height = Math.round(h * scale);
		}
		ctx.setTransform(scale, 0, 0, scale, 0, 0);
		layout();
	}
	function wake(x, y) {
		state.wakes.copyWithin(3, 0, 12);
		state.wakes.set([x, y, state.time]);
		lastWake = state.time;
	}
	function point(e) {
		if (e.target.closest("header,footer")) return;
		const x = e.clientX / state.w,
			y = e.clientY / state.h;
		if (!freeze) {
			targetX = x;
			targetY = y;
			state.energy = 1;
		}
		if (state.time - lastWake > 0.095) wake(x, y);
		schedule();
	}
	$("#field").addEventListener("pointermove", point);
	$("#field").addEventListener("pointerdown", point);
	$("#field").onpointerleave = () => {
		if (!freeze) {
			targetX = 0.5;
			targetY = 0.53;
		}
	};
	function select(i) {
		if (i !== place) permission = false;
		place = i;
		update();
	}
	$("#field").onclick = (e) => {
		const x = e.detail ? e.clientX / state.w : 0.42,
			y = e.detail ? e.clientY / state.h : 0.76;
		state.pulse = 1;
		wake(x, y);
		if (chapter === 1) wire = !wire;
		if (chapter === 2) {
			cut = !cut;
			elapsed = 0;
		}
		if (chapter === 3) freeze = !freeze;
		if (chapter === 4) day = (day + 1) % 4;
		if (chapter === 5) select(e.detail ? clampZone(x) : (place + 1) % 3);
		if (chapter === 6) permission = !permission;
		update();
	};
	function clampZone(x) {
		return Math.min(
			2,
			Math.max(
				0,
				Math.floor(((x * state.w - state.x) / state.r + 1.15) * 1.31),
			),
		);
	}
	$("#field").onkeydown = (e) => {
		if (!["ArrowRight", "ArrowLeft"].includes(e.key)) return;
		e.preventDefault();
		const step = e.key === "ArrowRight" ? 1 : -1;
		if (chapter === 5) select((place + step + 3) % 3);
		else {
			targetX = clamp(targetX + step * 0.1);
			state.energy = 1;
			schedule();
		}
	};
	function render(now) {
		request = 0;
		const dt = Math.min(0.07, (now - previous) / 1000);
		previous = now;
		if (!paused) state.time += dt;
		// Adapt only the 3D buffer on software renderers. Keep type at native resolution.
		if (
			!paused &&
			dt > 0.046 &&
			++slowFrames === 18 &&
			$("#world").width > 980
		) {
			const ratio = Math.min(0.83, 980 / $("#world").width);
			$("#world").width = Math.round($("#world").width * ratio);
			$("#world").height = Math.round($("#world").height * ratio);
		}
		const { w, h, x, y, r, time, p, mobile } = state;
		const follow = paused ? 1 : 1 - Math.exp(-dt * 9);
		state.px += (targetX - state.px) * follow;
		state.py += (targetY - state.py) * follow;
		const atArtwork =
			chapter === 0 ||
			chapter === 6 ||
			(mobile ? state.py < 0.5 : state.px > 0.43);
		const magnify = atArtwork && !cut && (state.energy > 0.16 || freeze);
		state.focus += ((magnify ? 1 : 0) - state.focus) * follow;
		state.energy *= Math.exp(-dt * 1.6);
		state.pulse *= Math.exp(-dt * 2.7);
		state.mode +=
			(((chapter === 1 && wire) || (chapter === 2 && cut)
				? 1
				: chapter === 4
					? day / 3
					: 0) -
				state.mode) *
			follow;
		if (
			chapter === 5 &&
			state.energy > 0.6 &&
			state.py < (mobile ? 0.53 : 0.9) &&
			state.px * w > x - r * 1.15
		) {
			const i = clampZone(state.px);
			if (i !== place) select(i);
		}
		const camera = { ...state };
		if (cut) {
			elapsed += dt;
			if (elapsed > 9) cut = false;
			const i = Math.min(5, Math.floor(elapsed / 1.5));
			const u = (elapsed % 1.5) / 1.5;
			camera.skyProgress = 2;
			camera.p = 1;
			camera.mode = 0;
			camera.px = 0.15 + i * 0.13 + u * 0.22;
			camera.py = 0.25 + 0.4 * Math.sin(i + u);
			camera.r *= 0.94 + Math.sin(i * 0.63) * (mobile ? 0.12 : 0.19);
		}
		world?.(camera);
		ctx.clearRect(0, 0, w, h);
		if (!world && chapter > 0 && chapter < 6) fallbackArt(ctx, camera, chapter);
		if ((chapter === 0 || chapter === 6) && world)
			traffic(ctx, camera, chapter === 6);
		const mx = state.px * w,
			my = state.py * h;
		const reading = clamp(((mx - x) / r) * 0.41 + 0.5);
		const station = Math.round(reading * 8);
		const data = [20.7, 21.2, 21.4, 21.8, null, 21.9, 21.2, 20.7, 20.9];
		const caption = [
			"",
			wire ? "Mesh · 27,648 triangles" : "",
			"",
			data[station] === null
				? "05   /   Offline for calibration"
				: `0${station + 1}   /   ${data[station]} °C`,
			`Day 0${day + 1}   /   ${temps[day]} °C`,
			tasks[place][0],
			"",
		][chapter];
		const label = cut
			? `Shot 0${Math.min(5, Math.floor(elapsed / 1.5)) + 1}  /  ${shots[Math.min(5, Math.floor(elapsed / 1.5))]}`
			: (freeze && chapter === 3 ? "Held · " : "") + caption;
		if ($("#caption").textContent !== label) $("#caption").textContent = label;
		$("#caption").style.opacity =
			1 - ease((Math.abs(p - chapter) - 0.34) / 0.17);
		if (chapter === 3 && state.focus < 0.4) {
			const sx = x + (station - 4) * r * 0.25,
				sy = y + Math.sin(station * 0.7 + time) * r * 0.13;
			ctx.strokeStyle = "#fff";
			ctx.lineWidth = 1.6;
			ctx.beginPath();
			ctx.arc(sx, sy, 15 + 2 * Math.sin(time * 2), 0, Math.PI * 2);
			ctx.stroke();
			ctx.fillStyle = "#fff";
			ctx.beginPath();
			ctx.arc(sx, sy, 4, 0, Math.PI * 2);
			ctx.fill();
		}
		if (chapter === 5) {
			for (let i = 0; i < 3; i++) {
				const cx = x + (i - 1) * r * 0.77,
					cy = y + r * (0.18 - 0.45 * Math.sin(i * 2));
				ctx.fillStyle = place === i ? "#ffda8b" : "#eafaff";
				ctx.beginPath();
				ctx.arc(cx, cy, place === i ? 7 : 4, 0, Math.PI * 2);
				ctx.fill();
				ctx.strokeStyle = ctx.fillStyle;
				ctx.beginPath();
				ctx.arc(cx, cy, 14 + 3 * Math.sin(time * 2 + i), 0, Math.PI * 2);
				ctx.stroke();
			}
		}
		// Advected sparks curve around the pointer and stream toward the next focal point.
		const transit = Math.sin(Math.PI * p) ** 4;
		const count = chapter === 0 || chapter === 6 ? 200 : 500;
		for (let i = 0; i < count; i++) {
			const seed = i * 2.39996,
				a = seed + time * (0.05 + 0.05 * Math.cos(seed));
			let dx = ((i * 0.61327) % 1) * w,
				dy = ((i * 0.79137 + time * 0.011) % 1) * h;
			if (chapter === 0) dy = h * 0.63 + dy * 0.36;
			if (chapter === 6) dy *= 0.55;
			const k = transit * 0.65;
			dx += (x + (r * Math.cos(a) * (i % 37)) / 31 - dx) * k;
			dy += (y + (r * Math.sin(a) * (i % 37)) / 31 - dy) * k;
			const d = Math.hypot(dx - mx, dy - my),
				force = Math.exp(-d / 85) * state.energy;
			dx += (mx - dx) * force * 0.8;
			dy += (my - dy) * force * 0.8;
			ctx.fillStyle = "#fff3c7";
			ctx.globalAlpha =
				(0.24 + 0.21 * Math.cos(i + time * 1.5)) *
				(chapter === 1 || chapter === 3 ? 0.5 : 1);
			if (transit > 0.12) {
				ctx.beginPath();
				ctx.moveTo(dx, dy);
				ctx.lineTo(
					dx + (dx - x) * transit * 0.12,
					dy + (dy - y) * transit * 0.12,
				);
				ctx.strokeStyle = ctx.fillStyle;
				ctx.lineWidth = 0.72;
				ctx.stroke();
			} else ctx.fillRect(dx, dy, i % 4 === 0 ? 2 : 1, 1.6);
		}
		ctx.globalAlpha = 1;
		if (!paused || cut) schedule();
	}
	function menu(open) {
		$("#index").hidden = !open;
		$("#chapters").setAttribute("aria-expanded", open);
		$("#chapters").textContent = open ? "Close  ×" : "Explore  +";
		if (open) links[chapter].focus({ preventScroll: true });
	}
	$("#chapters").onclick = () => menu($("#index").hidden);
	addEventListener("pointerdown", (e) => {
		if (!e.target.closest("header")) menu(false);
	});
	addEventListener("keydown", (e) => {
		if (e.key === "Escape") {
			menu(false);
			$("#chapters").focus();
		}
	});
	$("#pause").onclick = () => {
		paused = !paused;
		cut = false;
		update();
		layout();
	};
	reduced.onchange = () => {
		paused = reduced.matches;
		cut = false;
		update();
		layout();
	};
	function go(hash) {
		const i = links.findIndex((link) => link.hash === hash);
		if (i < 0) return;
		menu(false);
		scrollTo({
			top: ((i + (i > 4 ? 1 : 0)) * (document.body.offsetHeight - state.h)) / 7,
			behavior: paused || Math.abs(i - chapter) > 1 ? "instant" : "smooth",
		});
	}
	for (const link of document.links)
		link.onclick = (e) => {
			e.preventDefault();
			history.pushState(null, "", link.hash);
			go(link.hash);
		};
	addEventListener("scroll", layout, { passive: true });
	addEventListener("resize", resize);
	addEventListener("popstate", () => go(location.hash || "#/mind"));
	resize();
	update();
	if (location.hash) go(location.hash);
})();

// Lights on the far bank follow the same vanishing point as the skyline.
// Each crossing has a reflection, stretched vertically by the water.
function traffic(c, { time, w, h, mobile, p, px, py }, night) {
	const base = mobile ? (night ? 0.435 : 0.564) : 0.607;
	c.save();
	c.globalAlpha = 1 - Math.min(1, Math.abs(p - (night ? 6 : 0)) * 1.85);
	c.globalCompositeOperation = "lighter";
	for (let j = 0; j < 13; j++) {
		const u = (time * (0.024 + j * 0.001) + j * 0.618) % 1;
		const x = w * ((j % 2 ? 1 - u : u) * 0.74);
		const y =
			h *
			(base -
				0.075 * Math.sin(u * Math.PI) * (1 + (j % 3) * 0.7) -
				0.02 * Math.sin(j));
		const distance = Math.hypot(x - w * px, y - h * py);
		const lens = 1 + 2 * Math.exp(-distance / 74);
		const width = lens * (mobile ? 2 : 3.4);
		const gradient = c.createLinearGradient(
			x,
			y,
			x + (j % 2 ? 1 : -1) * width * 9,
			y,
		);
		gradient.addColorStop(0, "#ffdb9fc9");
		gradient.addColorStop(1, "#54eaff00");
		c.fillStyle = gradient;
		c.fillRect(x, y, (j % 2 ? 1 : -1) * width * 9, 1.2);
		c.beginPath();
		c.ellipse(x, y, width, width * 0.38, 0, 0, Math.PI * 2);
		c.fillStyle = "#fff4cf";
		c.fill();
		for (let i = 0; i < 6; i++) {
			c.fillStyle = "#ffeac533";
			c.fillRect(
				x + Math.sin(i + time * 3) * 2,
				h * base * 2 - y + 3 * i,
				width,
				1,
			);
		}
	}
	c.restore();
}

function fallbackArt(c, { x, y, r, px, py, time, mode }, chapter) {
	c.save();
	c.translate(x, y);
	const gold = "#ffda97";
	for (let i = 0; i < 120; i++) {
		c.beginPath();
		c.strokeStyle =
			i % 7 === 0 ? gold : chapter % 2 ? "#1476998c" : "#a8e3faaa";
		const a = i * 0.052;
		for (let j = 0; j <= 150; j++) {
			const b = (j * Math.PI) / 75;
			const radius =
				r *
				(0.64 +
					0.21 * Math.sin(b * (chapter + 1) + time * 0.4) +
					0.12 * Math.sin(a * 2 + b * 3 + mode));
			const xx = radius * Math.cos(b + a * 0.22) + r * (px - 0.5) * 0.45;
			const yy =
				radius * Math.sin(b + a * 0.22) * (0.69 + 0.32 * Math.cos(a)) +
				r * (py - 0.5) * 0.4;
			c.lineTo(xx, yy);
		}
		c.stroke();
	}
	c.restore();
}
