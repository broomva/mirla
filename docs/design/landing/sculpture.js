import { save } from "./save.js";

const canvas = document.querySelector("#sculpture");
const folds = document.querySelector("#folds");
const play = document.querySelector("#motion");
const film = document.querySelector("#film");
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const tau = Math.PI * 2;
const rows = 96,
	columns = 320;
let angle = 0,
	points = [],
	playing = !reduced.matches,
	visible = false,
	frame,
	last = 0;

const studio = document.querySelector("#studio");
const opening = studio.querySelector(".opening");
const story = studio.querySelector(".story");
let formed = 1,
	progressOnEntry = 1;
const clamp = (x) => Math.min(1, Math.max(0, x));
function compose() {
	const rect = studio.getBoundingClientRect();
	const lead = document.querySelector("#brief").offsetTop;
	const distance = rect.height - canvas.clientHeight - lead;
	const wide = getComputedStyle(opening).display !== "none";
	const t = wide ? clamp((-rect.top - lead) / distance) : 1;
	progressOnEntry =
		wide || reduced.matches || !playing
			? 1
			: clamp((innerHeight - rect.top) / (innerHeight * 0.78));
	formed = t * t * (3 - 2 * t);
	studio.style.setProperty("--formed", formed);
	studio.style.setProperty("--brief", clamp(1 - formed * 2.6));
	studio.style.setProperty("--ready", clamp((formed - 0.4) * 2));
	opening.inert = formed >= 0.4 || (lead > 0 && -rect.top < lead * 0.78);
	story.inert = formed < 0.5;
	const width = wide
		? Math.round(Math.min(1920, canvas.clientWidth * 1.25))
		: 960;
	const height = wide
		? Math.round((width * canvas.clientHeight) / canvas.clientWidth)
		: 960;
	if (canvas.width !== width || canvas.height !== height) {
		canvas.width = width;
		canvas.height = height;
	}
	if (rect.bottom >= 0 && rect.top <= innerHeight && (!playing || !visible))
		draw(canvas, angle);
}
window.addEventListener("scroll", compose, { passive: true });
window.addEventListener("resize", compose);
function build() {
	const count = folds.valueAsNumber;
	document.querySelector("#petals").textContent = count;
	points = [];
	for (let j = 0; j <= rows; j++) {
		const v = j / rows - 0.5;
		for (let i = 0; i < columns; i++) {
			const t = (i * tau) / columns;
			const phase = count * t + v * 2.7;
			const r = 0.59 + 0.17 * Math.cos(phase) + 0.34 * v;
			points.push([
				r * Math.cos(t),
				r * Math.sin(t),
				0.24 * Math.sin(phase) + 0.22 * v,
			]);
		}
	}
	draw(canvas, angle);
}
function draw(target, rotation) {
	const ctx = target.getContext("2d");
	if (!ctx) return;
	const wide = target === canvas && target.clientWidth === studio.clientWidth;
	const progress = target === canvas ? formed * progressOnEntry : 1;
	const w = wide
		? Math.min(target.width * 0.61, target.height * 0.97)
		: target.width;
	const center = wide ? target.width * 0.716 : w / 2;
	const mid = wide ? target.height * 0.53 : w / 2;
	ctx.clearRect(0, 0, target.width, target.height);

	const c = Math.cos(rotation),
		s = Math.sin(rotation);
	const tilt = 0.66 + 0.28 * Math.sin(rotation);
	const a = Math.cos(tilt),
		b = Math.sin(tilt);

	for (let j = 0; j <= rows; j++) {
		const v = j / rows;
		ctx.beginPath();
		for (let i = 0; i < columns; i++) {
			const [x, y, z] = points[j * columns + i];
			const u = x * c - y * s,
				h = y * c + x * s;
			const scale = (w * 0.46) / (1 - (h * b + z * a) * 0.22);
			let px = center + u * scale,
				py = mid + (h * a - z * b) * scale;
			if (progress < 1) {
				const f = i / (columns - 1);
				const wave = (f * 1.35 + v * 0.23) * tau + rotation;
				px = px * progress + f * target.width * (1 - progress);
				py =
					py * progress +
					target.height *
						(0.86 - 0.38 * f * f + 0.17 * Math.sin(wave) + 0.12 * (v - 0.5)) *
						(1 - progress);
			}
			ctx.lineTo(px, py);
		}
		if (progress === 1) ctx.closePath();
		ctx.lineWidth = j % 12 === 0 ? 1.65 : 0.8;
		ctx.strokeStyle =
			v < 0.48
				? `rgba(18,137,157,${0.17 + 0.46 * (1 - v * 2)})`
				: `rgba(244,101,24,${0.22 + 0.53 * v})`;
		ctx.stroke();
	}
}
function tick(now) {
	if (!visible || !playing) return;
	angle += Math.min(80, now - last) * 0.00023;
	last = now;
	draw(canvas, angle);
	frame = requestAnimationFrame(tick);
}
function sync() {
	cancelAnimationFrame(frame);
	play.textContent = playing ? "Pause" : "Play";
	if (visible && playing && !film.disabled) frame = requestAnimationFrame(tick);
}
new IntersectionObserver(([entry]) => {
	visible = entry.isIntersecting;
	sync();
}).observe(canvas);
play.onclick = () => {
	playing = !playing;
	compose();
	sync();
};
reduced.onchange = () => {
	playing = !reduced.matches;
	compose();
	sync();
};
folds.oninput = build;
let start;
canvas.onpointerdown = (e) => {
	canvas.setPointerCapture(e.pointerId);
	start = e.clientX;
};
canvas.onpointermove = (e) => {
	if (!canvas.hasPointerCapture(e.pointerId)) return;
	angle += (e.clientX - start) * 0.01;
	start = e.clientX;
	draw(canvas, angle);
};
build();
compose();
sync();
document.querySelector("#mesh").onclick = () => {
	const lines = points.map((p) => `v ${p.map((n) => n.toFixed(6)).join(" ")}`);
	for (let i = 0; i < rows * columns; i++) {
		const next = (i + 1) % columns === 0 ? i + 1 - columns : i + 1;
		lines.push(
			`f ${i + 1} ${next + 1} ${next + columns + 1} ${i + columns + 1}`,
		);
	}
	save("mirla-ribbon.obj", "text/plain", lines.join("\n"));
};
const renderStatus = document.querySelector("#renderStatus");
const mime =
	window.MediaRecorder &&
	["video/webm;codecs=vp9", "video/webm", "video/mp4"].find((t) =>
		MediaRecorder.isTypeSupported(t),
	);
