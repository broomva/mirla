import { extname, resolve, sep } from "node:path";

const designRoot = resolve(import.meta.dir, "..");
const requestedPort = Number(Bun.argv[2] ?? "4173");

const mimeTypes: Record<string, string> = {
	".css": "text/css; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".mp4": "video/mp4",
	".png": "image/png",
	".svg": "image/svg+xml",
	".webp": "image/webp",
	".woff2": "font/woff2",
};

function safePath(urlPath: string): string | null {
	const decoded = decodeURIComponent(urlPath);
	const relative =
		decoded === "/" || decoded === "/landing" || decoded === "/landing/"
			? "landing/index.html"
			: decoded.replace(/^\/+/, "");
	const candidate = resolve(designRoot, relative);
	if (
		candidate !== designRoot &&
		!candidate.startsWith(`${designRoot}${sep}`)
	) {
		return null;
	}
	return candidate;
}

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: Number.isFinite(requestedPort) ? requestedPort : 4173,
	async fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === "/" || url.pathname === "/landing") {
			return Response.redirect(new URL("/landing/", url), 302);
		}
		const target = safePath(url.pathname);
		if (!target) {
			return new Response("Forbidden", { status: 403 });
		}
		const file = Bun.file(target);
		if (!(await file.exists())) {
			return new Response("Not found", { status: 404 });
		}
		const contentType =
			mimeTypes[extname(target).toLowerCase()] ?? "application/octet-stream";
		return new Response(file, {
			headers: {
				"Content-Type": contentType,
				"Cache-Control": "no-store",
			},
		});
	},
});

const landingUrl = `http://${server.hostname}:${server.port}/landing/`;
console.log(`Mirla landing prototype ready at ${landingUrl}`);
console.log(
	`Design catalog available at http://${server.hostname}:${server.port}/design-system.html`,
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => {
		server.stop(true);
		process.exit(0);
	});
}
