const lake = document.querySelector(".lake");
const hero = lake.querySelector(".hero");
const origin = document.querySelector("#index-origin");
const index = document.querySelector("#chapters");
const links = [...index.querySelectorAll("a")];
const destinations = links.map((a) => document.querySelector(a.hash));
const tops = [...document.querySelectorAll(".nav-links a")];
const scenes = [...document.querySelectorAll(".passage")];
const clamp = (n) => Math.max(0, Math.min(1, n));
function ease(t) {
	const u = clamp(t);
	return u * u * (3 - 2 * u);
}
const spark = document.querySelector("#spark");
const ctx = spark.getContext("2d");
function glints(radius, progress) {
	if (!ctx) return;
	const { width, height } = spark;
	ctx.clearRect(0, 0, width, height);
	if (progress <= 0.3 || progress >= 0.96) return;
	const scale = Math.max(width, height);
	ctx.fillStyle = "#fff3c0";
	for (let i = 0; i < 420; i++) {
		const phase = i * 2.39996 + progress * 0.2;
		const spread = ((i * 17) % 101) / 100;
		const r = scale * (radius / 100 + 0.04 + spread ** 3 * 0.14);
		if (r <= 0) continue;
		const px = 0.54 * width + r * Math.cos(phase);
		const py = 0.44 * height + r * Math.sin(phase);
		const size = (1.25 + Math.sin(i * 37)) * (1 - spread * 0.6);
		ctx.globalAlpha =
			clamp(radius / 5 + 1) * (0.54 + 0.42 * Math.sin(i + progress * 32));
		ctx.beginPath();
		ctx.arc(px, py, size, 0, Math.PI * 2);
		ctx.fill();
		if (i % 9 === 0) {
			ctx.fillRect(px - 0.5, py - 5 * size, 1, 10 * size);
			ctx.fillRect(px - 4 * size, py - 0.5, 8 * size, 1);
		}
	}
}
let x, y, sticky, height;
function measure() {
	const rect = origin.getBoundingClientRect();
	x = origin.offsetParent.offsetLeft + origin.offsetLeft;
	y = origin.offsetParent.offsetTop + origin.offsetTop;
	spark.width = innerWidth;
	spark.height = innerHeight;
	hero.style.visibility = "visible";
	index.style.width = `${rect.width}px`;
	sticky = getComputedStyle(hero).position === "sticky";
	height = hero.offsetHeight;
	render();
}
function render() {
	const scroll = scrollY;
	const progress = sticky ? clamp(scroll / height) : 0;
	const docked = sticky && progress >= 0.41;
	const chapter = destinations.findLastIndex(
		(el) => el.getBoundingClientRect().top <= innerHeight * 0.48,
	);
	index.classList.toggle("docked", docked);
	if (sticky) {
		lake.style.setProperty("--lake-progress", progress);
		lake.style.setProperty("--ink-opacity", 1 - ease(progress / 0.31));
		const radius = -11 + 94 * ease((progress - 0.3) / 0.68);
		lake.style.setProperty("--radius", `${radius}vmax`);
		if (progress < 1 || !spark.hidden) glints(radius, progress);
		spark.hidden = progress >= 1;
		hero.style.visibility = progress >= 0.99 ? "hidden" : "visible";
		document
			.querySelector("#studio")
			.style.setProperty(
				"--flash",
				Math.sin(Math.PI * clamp((progress - 0.3) / 0.65)),
			);
	}
	links.forEach((link, i) => {
		const move = ease((progress - i * 0.03) / 0.32);
		const left = x + (12 - x) * move;
		const top = y + (height * 0.5 - 88 - y) * move;
		link.style.transform = `translate3d(${left}px,${top}px,0)`;
		link.querySelector("span").style.opacity = docked ? "" : 1 - ease(move);
		if (i === chapter) link.setAttribute("aria-current", "location");
		else link.removeAttribute("aria-current");
	});
	const status =
		document.querySelector("#status").getBoundingClientRect().top <=
		innerHeight * 0.45;
	tops.forEach((a, i) => {
		if (i === (status ? 4 : chapter))
			a.setAttribute("aria-current", "location");
		else a.removeAttribute("aria-current");
	});
	for (const scene of scenes) {
		const rect = scene.getBoundingClientRect();
		const delta = rect.height - height;
		const exit = sticky ? clamp(-rect.top / delta) : 0;
		const reveal = ease(1 - rect.top / height);
		scene.style.setProperty("--exit", exit);
		scene.style.setProperty("--reveal", reveal);
		scene.style.setProperty("--caption", 1 - ease(exit * 2));
		scene.style.setProperty("--cut", `${100 - exit * 70}%`);
		scene.inert = exit > 0.55;
	}
}
window.addEventListener("scroll", render, { passive: true });
window.addEventListener("resize", measure);
matchMedia("(prefers-reduced-motion: reduce)").addEventListener(
	"change",
	measure,
);
document.fonts.ready.then(measure);
measure();
