import { sha256Hex } from "./protocol.mjs";

// Synthetic canaries only. Keep the offending body out of assertion diagnostics.
export function assertNoPrivateBody(value) {
	if (
		/mirla-artifact\/1|source_sha256=|Hall B|Verify workspace digest|itinerary\.txt|Read the published workspace revision|confirm the (SHA-256 )?digest before reporting/i.test(
			JSON.stringify(value),
		)
	)
		throw Error("Unexpected private content");
}

function validProjection(value) {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== 1 ||
		typeof value.verified !== "boolean"
	)
		return false;
	return Object.hasOwn(value, "verified");
}

export function checkProjection(value) {
	if (!validProjection(value)) throw Error("Unexpected private tool result");
}

export function verifiedResponse(response) {
	return (
		response?.ok === true &&
		validProjection(response.data) &&
		response.data.verified
	);
}

// Synthetic tool handles are UUIDv4. Message metadata may have its own IDs.
const handlePattern =
	/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}/i;
const recallMarker = "scoped-recall-confirmed";
export function checkInstructions(prompt, issuedHashes = []) {
	const ids = JSON.stringify(prompt).matchAll(
		new RegExp(handlePattern.source, "gi"),
	);
	for (const [id] of ids) {
		if (issuedHashes.includes(sha256Hex(id.toLowerCase())))
			throw Error("Issued handle in transient prompt");
	}
	let confirmed = false;
	for (const message of prompt) {
		const { content, ...metadata } = message;
		if (
			message.role === "system" &&
			handlePattern.test(JSON.stringify(content))
		)
			throw Error("Handle in temporary instructions");
		if (JSON.stringify(metadata).toLowerCase().includes(recallMarker))
			throw Error("Recall marker outside system content");
		const markers = JSON.stringify(content)?.match(
			new RegExp(recallMarker, "gi"),
		);
		if (!markers) continue;
		if (message.role !== "system" || typeof content !== "string")
			throw Error("Recall marker outside system content");
		if (markers.some((marker) => marker !== recallMarker))
			throw Error("Recall marker has unexpected casing");
		confirmed = true;
	}
	return confirmed;
}

export function checkSnapshot(snapshot, handles = []) {
	assertNoPrivateBody(snapshot);
	const saved = JSON.stringify(snapshot).toLowerCase();
	if (handles.some((handle) => saved.includes(handle.toLowerCase())))
		throw Error("Handle captured in snapshot");
	if (saved.includes(recallMarker))
		throw Error("Recall confirmation persisted");
}

export function checkDescriptions(tools, { authorizedRead = false } = {}) {
	if (authorizedRead) {
		const offered = new Set(tools.map((tool) => tool.name));
		if (
			tools.length !== catalogNames.size ||
			[...catalogNames].some((name) => !offered.has(name.replace(".", "_")))
		)
			throw Error("Unexpected read catalog");
	}
	const serialized = JSON.stringify(tools);
	if (serialized.toLowerCase().includes(recallMarker))
		throw Error("Recall marker outside system content");
	if (handlePattern.test(serialized))
		throw Error("Unexpected private tool description");
	let memoHit;
	for (const tool of tools) {
		const prefix = `Authorized synthetic private check: ${tool.name.replace("_", ".")} `;
		const hit = tool.description === `${prefix}memo-hit`;
		if (!hit && tool.description !== `${prefix}memo-fill`)
			throw Error("Unexpected private tool description");
		if (memoHit !== undefined && memoHit !== hit)
			throw Error("Inconsistent private tool memo state");
		memoHit = hit;
	}
	return memoHit ?? false;
}

const catalogNames = new Set([
	"workspace.read",
	"memory.search",
	"skills.discover",
	"skills.load",
	"computer.run",
]);
export function validCatalog(response) {
	if (response?.ok !== true) return false;
	const rows = response.data;
	if (!Array.isArray(rows) || rows.length > catalogNames.size) return false;
	const names = new Set();
	const handles = new Set();
	for (const row of rows) {
		if (
			!row ||
			typeof row !== "object" ||
			Array.isArray(row) ||
			Object.keys(row).length !== 2 ||
			!catalogNames.has(row.name) ||
			typeof row.handle !== "string" ||
			!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
				row.handle,
			) ||
			names.has(row.name) ||
			handles.has(row.handle)
		)
			return false;
		names.add(row.name);
		handles.add(row.handle);
	}
	return true;
}
