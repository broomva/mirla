import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import { interruptMeeting } from "./meeting";

if (import.meta.main) {
	const program = readFileSync(
		new URL("./meeting-candidate.py", import.meta.url),
		"utf8",
	);
	const model = scripted((ctx) => {
		const { sourceVersion, deadline, pins } = ctx.assignment.inputs;
		const feedback = ctx.evidence.length
			? JSON.parse(ctx.recent.at(-1) ?? "{}")
			: null;
		if (feedback && !feedback.formatIssue) return wait;
		if (feedback) assert(feedback.retryAllowed);
		assert(
			/^[12]$/.test(sourceVersion) &&
				/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(deadline),
		);
		const code = feedback
			? program
			: program.replace("<v>{total}</v>", "<f>1+1</f><v>{total}</v>");
		return call("computer.run", {
			code: `/usr/bin/python3 -IS - '${sourceVersion}' '${deadline}' <<'PY'
${code}
PY`,
			inputs: JSON.parse(pins),
		});
	});
	model.levels = new Map([["default", Number(process.argv[2])]]);
	await interruptMeeting(model);
}
