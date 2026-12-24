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

Mirla's product experience is **channel-agnostic**:
- **Slices 1–2 (Live Dogfooding):** Use Vercel Eve's default interfaces (`eve dev` TUI, authenticated HTTP / Web Chat, ACP) so capability and reliability are proven first without UI delays. All underlying event, presence (`PA-31`), draft, consent, and audit records are persisted in PostgreSQL from Slice 1 so any future interface reads the exact same source of truth.
- **Slice 3:** Add Kapso WhatsApp (`agent/channels/whatsapp.ts`) with full capability parity and safe 2-step `__Host-` handoff links for rich approvals/previews.
- **Slice 4 (Living World & Inspectable Computer):** Build the optional visual world and composed workspace directly over the verified Slice 1–3 event, artifact, and audit substrate (`PA-29`–`PA-33`). Plain-view / chat-only mode always retains 100% parity with scenery hidden.

## 2. Brand Identity & Visual Design Tokens

Preserved verbatim from Mirla's alpha visual design study (`broomva/mirla-v0-archive` `docs/design/DESIGN.md`):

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

Applies to **`PA-31`**. One verified PostgreSQL/hook state feeds Home, the portrait, composer status, and Activity. **Never infer progress from elapsed timers; suspend motion when the connection goes stale.**

| Observed Condition | Required Presentation & Controls |
|---|---|
| **Idle / waiting** | Show rest and the next eligible wake condition (an open commitment can be idle with zero tokens) |
| **Running / delegated** | Show exact performer (`origin_agent_id`) and verb; direct link to inspect or cancel that task alone |
| **Awaiting consent** | Structured consent card showing action summary, consequences, actor, audience, limits, and expiry; dismissal leaves action unapproved |
| **Paused / denied / exhausted** | End motion immediately; state cause; keep inspection, cancellation, and revocation reachable; distinguish spent, reserved, unresolved, and available budget |
| **Interrupted / uncertain** | Preserve verified checkpoint; reconcile unknown effects/charges before offering retry |
| **Complete** | Link verified evidence/artifact revision; at most one trace per verified outcome; private results may remain quiet |

- **Inline editable drafts:** High-stakes outbound actions (emails, messages, calendar invites, proposals) present structured editable fields (`label`, `before`, `proposed`, `user_value`, `user_edited_at`). User edits persist privately across reconnects, trigger conflict comparison if edited on two devices, and feed direct-correction memory.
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
