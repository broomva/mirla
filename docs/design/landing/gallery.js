const slides = [
	["grove", "Lumbre", "Illustrated coffee bags and a handmade cup."],
	["abyss", "The Last Station", "A diver approaches a sunken railway station."],
	["instrument", "Astrarium", "A brass orrery with a lapis globe."],
	[
		"tide",
		"Tidal City",
		"A coastal district with bridges above tidal gardens.",
	],
];
const viewer = document.querySelector("#viewer");
let viewing = 0;
const zoom = viewer.querySelector(".zoom");
const art = viewer.querySelector(".art-scroll");
function setZoom(on) {
	art.classList.toggle("enlarged", on);
	zoom.setAttribute("aria-pressed", String(on));
	zoom.textContent = on ? "Fit image" : "Zoom in";
	if (on) {
		art.scrollLeft = art.scrollWidth * 0.7 - art.clientWidth / 2;
		art.scrollTop = (art.scrollHeight - art.clientHeight) / 2;
	}
}
zoom.addEventListener("click", () =>
	setZoom(!art.classList.contains("enlarged")),
);
function showArt(index) {
	setZoom(false);
	viewing = (index + slides.length) % slides.length;
	const [file, title, alt] = slides[viewing];
	const img = viewer.querySelector("img");
	img.src = `renders/${file}.webp`;
	img.alt = alt;
	viewer.querySelector("span").textContent = title;
	if (!viewer.open) viewer.showModal();
}
document.querySelector("#artwork").onclick = () => showArt(0);
viewer.querySelector(".close-viewer").onclick = () => viewer.close();
viewer.querySelector(".previous").onclick = () => showArt(viewing - 1);
viewer.querySelector(".next").onclick = () => showArt(viewing + 1);
viewer.addEventListener("keydown", (event) => {
	if (art.classList.contains("enlarged")) return;
	if (event.key === "ArrowLeft") showArt(viewing - 1);
	if (event.key === "ArrowRight") showArt(viewing + 1);
});
