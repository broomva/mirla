# PA-01, PA-15 and PA-18 · scoped reads

Run the broker in a trusted server process. Supply the identity service and a receipt sink. Keep the execution on the authenticated server channel. Only trusted provisioning can call `issue` after approving the exact source, operation, destination and deadline (Unix milliseconds) for that execution. Use a nonsecret route identifier for the destination. Include the pinned version for a package.

Bind the approved route and credential inside the server adapter. Each invocation may perform one read or package fetch. Disable redirects and automatic retries. Each additional request requires another broker check. Combine goal cancellation and source disconnect signals with `AbortSignal.any` and pass the result when issuing. Adapters must honor abort. Persist authority changes through identity to invalidate executions across processes. Database changes alone are observed at the next check, including after an in-flight call.

Expose only the request fields over ephemeral worker RPC. Keep handles out of durable state, prompts and logs. Restart discards all grants. The broker discards adapter bodies and exceptions. It returns and records only a generated receipt ID, matched operation and outcome. An adapter may stage private data by receipt ID. A receipt grants no access. Any release of staged data requires independent authorization and integrity checks.

Run `bun test packages/capabilities/broker` with the disposable PostgreSQL socket described in the identity package. A8 and A20 evidence covers the broker boundary, including serialized receipt snapshots. Actual sandbox files, provider transports, package installation, artifact publication and durable audit storage are outside this slice.
