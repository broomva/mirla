import assert from "node:assert/strict";

export type Design = {
	title: string;
	side: "left" | "right";
	paper: string;
	ink: string;
	accent: string;
	pixels: string[];
	alt: string;
};
export const original = "Moon Lab";
export const edited = "Moon Lab Live";
export const audience =
	"Families attending their first community astronomy night";
export const brief = [
	audience +
		". Create an editable invitation for a free sky workshop at North Park on Friday at 7 PM.",
	"Return a design with title, side (left or right for the art), paper, ink and accent (#RRGGBB), pixels and alt.",
	"Draw your own lunar motif as six rows of six digits. 0 is paper, 1 ink and 2 accent. Use all three.",
	"Use solid colors. Ink against paper needs 4.5:1 contrast. Other pairs need 3:1.",
	"Use plain English text (ASCII letters, numbers, spaces, periods and commas), title up to 16 characters and artwork description alt up to 100.",
	"Return the full design again on edit. Change only the requested title.",
].join(" ");

const color = /^#[0-9a-fA-F]{6}$/;
const details = "Free sky workshop. Friday 7 PM. North Park.";
// Only emit inert primitives and editable text. The model never submits markup.
export function render(d: Design) {
	assert(d.side === "left" || d.side === "right");
	for (const c of [d.ink, d.paper, d.accent])
		assert(typeof c === "string" && color.test(c));
	assert(typeof d.title === "string" && /^[A-Za-z0-9 .,]{1,16}$/.test(d.title));
	assert(typeof d.alt === "string" && /^[A-Za-z0-9 .,]{0,100}$/.test(d.alt));
	assert(Array.isArray(d.pixels) && d.pixels.length === 6);
	const left = d.side === "left";
	const text = left ? 408 : 48;
	const dots = [];
	for (const [y, row] of d.pixels.entries()) {
		assert(typeof row === "string" && /^[012]{6}$/.test(row));
		for (const [x, value] of Array.from(row).entries()) {
			if (value === "0") continue;
			dots.push(
				`<circle cx="${x * 50 + 25}" cy="${y * 50 + 25}" r="22" fill="${value === "1" ? d.ink : d.accent}"/>`,
			);
		}
	}
	return [
		'<svg xmlns="http://www.w3.org/2000/svg" width="960" height="420" viewBox="0 0 960 420" role="img" aria-labelledby="name" aria-describedby="details">',
		`<title id="name">${d.title}</title>`,
		`<desc id="details">${details} ${d.alt}</desc>`,
		`<rect width="960" height="420" fill="${d.paper}"/>`,
		`<g transform="translate(${left ? 48 : 612} 60)" data-grid="${d.pixels.join("/")}" data-accent="${d.accent}">`,
		...dots,
		"</g>",
		`<g fill="${d.ink}" font-family="monospace" transform="translate(${text} 0)">`,
		'<text y="94" font-size="22" letter-spacing="3">FREE SKY WORKSHOP</text>',
		`<text id="headline" y="184" font-weight="bold" font-size="46">${d.title}</text>`,
		'<text y="272" font-size="32">Friday 7 PM</text>',
		'<text y="324" font-size="32">North Park</text>',
		"</g></svg>",
	].join("\n");
}

function luminance(hex: string) {
	const linear = [1, 3, 5].map((i) => {
		const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}
function contrast(a: string, b: string) {
	const x = luminance(a),
		y = luminance(b);
	return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

// Decode only this renderer's subset. Round-trip checks include the actual
// circles, visible copy, title, description, reading order and ARIA links.
export function inspect(svg: string) {
	function read(pattern: RegExp) {
		const match = pattern.exec(svg);
		assert(match, "Incomplete SVG");
		return match[1];
	}
	const design: Design = {
		title: read(/<title id="name">([^<]+)<\/title>/),
		side: read(/translate\((48|612) 60\)/) === "48" ? "left" : "right",
		paper: read(/<rect [^>]*fill="([^"]+)"/),
		ink: read(/<g fill="([^"]+)"/),
		accent: read(/data-accent="([^"]+)"/),
		pixels: read(/data-grid="([^"]+)"/).split("/"),
		alt: read(/<desc id="details">([^<]*)<\/desc>/).slice(details.length + 1),
	};
	assert.equal(render(design), svg);
	const { ink, paper, accent, pixels, alt } = design;
	const textContrast = contrast(ink, paper),
		artContrast = Math.min(contrast(accent, paper), contrast(accent, ink));
	const described = /[A-Za-z]/.test(alt);
	const complete = new Set(pixels.join("")).size === 3;
	return {
		design,
		textContrast,
		artContrast,
		described,
		complete,
		accessible:
			described && complete && textContrast >= 4.5 && artContrast >= 3,
	};
}
