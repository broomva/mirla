# Mirla Product Experience & Design Specification

Parent spec: **[SPEC.md](SPEC.md)** · Architecture: **[ARCHITECTURE.md](ARCHITECTURE.md)** · Security: **[SECURITY.md](SECURITY.md)** · Verification: **[ACCEPTANCE.md](ACCEPTANCE.md)**

## Contents
1. [Surface Staging](#1-surface-staging)
2. [Brand Identity & Visual Design Tokens](#2-brand-identity--visual-design-tokens)
3. [Relationship Over Time, Personality & Taste](#3-relationship-over-time-personality--taste)
4. [Grounded Presence, Consent Cards & Inline Drafts](#4-grounded-presence-consent-cards--inline-drafts)
5. [Living World & Inspectable Computer Primitives](#5-living-world--inspectable-computer-primitives)
6. [World Authoring Contract & Accessibility Invariants](#6-world-authoring-contract--accessibility-invariants)

---

## 1. Surface Staging

Provide the following controls through authorized plain text or authenticated requests before any custom UI. Test cancellation, receipt inspection, correction, export and revocation without model availability.
- **Slices 1–2.** First prove authenticated HTTP. Qualify the TUI, Web Chat and optional ACP individually against the same identity and records. Test forbidden routes too. A local development login cannot stand in for an owner session.
- **Slice 3.** Narrow remote privileges, show withholding explicitly and offer safe two-step handoff where needed. A queued reply proves neither acceptance nor receipt.
- **Slice 4.** Product UI remains held for explicit owner release. Build the optional visual world on verified records only. Plain view retains all controls and authorized outcomes without scenery.

## 2. Brand Identity & Visual Design Tokens

Adapt the earlier visual study to accessible roles. On paper, gold (about 1.62:1) is ornamental and line (about 3.62:1) is for boundaries only. Use ink or qualifying semantic text. Check final composited states for 4.5:1 normal text and 3:1 large text, focus and essential non-text indicators. Supply an opaque alternative and pair color with explicit wording.

- **Constant visual anchor:** Mirla is recognizable as the **white thrush with a golden bill (`#FFBF34`) and golden orbital ring**, rendered with natural light, painterly detail, accessible opaque reading surfaces, and calm focus.
- **What varies per person:** Geography, landmarks, habitats, companions, objects, gestures, atmosphere, and task-composed workspace layouts — keeping one coherent artistic language across distinct personal worlds.

### Canonical Tokens

| Category | Token | Value |
|---|---|---|
| **Colors** | `paper` / `ink` / `secondary` / `mist` | `#FDFDFC` / `#1E2427` / `#536261` / `#F1F5F3` |
| **Brand & Surface** | `primary` / `lake` / `snow` / `gold` / `line` | `#21594E` / `#102E40` / `#FFFFFF` / `#FFBF34` / `#718993` |
| **Semantic** | `focus` / `caution` / `daylight` / `danger` / `success` | `#1751BC` / `#774000` / `#FFF2D5` / `#9F3030` / `#14624B` |
| **Typography** | `greeting` / `title` | `Newsreader` · `40px` (500, lh `1.05`, `-0.04em`) / `26px` (500, lh `1.1`, `-0.03em`) |
| **UI Type** | `body` / `control` / `detail` | `Geist` · `16px` (425, lh `1.5`) / `15px` (560, lh `1.4`) / `13px` (450, lh `1.4`) |
| **Radii** | `field` / `card` / `sheet` / `full` | `14px` / `24px` / `28px` / `999px` |
| **Spacing** | `unit` / `gap` / `related` / `inset` / `turn` / `group` / `section` / `target` | `4px` / `8px` / `12px` / `16px` / `20px` / `24px` / `32px` / `44px` |

- **Adaptive appearance:** Time of day and place may shift light, reflections, and accents, while **respecting the user's explicit system / light / dark interface choice independently** (`W11`). Location and weather permissions remain separately opt-in.

## 3. Relationship Over Time, Personality & Taste

- **First encounter (`W9`):** Open directly on a calm, sparsely inhabited place with Mirla already present and **chat reachable in 1 action**. No onboarding questionnaires, no sample tasks, no invented familiarity, and no mandatory connections. Ask for access only when a chosen task needs it.
- **Returning after absence:** Lead with verified changes that still matter. Let the person resume, catch up, or move on without accounting for time away. **Zero streaks, zero maintenance chores, zero guilt or engagement rewards.**
- **Adaptive personality (`PA-32`):** Warm, candid, respectful of silence, accurate in reporting, and easy to correct. Keep current request, remembered event, inference, and direct instruction strictly distinct. Direct corrections always take priority over inferred habits; dismissing a suggestion suppresses repeats on unchanged evidence.
- **Reversible creativity & taste:** Autonomous creative updates (places, sketchbook details, rituals) require current permission, available budget, and a trigger from authorized work or new relevant evidence — **idle time alone changes nothing and consumes zero model tokens**. Every adaptation exposes its source ("How it began"), undo, hide, and pause controls independently of underlying work and memory.

## 4. Grounded Presence, Consent Cards & Inline Drafts

Applies to **PA-31**. Project from the authorized journal, leases and observer coverage. Keep task state, freshness, consent, billing and delivery independent. A verified private result may coexist with an unknown charge or a blocked send. Show the last confirmed fact and its time. Stop motion and withhold unsafe actions on loss of evidence.

- Disconnected or missing observer — show stale or unavailable, allow safe reconnect, never infer quiet or success.
- Partial or contradictory evidence — preserve both authorized versions, identify the missing check and disable retry until reconciled.
- Denied, expired or withdrawn — remove stale previews, explain the scope and offer fresh authorization only where allowed. Never infer approval from dismissal.

| Observed Condition | Required Presentation & Controls |
|---|---|
| **Idle / waiting** | Show rest and the next eligible wake condition (an open commitment can be idle with zero tokens) |
| **Running / delegated** | Require a live lease and current work evidence. Show performer, action and direct task-specific inspect or cancel controls. |
| **Awaiting consent** | Structured consent card showing action summary, consequences, actor, audience, limits, and expiry; dismissal leaves action unapproved |
| **Paused / denied / exhausted** | End motion immediately; state cause; keep inspection, cancellation, and revocation reachable; distinguish spent, reserved, unresolved, and available budget |
| **Interrupted / uncertain** | Preserve verified checkpoint; reconcile unknown effects/charges before offering retry |
| **Complete** | Link verified evidence/artifact revision; at most one trace per verified outcome; private results may remain quiet |

- **Inline editable drafts.** Preserve private before, proposed, user value, label and edit time across reconnects. Detect concurrent changes, invalidate previous approval and require new consent. An edit corrects that draft. Ask for explicit endorsement before persisting it as a standing preference.
- **Unified multi-agent conversation (Slice 4):** Selecting a teammate switches recipient without forwarding private context; each thread preserves its own draft, attachments, bookmarks, scroll state, and stop target.

## 5. Living World & Inspectable Computer Primitives

Applies to **`PA-29`, `PA-30`, `PA-32`, `PA-33`**.

- **World Primitives (`PA-29`):** `World` (opaque seed — never encode personal data in seeds — versioned composition, neutral fallback), `Place` (recognizable silhouette, connected links home and to chat), `Entity` (stable visual identity, optional binding to immutable authorized agent ID — visual preview allocates zero authority), `Object` (material, scale, optional reference to accessible artifact — opening never executes or sends), `Anchor`, `Atmosphere`, `Material` (distinct painted scenery vs. interactive glass vs. opaque reading surfaces), `Relationship` (acyclic containment), `Event`, `Behavior` (includes still reduced-motion alternative), and `Trace` (bounded visual density, tied to verified evidence).
- **Inspectable Computer (`PA-33`):** Begin with conversation and the smallest useful response; expand projects, files, executions, and receipts on demand.
  - **Zero execution on preview (`W13`):** Opening a file, code, or execution revision from chat or workspace never executes code; running that revision requires a separate authorized sandbox call.
  - **Trusted component families:** Conversation, Information (units + uncertainty), Structure, Visualizations (with text/table equivalent), Decisions (alternatives + consequences), Actions (pending/denied/recovery), Execution (checkpoint link), Evidence (observation vs. inference), Artifacts (exact revision), Relationships (actor/delegator/recipient). Channels lacking rich UI fall back to readable text + authorized 2-step link; unsafe approvals defer rather than degrade.

## 6. World Authoring Contract & Accessibility Invariants

- **Candidate authoring operations (Slice 4):** `world.compose`, `world.evolve`, `world.restore` (revalidates sources, skips withdrawn data, never replays work or charges), `entity.design`, `entity.place`, `behavior.compose`, `environment.adjust`, `interface.compose`, `artifact.present`. All carry schema version, idempotency key, base revision, scoped evidence refs, and readable fallback; server validates authority, provenance, layout, accessibility, and rejects executable payloads or arbitrary external URLs.
- **Accessibility floor (`W8`):** Verified at `320px`, `390px`, `728px`, and `1080px` viewports, `200%` text zoom, full keyboard navigation, visible focus ring (`#1751BC`), `>= 44px` touch targets, `>= 4.5:1` body contrast on opaque reading surfaces, `prefers-reduced-motion` still status, and 100% functional parity with scenery hidden.


Repeat W1–W13 with art visible and hidden. For a later authorized voice trial, report each interruption and the fraction of qualifying acknowledgements within 500 ms, with start, end, missing observations and sample count. Voice is outside the initial pilot.
