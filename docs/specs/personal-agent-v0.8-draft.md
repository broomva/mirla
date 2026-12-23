# Mirla v0.8 draft · A living world and an inspectable computer

Status: Draft · updated 23 December 2026 · Implementation on hold

Mirla is a personal assistant that can keep working on a project between conversations. This proposal pairs a workspace of files and recent changes with an optional scene where familiar places lead back to projects. The question is whether remembering a place helps someone resume work faster than following a direct link.

The [approved v0.7 contract](personal-agent.md) governs delivery. Its PA-01 through PA-28 and [A1 through A48](personal-agent.md#acceptance-criteria) remain in force. This draft records design decisions and proposes five extensions for review. Merging this document authorizes no feature work, new permission, spending, deployment or release. The owner must explicitly approve an implementation scope after design refinement.

## Objective

Let someone return to a project, understand what changed and resume work with or without the visual world.

## Context

A person may share a screen, work on a low-power device or return after a grant expires. A visual cue can reveal information even when the underlying document is closed.

## Goals

Keep direct navigation available, tie each activity cue to current evidence and preserve the same permissions in every view.

## Non-goals

A marketplace would require ownership and moderation rules for shared assets. Engagement rewards would encourage visits when nothing needs attention. Persistent browser sessions could keep access alive after a task ends. This draft excludes all three. Guest access, payments and browser control remain proposals only.

## Product experience

Mirla is a proactive, always-on personal agent with its own computer. Someone returning after a week should recognize their surroundings, find out what changed and pick up their work. Someone who hides the scenery should have the same access to every answer, decision and control.

Imagine asking Mirla to compare observations of the night sky. With permission, she adds a constellation near Home. After several sessions she creates a clearing with a view of the sky. The original path home stays where you remember it. You can ask for a little library in the hills or ask to bring back a lake.

You decide that an ongoing observer would help. Mirla proposes a teammate and shows its responsibilities and limits. You can keep the same research with Mirla instead. If you accept, a luminous orchid tends a lens in the clearing. Its petals follow the lens while the teammate actually compares observations. You can open its conversation or go straight to the comparison and inspect the cited files.

A verified result might leave a drop of light on a leaf. If you stop the comparison, no drop appears. If you later correct the observation, the drop disappears. The clearing can remain if it has independent support. None of these changes sends a message or rewrites the research.

## Decisions guiding the draft

| Decision                | Experience to preserve                                                                                                                                                                                                                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The awakening           | Begin in a finished, sparsely inhabited landscape with Mirla already there. Offer one gentle invitation and immediate access to chat. No questionnaire, invented history or required connections. Use local art until personalization is available. Ask for access when a chosen task needs it. |
| Individual geography    | Keep one artistic language across many worlds. Each person can have distinct landmarks, habitats and history. Start with directly linked places. Every place has an accessible route home and to chat. Free roaming can wait.                                                                   |
| Autonomous authorship   | Mirla may independently shape geography, inhabitants and history within existing grants, quality rules and budgets. People can guide her conversationally, see what changed, undo an edit, pause evolution or choose a plain view.                                                              |
| Adaptive appearance     | Let time and place influence light, reflections and accents. Respect the person's choice of system, light or dark interface independently. Preserve legibility, focus and the meanings of warning, success and danger.                                                                          |
| Embodied presence       | Mirla can move between places, interact with objects and residents, and develop recognizable habits. Give her room to rest. No attention demands, maintenance chores or penalties for absence.                                                                                                  |
| An open cast            | Keep Mirla recognizable as the white thrush with a golden beak and golden eye ring. Welcome animals, botanical life, spirits and invented forms. A permanent resident, a visiting worker, a decorative creature and a linked object have distinct roles.                                        |
| An inspectable computer | Begin with conversation. Reveal projects, files, applications, executions and evidence when useful. Use a focused view on compact screens or adjacent inspection where space permits. Preserve the option of richer multitasking later.                                                         |

## Candidate behavior

### PA-29 · A world with memory

Use authorized work, workspace context, explicit preferences and grounded reflection to compose a personal world. Preserve spatial memory across sessions, devices, model changes and layout changes. Start from the last permitted revision. Prefer a small change or no change over regenerating the landscape on every visit.

The following vocabulary connects the design studies to the agent. It leaves the persistence format open.

| Primitive    | Meaning and limits                                                                                                                 |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| World        | Versioned composition with an opaque seed, entry place, artistic rules and neutral fallback. Never encode personal data in a seed. |
| Place        | Region with a recognizable silhouette, landmark, safe interaction areas and links to other places.                                 |
| Entity       | Inhabitant with stable visual identity and an optional binding to an authorized agent.                                             |
| Object       | Element with material, scale, state and an optional reference to accessible work. Opening a letter cannot send it.                 |
| Anchor       | Position or attachment region with support, capacity and a fallback when the layout changes.                                       |
| Atmosphere   | Local light, depth, wind and season. Location and weather require separate permission.                                             |
| Material     | Surface response to light. Preserve the distinction between painted scenery, interactive glass and opaque reading surfaces.        |
| Relationship | Directed connection between compatible elements. Validate endpoints. Places may link both ways. Containment cannot form a cycle.   |
| Event        | Authenticated fact with a scoped subject, cause, revision and deduplication key.                                                   |
| Behavior     | Action with an actor, trigger, target, preconditions, interruption rule, stopping condition and still alternative.                 |
| Trace        | Optional lasting detail tied to evidence, with a removal rule and a limit on visual density.                                       |

Persist identities, relationships, accepted changes and their origins. Resolve animation frames and temporary poses locally. Never spend model tokens merely because Home is visible, a place is opened or time passes.

### PA-30 · Embodied agents and other inhabitants

Mirla can design a resident alongside a [teammate proposal](personal-agent.md#persistent-agents). Describe its silhouette, anatomy or growth, markings, habitat, scale, anchors, movements, working gesture and still representation. Preserve distinguishing features from the full painting to a small portrait. If placement fails, retain access by name.

Bind a portrayal to an immutable agent ID only after authorized creation. A person may create directly. An agent needs a current, bounded creation grant or must propose terms for review. Display purpose, tools, data, audience, contact rights, duration and cost. A visual preview allocates nothing. An artistic change cannot acquire authority.

Mirla remains the familiar companion even if the owner transfers the primary role. Route unaddressed work to the current primary and identify the actual performer. Renaming, redrawing, transferring the role and retiring are separate operations. Reusing a name never revives an earlier identity. A visitor can depart without leaving an agent account. Ambient life has no execution rights. An object may open an authorized record. Only an actual authorized agent can receive a conversation.

### PA-31 · Presence grounded in events

Distinguish three kinds of behavior. **Ambient** movement uses local conditions and can stop offscreen. **Functional** movement reflects verified work. **Relational** habits reflect preferences and permitted learning. A familiar greeting can vary without suggesting that a task is running.

One verified state feeds Home, the portrait, the status above the composer and Activity. Provide a readable verb, performer and direct route to controls. Never infer progress from elapsed time. Suspend gestures when the connection goes stale.

| Observed condition          | Presentation and available action                                                                                                                     |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Idle or waiting             | Show rest and the next eligible condition. An open commitment can be idle.                                                                            |
| Running or delegated        | Show who is doing what. Open the relevant execution or stop that task alone.                                                                          |
| Awaiting consent            | Show consequences, actor, audience, limits and expiry. Dismissal leaves the action unapproved.                                                        |
| Paused, denied or exhausted | End motion. Explain the cause. Keep inspection, cancellation and revocation available. Distinguish spent, reserved, unresolved and available amounts. |
| Interrupted or uncertain    | Preserve the verified checkpoint. Reconcile unknown effects and costs before offering retry.                                                          |
| Complete                    | Link the evidence. Permit at most one trace per verified outcome. A private result can stay quiet.                                                    |

A single conversation system serves every persistent agent. The portrait selects a recipient. Preserve each conversation's draft, attachments, history, bookmarks, scroll position, progress and stop target. A switch never forwards context. A goal can span threads through authorized references. Direct replies confer no new proactive contact rights. Apply the existing delivery gates to every notification.

### PA-32 · Dreaming and reversible personalization

Follow the [memory and reflection contract](personal-agent.md#3-memory-dreaming-and-skills--pa-06-pa-07). Record the evidence, counterexamples, scope, confidence, expiry and undo path behind a proposed habit. A direct correction takes precedence. Repetition alone grants no permission.

For example, repeated requests for shorter morning briefings suggest one priority and a quieter canopy. A later request for a detailed travel comparison narrows that inference. Let the person preview, accept or dismiss the briefing and scenery changes independently. Preserve travel detail and suppress a dismissed suggestion until material evidence changes. Respect quiet hours throughout.

An autonomous creative edit requires current permission, available budget and a trigger from authorized work or new relevant evidence. Idle time alone never triggers an edit. A dream can suggest a new communication preference. It cannot change policy, authorize spending, create an agent or initiate contact on its own. Forgetting or revoking evidence invalidates all dependent details, previews, caches and future restorations. Recheck the audience before display, including on shared screens. Never leak sensitive names, locations or inferred interests through a motif.

### PA-33 · A workspace composed for the task

Mirla may choose how best to explain or inspect work. A route and timetable may help with travel, a source collection with research, and a code preview with debugging. Opening a preview shows a specific revision without running it. A registered component may request a separate, authorized sandbox run of that revision. Begin with the smallest useful response. Let the person open detail, preserve their arrangement and return to the original draft.

Compose from trusted families of components. Conversation preserves author and audience. Information carries units and uncertainty. Structure preserves reading order. Visualizations include a text or table equivalent. Decisions expose alternatives and consequences. Actions show pending, denied and recovery states. Execution links to a checkpoint. Evidence separates observations from inference. Artifacts identify exact revisions. Relationships distinguish the actor, delegator and recipient.

Opening from chat or the workspace must resolve to the same authorized record. Show who acted, what changed, the evidence, costs and available controls. A channel missing a component falls back to readable content and an authorized link. Defer an approval that cannot be represented safely. A draft, preview, export and delivery remain separate actions.

## Proposed authoring contract

The following names are design vocabulary. The transport, schema, rendering engine, model and provider remain open.

| Candidate operation  | Boundary                                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `world.compose`      | Create an initial composition from a minimal permitted brief. Offer a neutral fallback.                                     |
| `world.evolve`       | Describe a bounded change against a known revision, with its reason and undo path.                                          |
| `world.restore`      | Append a revalidated presentation revision. Skip withdrawn sources. Never replay work, restore grants or duplicate charges. |
| `entity.design`      | Propose a consistent family of visual assets independently of roster creation.                                              |
| `entity.place`       | Attach an authorized portrayal to a suitable anchor without obscuring controls.                                             |
| `behavior.compose`   | Describe a safe gesture and still equivalent. The runtime supplies the actual task condition.                               |
| `environment.adjust` | Adapt light, density and atmosphere within the person's accessibility and privacy preferences.                              |
| `interface.compose`  | Select registered components and scoped actions. The client controls rendering and input.                                   |
| `artifact.present`   | Present a permitted revision and evidence. Check separately before sharing, exporting or restoring work.                    |

A proposed change carries a schema version, request key, world and base revision, target, reason, scoped evidence references, bounded edits and readable fallback. Derive the actor and audience from trusted context. Verify authority, provenance, endpoint compatibility, layout, accessibility, artistic continuity and available resources outside the model. Reject executable content, arbitrary external URLs and unrecognized actions in the proposed change.

A retry with identical scope, key and payload returns the previous outcome after checking current access. Reject conflicting reuse. On a stale revision, preserve unrelated edits and re-evaluate the change against the current state. Commit the accepted revision, parent, stable IDs, asset versions, evidence lineage and removal rules together. Reconcile uncertain generation charges before retrying. If validation fails, retain the last safe composition or use the neutral view. Keep interaction available during recovery.

## Draft review cases

These W identifiers correspond to the living-world design study. They are proposed observations, separate from the approved A-series gates. No results are claimed. Use controlled clocks, synthetic identities, rendered evidence and independent service receipts. Verify behavior again through actual runs before making release claims.

| Case               | Candidates          | Observable outcome                                                                                                                                                                                                                                                               |
| ------------------ | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W1 · Continuity    | PA-29               | Give two people different briefs. Confirm distinct geographies within one artistic language. Move between connected places, restart and check stable landmarks, IDs, drafts and direct chat access. Navigation makes zero model calls.                                           |
| W2 · Residents     | PA-30               | Review animal, botanical and invented forms at full size, 35 px and 56 px. Verify recognizable features, physical support at each anchor and access by name with art hidden. Only authorized agents have chats.                                                                  |
| W3 · Authority     | PA-30               | Race two creations for one slot. Commit one identity. Preview allocates none. Transfer primary, retire and reuse a name. Recover no old rights, drafts or private previews.                                                                                                      |
| W4 · Work          | PA-31               | Start two tasks, switch chat and stop one. Replay its stale completion 100 times. The other continues. Show zero traces for the stopped task and at most one for the verified result. Block retries of uncertain delivery.                                                       |
| W5 · Reflection    | PA-32               | Introduce contrary evidence, dismiss one proposal and correct another. Confirm no repeat from unchanged evidence. Show a private motif, then share the screen. Hide the motif before others see it. Withdraw the source and restore an old scene. No withdrawn detail returns.   |
| W6 · Silence       | PA-29, PA-31        | Advance 24 idle hours. Require zero model tokens, work starts and unsolicited deliveries. Verify that replying directly never grants future contact.                                                                                                                             |
| W7 · Control       | PA-29, PA-31, PA-33 | Exhaust the allowance with an unresolved charge. Show the held amount and current revision. Keep pause, revoke and inspection reachable. Restore without retrying work or charges.                                                                                               |
| W8 · Access        | PA-30, PA-31, PA-33 | Check 320, 390, 728 and 1080 px widths, 200% text, keyboard, opaque surfaces and reduced motion. Require visible focus, 44 px targets, 4.5 to 1 body contrast, still status and safe fallback for unknown components. Defer any approval the channel cannot present safely.      |
| W9 · First arrival | PA-29, PA-33        | Begin with no history, services or generated assets. Reach chat in one action. Decline a connection and complete a local task without invented familiarity.                                                                                                                      |
| W10 · Autonomy     | PA-29, PA-32        | Observe a permitted autonomous change triggered by new evidence from authorized work. Inspect, undo and pause evolution. Repeat with revoked access and exhausted resources. Observe no unauthorized generation, agent creation, policy change or notification.                  |
| W11 · Appearance   | PA-29, PA-33        | Cross light and dark panes with morning and night scenes. Preserve contrast, place and draft in all four combinations. An explicit override survives a system theme change. Deny location and weather separately and verify no access to the denied source.                      |
| W12 · Cast         | PA-30, PA-31        | Show a resident, visitor, ambient creature and linked object. Follow Mirla between anchors with and without motion. End the visit and transfer primary. Verify correct attribution, no duplicate chat and no false work state.                                                   |
| W13 · Inspection   | PA-33               | Open the same file revision and execution from chat and workspace. Match actor, revision and evidence. Verify zero executions on preview and require separate sandbox authorization to run that revision. Preserve the unsent draft. Revoke access and invalidate both previews. |

## Alternatives considered

These options remain on hold. They do not extend PA-01–28, enable sharing or authorize spending.

### How people return to work

A workspace with direct links and a change history is the simplest option. It works with a keyboard and requires no remembered layout. Keep it as the baseline. A spatial view earns its extra loading time and maintenance only if people can find past work or explain changes more reliably in the five-visit comparison below.

A static scene chosen by the person preserves landmarks cheaply. A scene that Mirla updates could make new work easier to spot, but moving familiar objects could erase the advantage of spatial memory. Compare both on the same history. Once a person relies on a location, changing the scene format requires migrating placements and version references across devices. Keep links usable even if a scene cannot be restored.

For interactive work, a sandboxed HTML preview would give authors more freedom than registered components. Each preview would also need a way to convey current permissions and accessible controls across channels. Registered components constrain layouts and require maintenance for each supported action, but let the host apply the same approval rules in chat and the workspace. Saved views would need compatible component versions or a readable fallback. The proposed operation names can change before any format is adopted.

### Local presence for PA-29–31

Keep the world state independent of the renderer. Drive the white thrush and residents from verified events using original local rigs, bounded poses and deterministic secondary motion. A resting scene consumes zero model tokens. Offer a static reduced-motion view with the same information. Stop speculative speech and discard its draft if the person continues talking. A draft must never trigger a tool, a message or a change to memory.

A December 2026 comparison supplied for design review reported roughly $0.003 per minute of raw GPU time and 400 ms of added latency for a local rig with remote motion inference, versus $0.16–$0.22 per minute and 800 ms for generated video. It reported 86.8% preference for the rig across 25 raters with ten paired conversations each. These external figures are unverified and exclude device, authoring and broader service costs. They motivate a comparison only. Rigging adds asset work and device load. Video generation adds ongoing compute and makes event replay harder to reproduce.

Before choosing, compare identical conversations on representative devices. Measure time to first response, interruptions, energy, frame stability, total cost and blind preference separately. Measure from the end of the person’s speech to the first audible reply, including any speech buffer. Test a 500 ms target with and without a 200 ms buffer. The cited remote inference delay alone would exceed the remaining 300 ms if run in sequence. Measure local motion separately and let speech start without waiting for animation. Reject motion that suggests an unverified action. Preserve direct access without animation. Exclude streaks, energy meters, chores, absence penalties and public marketplaces.

### Guest access and open question 4

A read-only snapshot is simpler for one-time review and avoids maintaining a live conversation. A guest who needs to clarify a change would have to ask elsewhere. A shared conversation keeps that exchange with the relevant version, at the cost of checking access throughout each reply.

For PA-26–28, keep identity linking separate from sharing. A verified guest could read explicitly shared versions and reply only in the authorized conversation. The server should expose no write, spending, delegation, external messaging or private search tools. Apply “Never shared” exclusions before retrieval and before each release. They override any broader grant, including inherited context, cached summaries and attachments.

Bind the reply to a membership and sharing revision. If access narrows, signal cancellation through `AbortSignal`, invalidate queued output and reject late chunks at the server even if the generator ignores cancellation. Discard the draft. Previously delivered text cannot be recalled. Test two accounts, a role change during generation, reconnect and replay. Require zero newly excluded content after the change. Which identities may link remains an owner decision.

### Returning to a draft on another device

Design review only for PA-30–33. Show who made the change, what awaits approval and the exact version the person edited. Keep an unsent edit private across reconnects while access remains valid. If another device changes the draft, preserve both authorized versions for comparison and require a fresh decision. Show completion only after the matching receipt arrives.

For [Open Question 4](personal-agent.md#open-questions), consider tracking verification and revocation separately for each endpoint. A forwarded link may open a confirmation step only. Require both devices to prove control of the same intended account and explicitly confirm the same pairing before linking. Reject mismatched accounts even if each confirmation succeeds. A passkey speeds confirmation for someone who still has it. A restricted recovery period delays access after device loss and gives the owner time to contest a mistaken link. Revocation cannot undo a disclosure. Run the four checks in [Open Question 4](personal-agent.md#open-questions). Reject revoked endpoints regardless of how revocation is stored. Eligible identities and recovery rules remain open.

Silent refresh avoids interruptions. An optional, content-free progress indicator can explain a slow reconnect. Neither may approve work or reveal private content on a locked device. Coalesce duplicate updates and honor quiet hours. With diagnostics enabled, use fixed first-party markers for update received, authorized refresh complete and view ready. Measure delays and interruptions separately from the voice target. A refresh cannot prove that anyone read the result. Compare with diagnostics off and verify identical behavior.

### Future transactions and browser sessions

For PA-04, PA-15 and PA-20, keep payment and browser access disabled by default. If approved later, prefer one single-use virtual card locked to a verified merchant, exact amount, currency and expiry over a reusable stored card. Require explicit approval per purchase. Reconcile uncertain charges before another attempt. A merchant or price change requires fresh approval. Raw card details stay outside agent context.

Use an ephemeral browser profile per grant. On expiry, cancellation, disconnect or revocation, terminate active sessions and destroy the entire disposable profile directory, including cookies, caches, service workers and local databases. Block further access immediately and report cleanup as pending until confirmed. Test revocation during navigation and after a worker crash. A replacement process must inherit no session. Reject persistent personal cloud browsers and per-user virtual machines because they can retain authority beyond the grant.

## Open questions

Which verified identities may share a conversation? How should a person recover a lost endpoint without linking the wrong device? Which devices can sustain local motion without compromising speech or accessibility? What evidence would justify any paid action?

## Drawbacks

Reversal cost is high for a mistaken disclosure because a recipient can retain a copy. Cancellation protects future output only. Local animation also requires device testing and ongoing asset maintenance.

## Acceptance criteria

For design review, assess all 13 cases in W1–W13 with art visible and hidden. Record each case separately. For voice trials, report the fraction of responses within 500 ms and every interruption separately. Require zero unauthorized effects and zero model calls for idle animation. Missing observations remain pending. Passing these checks does not release implementation.

## Before implementation

Compare sparse and dense histories after five visits. Can someone find a project and explain what changed? Compare direct links with optional spatial exploration on identical retrieval tasks, including keyboard navigation. Evaluate day and night palettes against the same greeting, approval and recovery states before selecting colors.

Refine the visual standards, responsive components, creative quality checks, accessible alternatives, voice and sound choices, retention and generation costs. A complete desktop, free roaming, reward systems and a resident marketplace are outside this draft. Keep the existing agent fully usable without a world. Any promotion requires an explicit scope decision, reconciliation with the current design standard and a separate update to the approved requirements and tests.
