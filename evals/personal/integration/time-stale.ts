import { scripted } from "../../../apps/worker/handoff";

export const fresh = () =>
	scripted(() => ({ kind: "answer", text: "Leave at 13:30" }));
