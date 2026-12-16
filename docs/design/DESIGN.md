---

{
version: alpha,
name: Mirla,
description: "A personal agent with a continuous conversation and an evolving, hand-painted world.",

colors: {
paper: '#FDFDFC',
ink: '#1E2427',
secondary: '#536261',
mist: '#F1F5F3',
primary: '#21594E',
lake: '#102E40',
snow: '#FFFFFF',
gold: '#FFBF34',
line: '#718993',
focus: '#1751BC',
caution: '#774000',
daylight: '#FFF2D5',
danger: '#9F3030',
success: '#14624B'
},

typography: {
greeting: {fontFamily: Newsreader, fontSize: 40px, fontWeight: 500, lineHeight: 1.05, letterSpacing: -0.04em},
title: {fontFamily: Newsreader, fontSize: 26px, fontWeight: 500, lineHeight: 1.1, letterSpacing: -0.03em},
body: {fontFamily: Geist, fontSize: 16px, fontWeight: 425, lineHeight: 1.5, letterSpacing: -0.012em},
control: {fontFamily: Geist, fontSize: 15px, fontWeight: 560, lineHeight: 1.4},
detail: {fontFamily: Geist, fontSize: 13px, fontWeight: 450, lineHeight: 1.4}
},

rounded: {
field: 14px,
card: 24px,
sheet: 28px,
full: 999px
},

spacing: {
unit: 4px,
gap: 8px,
related: 12px,
inset: 16px,
turn: 20px,
group: 24px,
section: 32px,
target: 44px
},

components: {
home: {backgroundColor: '{colors.lake}', textColor: '{colors.snow}', typography: '{typography.greeting}'},
orbital-ring: {backgroundColor: '{colors.gold}'},
focus-ring: {backgroundColor: '{colors.focus}'},
divider: {backgroundColor: '{colors.line}', height: 1px},
metadata: {backgroundColor: '{colors.mist}', textColor: '{colors.secondary}', typography: '{typography.detail}'},
link: {backgroundColor: '{colors.paper}', textColor: '{colors.primary}'},
destructive-action: {backgroundColor: '{colors.paper}', textColor: '{colors.danger}'},
confirmed-receipt: {backgroundColor: '{colors.paper}', textColor: '{colors.success}', typography: '{typography.detail}'},
primary-button: {backgroundColor: '{colors.ink}', textColor: '{colors.paper}', typography: '{typography.control}', rounded: '{rounded.full}'},
composer: {backgroundColor: '{colors.paper}', textColor: '{colors.ink}', typography: '{typography.body}', rounded: '{rounded.full}'},
suggestion: {backgroundColor: '{colors.lake}', textColor: '{colors.snow}', rounded: '{rounded.card}'},
result: {backgroundColor: '{colors.mist}', textColor: '{colors.ink}', typography: '{typography.title}', rounded: '{rounded.card}'},
approval: {backgroundColor: '{colors.daylight}', textColor: '{colors.caution}', rounded: '{rounded.card}'}
}
}

---

# Mirla

## Overview

Mirla lives in a familiar place that changes with the person’s work. Keep one visual language across individually generated geographies. A lakeside branch, a coastal garden and a hillside observatory can all belong to Mirla. The person can go straight to a conversation from any place.

Start with the person’s intent, the active recipient and the verified state. Read the [product contract](../specs/personal-agent.md) for authority and the [world specification](2026-12-16-living-world.html) for composition. Use `@world/conversation.html#garden` for Home, `@world/conversation.html#conversation` for chat and `@2026-12-16-living-world.html#acceptance` for review. The study uses synthetic data. Treat earlier brand explorations as references.

**Keep constant** the white thrush, gold bill and orbital ring, natural light, painterly detail, accessible controls and ownership of work. **Let Mirla vary** geography, companions, objects, gestures, atmosphere and the arrangement of relevant information. Start with connected places. Reserve free exploration for a later design decision.

**First encounter.** Open on a beautiful, sparsely inhabited place. Mirla is already there. Give the person a direct path to talk or ask for work. Learn through the relationship. Leave sample tasks, assumed memories and setup questionnaires out of the first visit.

