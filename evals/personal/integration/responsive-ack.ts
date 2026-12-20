import { scripted } from "../../../apps/worker/handoff";

// Deliberately unhelpful response for the local destination control.
export const fresh = () => scripted(() => ({ kind: "answer", text: "Queued" }));
