(() => {
	const root = document.documentElement;
	root.classList.add("js-ready");

	const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
	const siteNav = document.querySelector(".site-nav");
	const drawerBtn = document.getElementById("controls-drawer-btn");
	const drawerIconSwap = drawerBtn?.querySelector(".icon-swap");
	const drawerPanel = document.getElementById("world-controls-panel");
	const drawerInputs = [
		...(drawerPanel?.querySelectorAll("input, button") || []),
	];

	function setHour(hour) {
		root.dataset.hour = hour;
	}
	function setFinish(finish) {
		root.toggleAttribute("data-flat", finish === "frosted");
		root.toggleAttribute("data-solid", finish === "opaque");
		for (const input of document.querySelectorAll('input[name="finish"]')) {
			input.checked = input.value === finish;
		}
	}

	for (const input of document.querySelectorAll('input[name="hour"]')) {
		input.addEventListener("change", () => setHour(input.value));
	}

	for (const input of document.querySelectorAll('input[name="finish"]')) {
		input.addEventListener("change", () => setFinish(input.value));
	}

	function setDrawerOpen(open) {
		if (!drawerBtn || !drawerPanel) return;
		drawerBtn.setAttribute("aria-expanded", String(open));
		drawerIconSwap?.setAttribute("data-swapped", String(open));
		drawerPanel.dataset.open = String(open);
		drawerPanel.setAttribute("aria-hidden", String(!open));
		siteNav?.classList.toggle("is-menu-open", open);
		for (const el of drawerInputs) {
			el.tabIndex = open ? 0 : -1;
		}
	}

	if (drawerBtn && drawerPanel) {
		drawerBtn.addEventListener("click", () => {
			const open = drawerBtn.getAttribute("aria-expanded") !== "true";
			setDrawerOpen(open);
		});
		for (const link of document.querySelectorAll(".nav-links a")) {
			link.addEventListener("click", () => setDrawerOpen(false));
		}
		document.addEventListener("keydown", (event) => {
			if (
				event.key === "Escape" &&
				drawerBtn.getAttribute("aria-expanded") === "true"
			) {
				setDrawerOpen(false);
				drawerBtn.focus();
			}
		});
	}

	/* ========================================================================
	   3. LIVING ATMOSPHERE CANVAS, POINTER PARALLAX & SCROLL REVEAL
	   ======================================================================== */

	const heroSection = document.getElementById("hero");
	const heroParallax = document.getElementById("hero-parallax");
	const canvas = document.getElementById("atmosphere-canvas");

	if (heroSection && heroParallax) {
		heroSection.addEventListener("pointermove", (event) => {
			if (reducedMotion.matches || event.pointerType === "touch") return;
			const rect = heroSection.getBoundingClientRect();
			const nx = (event.clientX - rect.left) / rect.width - 0.5;
			const ny = (event.clientY - rect.top) / rect.height - 0.5;
			heroParallax.style.setProperty("--px", `${(-nx * 18).toFixed(1)}px`);
			heroParallax.style.setProperty("--py", `${(-ny * 12).toFixed(1)}px`);
		});
		heroSection.addEventListener("pointerleave", () => {
			heroParallax.style.setProperty("--px", "0px");
			heroParallax.style.setProperty("--py", "0px");
		});
	}

	if (canvas instanceof HTMLCanvasElement) {
		const ctx = canvas.getContext("2d");
		let width = 0;
		let height = 0;
		let rafId = 0;
		const motes = Array.from({ length: 28 }, (_, index) => ({
			x: ((index * 37) % 100) / 100,
			y: 0.48 + ((index * 29) % 48) / 100,
			radius: 1.1 + (index % 4) * 0.65,
			speedX: (index % 2 === 0 ? 1 : -1) * (0.002 + (index % 5) * 0.0007),
			phase: index * 0.85,
			kind: index < 14 ? "water" : "firefly",
		}));

		function resizeCanvas() {
			const rect = canvas.getBoundingClientRect();
			const dpr = Math.min(window.devicePixelRatio || 1, 2);
			width = Math.max(1, Math.floor(rect.width));
			height = Math.max(1, Math.floor(rect.height));
			canvas.width = width * dpr;
			canvas.height = height * dpr;
			if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		}

		let onLake = true;
		function drawAtmosphere(now) {
			if (!onLake || !ctx || reducedMotion.matches || document.hidden) {
				rafId = 0;
				return;
			}
			const t = now * 0.001;
			const hour = root.dataset.hour || "evening";
			ctx.clearRect(0, 0, width, height);

			for (const mote of motes) {
				if (mote.kind === "water") {
					const x =
						((mote.x + Math.sin(t * 0.35 + mote.phase) * 0.015 + 1) % 1) *
						width;
					const y = (0.64 + (mote.y - 0.48) * 0.55) * height;
					const pulse =
						0.25 + 0.75 * (0.5 + 0.5 * Math.sin(t * 1.4 + mote.phase));
					const len = (10 + mote.radius * 7) * (0.8 + 0.2 * pulse);
					const color =
						hour === "morning"
							? `rgba(255, 250, 232, ${(0.22 * pulse).toFixed(3)})`
							: hour === "night"
								? `rgba(186, 224, 255, ${(0.18 * pulse).toFixed(3)})`
								: `rgba(255, 206, 118, ${(0.24 * pulse).toFixed(3)})`;
					ctx.fillStyle = color;
					ctx.beginPath();
					ctx.ellipse(x, y, len, 1.35, 0, 0, Math.PI * 2);
					ctx.fill();
				} else {
					const x =
						((mote.x +
							t * mote.speedX +
							Math.sin(t * 0.7 + mote.phase) * 0.02 +
							10) %
							1) *
						width;
					const y =
						(0.28 +
							((mote.y + Math.cos(t * 0.55 + mote.phase) * 0.025) % 0.65)) *
						height;
					const glow =
						0.25 + 0.75 * (0.5 + 0.5 * Math.sin(t * 2.1 + mote.phase));
					const alpha =
						hour === "night"
							? 0.62 * glow
							: hour === "evening"
								? 0.34 * glow
								: 0.18 * glow;
					const grad = ctx.createRadialGradient(
						x,
						y,
						0,
						x,
						y,
						mote.radius * 4.2,
					);
					grad.addColorStop(0, `rgba(255, 208, 92, ${alpha.toFixed(3)})`);
					grad.addColorStop(1, "rgba(255, 208, 92, 0)");
					ctx.fillStyle = grad;
					ctx.beginPath();
					ctx.arc(x, y, mote.radius * 4.2, 0, Math.PI * 2);
					ctx.fill();
				}
			}

			rafId = requestAnimationFrame(drawAtmosphere);
		}

		function startAtmosphere() {
			if (reducedMotion.matches || document.hidden || rafId) return;
			resizeCanvas();
			rafId = requestAnimationFrame(drawAtmosphere);
		}

		window.addEventListener("resize", resizeCanvas);
		document.addEventListener("visibilitychange", () => {
			if (!document.hidden) startAtmosphere();
		});
		reducedMotion.addEventListener("change", () => {
			if (reducedMotion.matches && rafId) {
				cancelAnimationFrame(rafId);
				rafId = 0;
				ctx?.clearRect(0, 0, width, height);
			} else {
				startAtmosphere();
			}
		});
		new IntersectionObserver(([entry]) => {
			onLake = entry.isIntersecting;
			if (onLake) startAtmosphere();
		}).observe(heroSection);
		startAtmosphere();
	}
})();