**Creative autonomy.** Mirla can independently grow places, invent inhabitants and leave traces of shared experience. Require a trigger from authorized work or new relevant evidence. Idle time alone changes no content. Apply eligible changes within current authority, privacy, quality and budget limits. Offer a reason, undo and a way to pause evolution. Worldbuilding grants no new permissions. See `@2026-12-16-living-world.html#experience`.

## Colors

Use the tokens above as a working palette. The [material study](foundations.html) pairs each reading color with a dark appearance candidate using CSS `light-dark()`. Test each pair before adopting it. Keep the landscape independent of that selection. Let people select system, light or dark interface appearance independently of the hour in the world. Sample scenery for atmospheric accents, glass and reflections. Preserve semantic roles, focus and contrast through every transition. A sunset can warm a surface while a destructive action keeps its meaning.

- Paper and ink carry sustained reading. Reverse that pair for the primary button in both appearances. Mist groups related information. Secondary supports metadata. Pine green is the primary interactive accent on light surfaces.
- Lake and snow provide a dependable opaque pair over imagery. Gold belongs to Mirla’s bill, eye ring and small reflected highlights. Keep gold off pale text surfaces.
- Pair caution with daylight. Use danger and success on paper with a verb, icon or receipt. Reserve focus for the keyboard indicator and add a light outer keyline on variable scenes.
- Measure the composited result across bright and dark backgrounds. Require 4.5 to 1 for body text, 3 to 1 for large text and essential graphics. Increase the local scrim or use the opaque pair when contrast fails.

## Typography

Use Newsreader for the wordmark, greeting and meaningful editorial headings. Let a greeting range from 36 to 50 px when space permits. Use Geist for conversation, status, inputs and numeric evidence. Align time and cost columns with tabular figures. Keep consequential terms at body size. Allow wrapping, text scaling and translated labels. Fall back to Georgia and the system sans serif. Bundled font licenses live beside the fonts in `world/`.

## Layout

One task can span conversations. Keep Home, the conversation pane and the workspace distinct.

- Home protects the focal subject and the horizon. Leave an unobstructed region for a quiet greeting, zero to three contextual suggestions and a direct route to chat. Explain why each suggestion matters. Tapping it continues with the named agent.
- Chat has a stable header, a scrolling transcript and an anchored composer. Reserve space above the composer for work status. Limit the reading column to 700 px. Preserve drafts, attachments, scroll and focus by conversation.
- Use one workspace navigation tree. At 680 px and wider the study shows a collapsible rail. At compact widths use one drawer. Preserve access to Activity, History, Files, Agents, Skills, Commitments, Connections, usage and personal controls.
- Make Mirla’s computer inspectable on demand. Open a project, file revision, application or execution from its conversation and through the workspace. Return to the same turn with the draft intact. Keep a full windowed desktop outside the initial experience.
- Start on a 4 px grid. Use 8–12 px within a group, 16–20 px at edges and 24–32 px between sections. Give every target at least 44 by 44 logical pixels. At narrow widths stack actions and preserve evidence and exits.

## Elevation & Depth

Paint distant terrain with softened contrast, then atmospheric depth, then sharp foreground texture and grounded contact shadows. Place glass above the world. Keep a quiet, nearly opaque reading surface in chat.

Use clear glass for a compact control over calm scenery, diffused glass for the composer and menus, and a frosted surface for a structured result. Start with 15–22 px backdrop blur, a faint upper highlight and a broad soft shadow. Keep one optical surface per group. Avoid metal rims, nested blur and hard bevels. In reduced transparency, increased contrast or unsupported rendering, use the opaque component pairs above.

## Shapes

Round compact controls into circles and one-line actions into capsules. Expand a multiline composer into a rounded field. Use 24 px result corners and 28 px sheet corners, reducing the inner radius by the inset. Keep borders quiet and give related actions one container. Use consistent 20–22 px line icons for tools and navigation. Use painted portraits for identities.

