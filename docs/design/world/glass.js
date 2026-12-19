// Only filter the backdrop. Labels and hit targets stay in the foreground.
(() => {
	if (!CSS.supports("backdrop-filter", "url(#lens)") || !window.ResizeObserver)
		return;
	const ns = "http://www.w3.org/2000/svg";
	function svg(name, attrs) {
		const node = document.createElementNS(ns, name);
		for (const [key, value] of Object.entries(attrs))
			node.setAttribute(key, value);
		return node;
	}
	const definitions = svg("svg", { width: 0, height: 0, "aria-hidden": true });
	definitions.style.position = "absolute";
	document.body.append(definitions);

	// Red and green sample closer to the optical center across the entire face.
	// Blue varies diffusion with depth. Text-heavy surfaces scatter more light.
	function optics(width, height, radius, edge, scatter) {
		const canvas = document.createElement("canvas");
		canvas.width = width;
		canvas.height = height;
		const context = canvas.getContext("2d");
		const lens = context.createImageData(width, height);
		const light = context.createImageData(width, height);
		// Limit the field on long rails so type behind them stays recognizable.
		const spanX = Math.min(width * 0.064, edge);
		const spanY = Math.min(height * 0.064, edge);
		for (let y = 0; y < height; y++) {
			const py = y + 0.5 - height / 2;
			const v = (2 * py) / height;
			const dy = Math.max(0, Math.abs(py) - height / 2 + radius);
			for (let x = 0; x < width; x++) {
				const px = x + 0.5 - width / 2;
				const dx = Math.max(0, Math.abs(px) - width / 2 + radius);
				const distance = Math.sqrt(dx * dx + dy * dy);
				const depth = radius - distance;
				const i = (y * width + x) * 4;
				lens.data[i + 3] = 255;
				const u = (2 * px) / width;
				const t = 1 - Math.min(1, Math.max(0, depth) / edge);
				const roll = t * t;
				const dome = (1 - 0.18 * (u * u + v * v)) * (1 - roll);
				const nx = distance ? (Math.sign(px) * dx) / distance : 0;
				const ny = distance ? (Math.sign(py) * dy) / distance : 0;
				const bend = edge * (1.38 * (1 - Math.sqrt(1 - roll)) + 0.44 * roll);
				// Map +/- two edge widths to the displacement filter's channel range.
				const unit = 255 / (4 * edge);
				lens.data[i] = 127.5 - unit * (spanX * u * dome + nx * bend);
				lens.data[i + 1] = 127.5 - unit * (spanY * v * dome + ny * bend);
				lens.data[i + 2] =
					255 * scatter * (1 - roll) * (1 - 0.5 * (1 - scatter) * u * u);
				if (!t) continue;

				// Grazing light appears on opposing shoulders and fades on the sides.
				const angle = (nx + ny) * Math.SQRT1_2;
				const incident = angle < 0 ? 0.14 * (-angle) ** 5 : 0.085 * angle ** 6;
				const crest = Math.exp(-(((t - 0.82) / 0.2) ** 2));
				const falloff =
					0.64 + 0.36 * Math.cos((5 * px) / width + (3 * py) / height);
				light.data[i] = 208;
				light.data[i + 1] = 230;
				light.data[i + 2] = 255;
				light.data[i + 3] = 255 * incident * crest * falloff;
			}
		}
		function encode(pixels) {
			context.putImageData(pixels, 0, 0);
			return canvas.toDataURL();
		}
		return { map: encode(lens), light: encode(light) };
	}

	const filters = new Map();
	let serial = 0;
	const sizes = new ResizeObserver((entries) => {
		for (const { target } of entries) {
			const filter = filters.get(target);
			const width = target.offsetWidth;
			const height = target.offsetHeight;
			if (!filter || !width || !height) continue;
			const style = getComputedStyle(target);
			const corner = style.borderTopLeftRadius;
			const radius = Math.min(
				width / 2,
				height / 2,
				corner.endsWith("%") ? height / 2 : parseFloat(corner),
			);
			if (radius < 4 || width * height > 600000) {
				target.style.removeProperty("--bend");
				delete filter.dataset.size;
				continue;
			}
			const diffusion = parseFloat(style.getPropertyValue("--diffusion"));
			const scatter = parseFloat(style.getPropertyValue("--scatter"));
			const size = [width, height, radius, diffusion, scatter].join("-");
			if (filter.dataset.size === size) continue;
			filter.dataset.size = size;
			const edge = Math.min(16, radius * 0.6);
			const { map, light } = optics(width, height, radius, edge, scatter);
			const bounds = { x: 0, y: 0, width, height };
			filter.setAttribute("width", width);
			filter.setAttribute("height", height);
			const image = (href, result) =>
				svg("feImage", {
					...bounds,
					href,
					result,
					preserveAspectRatio: "none",
				});
			filter.replaceChildren(
				image(map, "surface"),
				svg("feDisplacementMap", {
					in: "SourceGraphic",
					in2: "surface",
					scale: edge * 4,
					xChannelSelector: "R",
					yChannelSelector: "G",
					result: "bent",
				}),
				svg("feGaussianBlur", {
					in: "bent",
					stdDeviation: diffusion,
					edgeMode: "duplicate",
					result: "soft",
				}),
				svg("feColorMatrix", {
					in: "surface",
					values: "0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0",
					result: "center",
				}),
				svg("feComposite", {
					in: "soft",
					in2: "center",
					operator: "in",
					result: "reading",
				}),
				svg("feComposite", {
					in: "reading",
					in2: "bent",
					operator: "over",
					result: "glass",
				}),
				image(light, "reflection"),
				svg("feComposite", {
					in: "reflection",
					in2: "glass",
					operator: "over",
				}),
			);
			target.style.setProperty("--bend", `url("#${filter.id}") blur(.52px)`);
		}
	});

	// Replies can add controls after first paint. Release their maps on replacement.
	function register(target) {
		if (filters.has(target) || !target.isConnected) return;
		const filter = svg("filter", {
			id: `lens-${++serial}`,
			filterUnits: "userSpaceOnUse",
			x: 0,
			y: 0,
			"color-interpolation-filters": "sRGB",
		});
		definitions.append(filter);
		filters.set(target, filter);
		sizes.observe(target, { box: "border-box" });
	}
	function release(target) {
		if (target.isConnected) return;
		sizes.unobserve(target);
		filters.get(target)?.remove();
		filters.delete(target);
		target.style.removeProperty("--bend");
	}
	function visit(node, apply) {
		if (!(node instanceof HTMLElement)) return;
		if (node.hasAttribute("data-lens")) apply(node);
		node.querySelectorAll("[data-lens]").forEach(apply);
	}
	visit(document.body, register);
	new MutationObserver((changes) => {
		for (const change of changes) {
			for (const node of change.removedNodes) visit(node, release);
			for (const node of change.addedNodes) visit(node, register);
		}
	}).observe(document.body, { childList: true, subtree: true });
})();
