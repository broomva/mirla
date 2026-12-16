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
