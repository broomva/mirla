// Synthetic canaries only. Keep the offending body out of assertion diagnostics.
export function assertNoPrivateBody(value) {
	if (
		/mirla-artifact\/1|source_sha256=|Hall B|Verify workspace digest|itinerary\.txt|Read the published workspace revision|confirm the (SHA-256 )?digest before reporting/i.test(
			JSON.stringify(value),
		)
	)
		throw Error("Unexpected private content");
}

export function checkProjection(value) {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== 1 ||
		typeof value.verified !== "boolean"
	)
		throw Error("Unexpected private tool result");
}

export function checkDescriptions(tools) {
	for (const tool of tools) {
		const prefix = `Authorized synthetic private check: ${tool.name.replace("_", ".")} `;
		if (
			tool.description !== `${prefix}memo-hit` &&
			tool.description !== `${prefix}memo-fill`
		)
			throw Error("Unexpected private tool description");
	}
}

const catalogNames = new Set([
	"workspace.read",
	"memory.search",
	"skills.discover",
	"skills.load",
	"computer.run",
]);
export function validCatalog(rows) {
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
