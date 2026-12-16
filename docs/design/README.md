# Mirla design standard

Mirla starts as the primary agent. A person can hand over an outcome, close the conversation and return to work they can inspect, change or stop. Mirla chooses how to get there. The platform enforces access, spending and delivery.

## Start here

- **Designing a screen or a resident** · Read [DESIGN.md](DESIGN.md) first. Its structured tokens and interaction rules guide agents and reviewers. The early [identity studies](index.html) and their stylesheet remain exploratory.
- **Implementing a behavior** · Read the [living world specification](2026-12-16-living-world.html) for the primitives, boundaries, examples and [acceptance cases](2026-12-16-living-world.html#acceptance). The [personal agent specification](../specs/personal-agent.md) governs work and authority. The approved v0.7 baseline includes the original workspace and the teammate extension. The [v0.8 draft](../specs/personal-agent-v0.8-draft.md) describes proposed behavior. Implementation remains on hold.
- **Checking materials** · In [Light and material](foundations.html), use the arrow keys within each group. Cross morning and night with light and dark reading surfaces. Check that changing the system appearance preserves a manual choice while the page is open. This is a visual study with synthetic copy.
- **Reviewing the experience** · The [specialist board](agency.webp) shows Home, the proposal and permission review. Open the conversation study below to try either path.

Open the [living world study](world/conversation.html#flock) with a travel specialist already present. Try **Play activity**, enter either chat, then use the portrait to switch. **World** lets you vary the evidence behind the scene. The [specialist proposal](world/conversation.html#specialist) starts before consent. Choose **Restart**, then **Specialist study** to repeat the decision. Everything runs in memory with synthetic examples. The study makes no model calls, provider requests, deliveries or schedules.

### Replay failure and recovery

Open the established study with **Play activity**. Stop the preview and open Wayfinder’s conversation. Choose **Resume**. The check starts again without adding a message from you. Open Wayfinder’s limits and leave them open until the check finishes. The working pose should stop there and in the conversation.

In Mirla’s chat, choose a Friday time and bookmark the request for approval. Before approving, switch to Wayfinder. Turn Calendar off and back on in agent settings. Return to Mirla. The old approval must be unavailable and the bookmark must still be selected.

For a second Calendar check, approve a private Friday hold at 9:00. Disconnect Calendar and try **Remove hold**. Reconnect, request another time and approve 10:30. The earlier retry must disappear. Only the new hold’s own removal control can cancel it.

Open **World**, clear the request and enable **Keep work details out of the landscape**. Save and reopen. The scene should remain private without requiring text. With privacy off, an empty request must stay in the editor.

## Design decisions

1. **One continuous relationship.** Mirla starts as primary. Each authorized teammate has a scoped conversation. A goal can span conversations. A change of recipient preserves the draft and leaves ownership intact.
2. **Shared art direction, individual geography.** Preserve Mirla’s white plumage, golden beak and eye ring. Compose a personal landscape from permitted context. The lake is one example. The palette remains exploratory.
3. **An open ecosystem.** Animals, plants, spirits and invented forms share an exacting standard for texture, light and movement. A resident may be purely decorative. Only a verified roster entry can represent a persistent agent.
4. **Connected places first.** Begin with recognizable locations linked by direct transitions. Preserve stable identities and spatial relationships to support future exploration. Keep every task available without exploring.
5. **The awakening.** Begin in a beautiful, sparsely inhabited place with Mirla already present. Let the first conversation personalize it. The person can begin work immediately.
6. **Autonomous worldbuilding.** Mirla can develop places, inhabitants and history on her own within the person’s permissions and resource limits. Make changes explainable and reversible.
7. **Adaptive appearance.** The environment colors the light, reflections and glass. The person controls interface appearance. Semantic colors keep their meaning across worlds.
8. **Embodied presence.** Mirla moves between places, interacts with objects and residents, and develops recognizable habits. A working gesture requires real work.
9. **A recognizable cast.** Mirla anchors the product’s identity. Teammates have distinct identities and direct chats. Temporary visitors, ambient creatures and objects can enrich a place without becoming agents.
10. **An inspectable computer.** Home suggests. Chat handles the work. Open projects, files, applications and execution details on demand through one workspace. Keep full desktop multitasking as a future option.

The [experience specification](2026-12-16-living-world.html#experience) defines how these decisions interact. The study starts with an established relationship and sample work. First use and autonomous generation remain design targets.

## Where things belong

| Surface               | Owns                                                            | Interaction rule                                                                                                                  |
| --------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Home                  | Presence, relevant changes and decisions                        | Show a reason for each suggestion. A tap continues the appropriate conversation. Allow a quiet Home with no suggestions.          |
| Conversation          | Requests, steering and contextual results                       | Give each response the smallest useful form. A sentence, comparison, editable list, proposed change or approval can all be valid. |
| Activity              | Goals, current work, waiting conditions, decisions and recovery | Open the underlying goal. Keep pause, cancel and access controls usable without model inference.                                  |
| Projects and files    | Durable artifacts, versions, evidence and sharing               | Link the same revision from chat and the workspace. Show audience and checks. Restore into a new revision and preserve conflicts. |
| Commitments           | Follow-ups, watches and routines                                | Show purpose, origin, next condition, timezone when relevant, expiry and last outcome. A goal can have no schedule.               |
| Memory and skills     | Correctable beliefs and reusable procedures                     | Explain evidence, scope and expiry. Support correction, forgetting, rejection, withdrawal and rollback where authorized.          |
| Connections and usage | Effective grants, source access and costs                       | Separate personal defaults from goal limits. Show reserved, spent, unknown and available amounts with their units.                |
| Settings              | Personal defaults, communication and independent controls       | Separate permission to work, take initiative and notify. Distinguish quiet mode, pausing one goal, global pause and revocation.   |

The leading navigation button reveals or collapses the workspace. The portrait switches conversations and links to the relevant personal controls or specialist limits. The ellipsis acts on the current conversation. The plus button adds context or a capability to the next message. Opening a contextual shortcut should lead to the same record as its canonical destination. Never open a second copy of visible navigation.

## State and evidence

- **Presence is ambient.** Local light, water and posture can change with time. Only verified execution earns “Working now”. A goal can remain active while every task waits. Distinguish waking, doing work and notifying. A quiet artifact update is a valid outcome.
- **Each action has a scope.** A proposal names the change, audience, authorizing party, cost ceiling and expiry where relevant. A draft stays private until a separate authorized delivery. A permission change invalidates obsolete controls and cached previews.
- **Show what survived.** An interruption preserves the last verified revision, evidence, corrections and outstanding questions. If delivery is uncertain, show “Checking whether it arrived” and reconcile before enabling another attempt. Keep deadline, authority expiry, worker lease and remaining effort distinct in details.
- **Use trusted components.** Let the agent propose content and actions. The client chooses an accessible representation and the service checks each action against current authority. Fall back to readable text and referenced files for unfamiliar work. A domain example never defines the full set of possible goals.
- **Close the loop.** Replace stale choices with a concise outcome and a link to the current record. Offer undo only for reversible changes. A receipt cannot retract a delivered message.

## When specialization helps

| Concept                    | Lifetime                                  | What the person sees                                                                                                             |
| -------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Skill                      | Versioned knowledge                       | A reusable method with evidence, controls and rollback. It grants no access.                                                     |
| Worker                     | One bounded assignment                    | Progress and verified results under the parent goal. The worker returns to Mirla and cannot contact the person.                  |
| Persistent teammate · v0.7 | A named responsibility across assignments | A direct, scoped conversation with visible limits and a way to pause or retire it. The primary coordinates decisions by default. |

Prefer an ordinary goal for a single assignment, a commitment for timing and a skill for a reusable method. Explore a specialist only when a continuing responsibility benefits from a recognizable identity and distinct instructions across goals. Repetition can justify a suggestion. It cannot create permission.

The travel study gives both choices equal standing. **Keep with Mirla** preserves the existing plan. **Review limits** opens **Review specialist** to show the proposed scope before any change. In this example, only explicit acceptance adds **Agents** to the workspace. The v0.7 contract also supports bounded creation with a current grant and eligible initiative. The same goal appears in Activity. Pausing the specialist stops its contribution. Retirement ends the identity. The owner’s existing itinerary remains. Any work Mirla continues must already fall under her own mandate. No extra funds, unrestricted memory, new channels or broader access come with a name. If the parent grant ends, work stops even when the profile persists.

Each accepted specialist gets a conversation using the same composer, messages, results, sources and stop control as Mirla. Keep the draft, attachments, history, bookmarks, progress and scroll position with their conversation. A switch selects a recipient. Forwarding information requires its own intentional action. An underlying goal may be shared by reference where scope permits. The owner alone can transfer the primary role. Direct replies and proactive contact have separate rules. PA-24–28 govern persistent identity and isolation. A prototype cannot establish runtime enforcement.

## A world Mirla can grow

**Keep the place recognizable while the relationship changes it.** Mirla can compose a world from the work, the current workspace, authorized context and what the person has taught her. The lake is one study. Keep enduring landmarks and resident identities stable across new assignments. Let short-lived details change more freely. A familiar place should still feel inhabited when no work is running.

| Input                  | What can change                                                 | Example in the study                                                                                                                                                                  |
| ---------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Current work           | Objects and a relevant invitation in chat                       | Ask Mirla to study the stars. Return Home to see a constellation and a research prompt. Writing grows folded letters.                                                                 |
| Workspace and context  | Local growth, lighting and the way Mirla approaches the task    | Field notes invite an observation. The studio invites a visual comparison. A local clock can change the light.                                                                        |
| Confirmed memory       | A stable choice the person can change                           | Warm light influences flowers, sky and ornaments. A correction takes precedence over an inferred preference.                                                                          |
| Reflection or dreaming | A proposed change with evidence, scope and a reversible preview | Three requests for shorter briefings suggest leading with one change. Trying it simplifies the canopy, shows one priority and shortens the briefing. Dismiss or undo it in **World**. |
| Work events            | A temporary gesture or a small lasting detail                   | Wayfinder traces a path while comparing routes. A completed check adds a leaf, up to three. A stopped check adds none.                                                                |

### Proposed authoring capability

Use the [world primitives](2026-12-16-living-world.html#grammar) to describe a place, [activity rules](2026-12-16-living-world.html#evolution) to ground gestures and the [change contract](2026-12-16-living-world.html#generation) to review a proposal. The [worked example](2026-12-16-living-world.html#journey) follows a research project from a constellation to a connected clearing. Keep the evidence in the scoped workspace. A visual edit never changes authority or work records.

### One painted identity at every size

Use the [white thrush at dusk](world/evening.webp) as the rendering reference for every new resident. Match the layered brushwork, feather edges, reflected light, anatomical proportions and contact with the perch. Keep each individual's markings and silhouette stable across poses. Mirla keeps her white plumage, deep blue wing stripe, gold bill and gold orbital ring. Wayfinder has a speckled blue crown, white throat, copper breast and long dark bill.

Derive the close portrait and full miniature from the same approved painting. Before a new resident enters Home, review the silhouette against all three lighting states, the face in the smallest header, and the feet and gaze through the motion cycle. If the art is unavailable, use the name and readable activity until the painting is ready. Keep generic symbols for actions and tools.

| Surface                           | Treatment                                                                                                                              |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Home                              | Light the resident with the scene. Anchor its feet to a branch. Leave room for the head to turn.                                       |
| Conversation header and switcher  | Crop to the face and shoulder at 35–40 px. Protect the eye, bill and identifying markings. The portrait selects the conversation.      |
| Work above the composer           | Show the whole bird at 56–68 px alongside the current verb. Tap or keyboard-activate it to inspect Activity and stop the current task. |
| Suggestions and specialist review | Use the same full figure at 46–56 px with an accessible text label.                                                                    |

The [transparent pose sheet](world/residents.webp) contains six 512 px cells. Mirla occupies the first row and Wayfinder the second. Read left to right for alert, glancing down and studying. Hold the body steady using the foot offsets in the stylesheet. Animate only during active work, share the timing across views and return to the alert pose on stop. With reduced motion, keep the portrait still and preserve the activity label and controls.

The HTML study uses one painted lake, a seeded SVG renderer, two painted residents, a small vocabulary of tasks and an example reflection. The **World** form stands in for incoming context. Supported chat requests also change the scene. It does not learn from real history, generate arbitrary habitats or implement production authority. Check the direction by switching mid-task, stopping just one agent, correcting a preference, undoing a reflection and retiring the specialist.

The [study palette](world/palette.css) supplies the shared reading and focus colors for the two lake studies. The [agent design guide](DESIGN.md) owns visual tokens, materials, spacing, type, voice, accessibility and component rules. Review at the rendered size with the real background. Validate the guide with `npx @google/design.md@0.4.0 lint docs/design/DESIGN.md` from the repository root.

## Design review against the specification

| Requirements      | Evidence to look for                                                                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| PA-01, 02, 16, 18 | A20, A22, A26. Change a grant or goal in another channel. Stale actions disappear. Exhaustion still permits inspection and control.            |
| PA-03–05, 15      | A19, A21, A25, A36. Recover work after a worker replacement. Compare conflicting revisions and revoke a share without losing the private file. |
| PA-06, 07, 14, 19 | A24, A27, A37. Correct a memory, withdraw a skill and recover with only permitted evidence.                                                    |
| PA-08–10, 17, 21  | A4, A6, A23, A38. Move a commitment, coalesce duplicate events and distinguish useful private work from an interruption.                       |
| PA-11, 12, 22     | A26, A31, A32. Preserve progress and pending reservations when an operation or charge is uncertain.                                            |
| PA-13, 20, 23     | A29, A30, A33–A36. Show evidence and limitations across unfamiliar outcomes and disconnected providers.                                        |
| PA-24–28 · v0.7   | A40–A48. Verify one primary, creation limits, private homes, accountable handoffs, revocation, retirement and idle silence.                    |

### Proposed v0.8 coverage

| Requirement             | Review cases       | What to inspect                                                                                               |
| ----------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------- |
| PA-29 · World           | W1, W6, W7, W9–W11 | Recognizable places, quiet first use, work limits, reversible changes and independent appearance.             |
| PA-30 · Inhabitants     | W2, W3, W8, W12    | Persistent identities, small portraits, access by name and the distinction between a visitor and an agent.    |
| PA-31 · Presence        | W4, W6–W8, W12     | Two simultaneous tasks, accurate attribution, stale events, interruption, silence and still poses.            |
| PA-32 · Personalization | W5, W10            | Explain, correct, undo and withdraw the evidence for a change.                                                |
| PA-33 · Workspace       | W7–W9, W11, W13    | Inspect the same revision from chat and files, preserve drafts and keep decisions accessible without scenery. |

These are review prompts. The [acceptance criteria](../specs/personal-agent.md#acceptance-criteria) govern verification. The study simulates controls and sample history in memory. It does not demonstrate authorization, cross-channel convergence, live notifications, persistence or recovery.