if (!mime || !canvas.captureStream) {
	film.textContent = "Save frame ↓";
	film.onclick = () =>
		canvas.toBlob((blob) => save("ribbon.png", "image/png", blob));
} else
	film.onclick = () => {
		const out = document.createElement("canvas");
		const layer = document.createElement("canvas");
		layer.width = layer.height = out.width = out.height = 960;
		const ctx = out.getContext("2d");
		const stream = out.captureStream(30);
		const parts = [];
		let animation;
		function finish() {
			cancelAnimationFrame(animation);
			for (const track of stream.getTracks()) track.stop();
			folds.disabled = film.disabled = false;
			sync();
			film.textContent = "Render clip";
		}
		try {
			const recorder = new MediaRecorder(stream, { mimeType: mime });
			recorder.ondataavailable = (e) => parts.push(e.data);
			recorder.onstop = () => {
				finish();
				if (!parts.some((part) => part.size)) {
					renderStatus.textContent = "No frames captured. Try again.";
					return;
				}
				save(
					`ribbon.${mime.includes("mp4") ? "mp4" : "webm"}`,
					mime,
					new Blob(parts),
				);
			};
			film.disabled = folds.disabled = true;
			sync();
			renderStatus.textContent = "";
			const initial = angle,
				begin = performance.now();
			function render() {
				const t = Math.min(1, (performance.now() - begin) / 4000);
				draw(layer, initial + tau * t);
				ctx.fillStyle = "#fff7e6";
				ctx.fillRect(0, 0, 960, 960);
				ctx.globalCompositeOperation = "multiply";
				ctx.drawImage(layer, 0, 0);
				ctx.globalCompositeOperation = "source-over";
				film.textContent = `Rendering ${Math.round(t * 100)}%`;
				if (t < 1) animation = requestAnimationFrame(render);
				else recorder.stop();
			}
			recorder.start();
			render();
		} catch {
			finish();
			renderStatus.textContent =
				"Video recording is unavailable in this browser.";
		}
	};