## Motion & Micro-interaction

Start with 140 ms ease-out for feedback, 175 ms ease-out for menus, 310 ms cubic-bezier(0.2, 0.8, 0.2, 1) for pane travel and 600 ms ease for changing light. Input and stop commands take effect immediately.

Animate the change that helps someone understand what just happened. A menu opens from its trigger. Chat enters its own pane. Restore focus on dismissal. Local water, foliage and light may move without computation. Only a current, verified task drives a working gesture. Stop it on pause, wait, loss of authority, interruption or completion.

Give Mirla a life in the scene. Let her travel between familiar anchors, handle objects, acknowledge another resident and form recognizable habits over time. Preserve physical contact, direction of gaze and continuity between places. With motion off, show the destination and readable outcome immediately.

Use one set of painted poses for each resident. Share the task clock across the portrait and the full miniature above the input. Preserve weight, gaze and foot contact. Mirla looks down to read. Wayfinder follows a route. See the [pose sheet](world/residents.webp). With reduced motion, hold the pose, remove travel and loops, and retain the status, evidence and controls.

## Voice & Content Strategy

Speak plainly in the first person when the speaker is clear. Name the change and its consequence. Ask only for the decision that remains. Distinguish a private draft, an approved action, a pending effect and a verified delivery.

- “The venue moved closer. You can leave 25 minutes later.”
- “I saved the draft. Mara hasn’t been notified.”
- “I’m checking whether it arrived.” Keep retry unavailable until reconciliation.
- “I reached the limit. Your draft is saved.” Keep inspection, pause and revocation available.

A quiet outcome can stay in Activity. Avoid praise loops, invented progress, guilt, streaks and prompts to care for the world.

## Components

- **Identity and navigation.** The portrait switches conversations. Mirla starts as primary. A switch selects a recipient and preserves separate histories. The owner changes the primary role through explicit management. The ellipsis manages this conversation. Plus adds context to the next turn. The workspace button opens or collapses the sole navigation tree.
- **Cast.** Keep Mirla recognizable as the product’s central companion. Give the selected teammate its own face, name, voice in the conversation and the same controls. Preserve the speaker on resumption and resolve saved replies within their original conversation. Distinguish permanent residents, temporary visitors, ambient life and objects. Only a verified agent binding can open a direct agent chat. Always identify the actual speaker and performer.
- **Resident.** Match the brushwork, layered detail and light of the [painted master](world/evening.webp). Animals, plants, spirits and imagined forms share this standard. Keep identifying details through 35–40 px portraits, 46–56 px previews and 56–68 px working miniatures. Activate the working figure to inspect or stop its task. Keep a name and text status if art fails.
- **Generated result.** Start with a sentence. Add a comparison, calendar, route, checklist, chart or editable artifact when it improves the decision. Compose trusted primitives with scoped references. Keep provenance, revision and audience reachable. Unknown components degrade to readable text and authorized links. Defer approvals when the channel cannot present the necessary decision safely. Previewing a revision never runs it. Require separate authorization for a sandbox run.
- **Decision.** Show actor, effect, audience, scope, cost ceiling and expiry where applicable. Label the specific action and offer a clear refusal. Revalidate on activation and remove stale choices. Keep pause, cancel and access controls independent of the model.
- **Recovery.** Show the last verified result, what remains uncertain, reserved cost and a safe next action. Resume from a reconciled checkpoint. A scene restoration changes only the presentation.

## Do's and Don'ts

- Preserve the person’s corrections, privacy, quiet hours and spending limits. Never derive authority from a gesture, a dream, an object or an earlier approval.
- Keep dwellings, landmarks and identities stable through revisions. Let a new place earn its presence over time. Avoid mandatory navigation through scenery.
- Never render model-authored scripts, arbitrary markup or unverified external assets. Keep source material and confidential details out of the landscape.
- Before handoff, inspect compact and wide layouts, keyboard paths, reduced motion, opaque fallbacks and text scaling. Exercise empty, working, waiting, blocked, interrupted and completed states. Report what was simulated and what remains unverified.
