# Mirla · a proactive, always-on personal agent with its own computer

Status: Approved · architecture baseline for implementation planning

Version 0.7 · 16 December 2026 · Mirla

**Frozen at v0.7** — The person owns the mandate, the model chooses the method, and the platform enforces authority, spending and the integrity of effects. The [feature map](#goals-and-feature-map) and [acceptance criteria](#acceptance-criteria) define observable behavior. Changing a principle or weakening a pass condition requires a documented decision and an updated test before implementation.

**Open to experimentation** — Runtime, model, sandbox, storage engine, queue, retrieval strategy, tool names and interface layout. Compare alternatives on the same tasks with the same permissions. This baseline grants no production access, spending, retention or delivery permissions.

For a worked example, see how Mirla keeps a meeting report current [below](#objective). Read [the loop](#architecture), [the provider contract](#domain-providers), [cross-device continuity](#conversation-continuity-across-devices) and [the release criteria](#acceptance-criteria).

## Objective

Give each person a persistent assistant that can take responsibility for an outcome. It can investigate, write and run code, make artifacts, remember what worked, notice when circumstances change, and decide when to return. **Proactivity is a setting of the agent itself. Scheduling is one of the tools it may choose.**

Mirla starts as the primary agent. A person can keep working with Mirla alone, create [persistent teammates](#persistent-agents) by conversation or authorize Mirla to create them within explicit limits. Each teammate uses the same loop and can carry a responsibility across sessions.

**First principle — give the model an outcome, useful capabilities and faithful feedback.** Let it discover the method. A new user goal should normally require no change to the loop. The harness makes the work safe, observable and resumable. Its size and complexity must be justified by evidence.

A person should be able to say this once in WhatsApp.

> “I’m preparing for a meeting with the oversight committee. Compare these two files, identify missing evidence, leave me an editable report and keep it current as documents arrive. Let me know only when I need to intervene.”

In one possible run the assistant inspects the files, writes and tests a comparison script, produces an editable report with sources and unresolved questions, and records what it is waiting for. The session ends. A replacement file arrives. The assistant resumes in the same workspace, reruns the appropriate checks, updates the report, and stays silent if the change requires no decision. It can explain what changed, why it resumed, what it cost, and how to stop it.

**One continuity test** is that this works with scheduled checks disabled in Control Vivo, the optional procurement service, no alert code, no manually configured personal cron and a freshly provisioned execution environment. An alert subscription alone cannot pass.

## Context

Mirla owns the personal workspace and works independently of any institutional system. Control Vivo is the first optional provider. It keeps its own application, records and financial authority. Mirla can solve a spreadsheet, research or coding problem with every external domain provider disconnected.

| Design references | Design principle to carry forward |
|---|---|
| Instinct | Meet people in their existing communication channels. Use connected context to anticipate useful work and minimize interruptions. |
| Muse | Give the assistant a computer. Keep authorization, secrets and policy enforcement outside the model and the programs it writes. |
| Grok Bot | Keep the workspace, memory, skills and routines durable. Start compute on demand and let it sleep between events. Make contacting the user an explicit decision. |
| Eve | Evaluate the [native Eve harness](execution-frameworks.md) for conversations, durable turns, tools and evaluation. Keep personal authority, budgets and effect receipts portable. |
| Event-driven execution | Separate the conversational agent from execution workers. Let events resume work, keep idle checks cheap and make silence a valid success. |

These are design influences. A personal assistant also needs to resume a goal without a domain record, preserve it across conversations and learn new ways to solve it.

### Loop design references

| Reference | What we borrow |
|---|---|
| [Claude Code loop](https://code.claude.com/docs/en/how-claude-code-works) and [hooks](https://code.claude.com/docs/en/hooks) | Return tool observations to the model. Attach checks at lifecycle boundaries. |
| [Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/) | Treat model output, tool calls and tool results as an evolving conversation. Preserve the context needed to continue after compaction. |
| [OpenCode plugins](https://opencode.ai/docs/build/plugins/) | Package integrations, tools and hooks behind an extension boundary so the core stays general. |
| [Vercel Labs fx and libfx](https://github.com/vercel-labs/fx/blob/main/sdk/README.md) | Accept steering while work is in progress and record enough of each turn to resume after process loss. |
| [Eve skills](https://eve.dev/docs/skills) and [sandbox](https://eve.dev/docs/sandbox) | Load procedures on demand and give tools an isolated environment in which to do real work. |
| Anthropic's [Building effective agents](https://www.anthropic.com/research/building-effective-agents) and [Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses/) | Start with the simplest capable loop. Re-evaluate old workarounds, narrow tools, mandatory reviews and artificial budgets when models improve. Keep independent checks of consequential effects. |

These are patterns to evaluate in one runtime. Installing multiple nested agent loops would introduce competing owners of context, retries and termination.

## Goals and feature map

Each row is a product requirement. Its identifier links design, implementation and acceptance evidence. The names of tools and data structures later in this document are illustrative.

| ID | What the person gets | What the system must provide |
|---|---|---|
| PA-01 | One primary agent across sessions and verified channels | Durable personal identity, workspace membership, role-aware access and a separate execution identity for delegated work |
| PA-02 | Control over how much initiative it takes | Personal defaults, narrower per-goal grants, explicit constraints, visibility, pause and revocation |
| PA-03 | A working directory they can return to | Persistent files, imports, version history, restore, search, deliberate sharing and export |
| PA-04 | A computer that can solve unfamiliar problems | Isolated Bash and code execution, approved runtimes and dependencies, tests, bounded resources and brokered access to connected systems |
| PA-05 | Useful, inspectable deliverables | Editable reports, spreadsheets, source files, scripts and other artifacts with provenance, reproducible steps and delivery controls |
| PA-06 | Memory they can inspect and correct | Distinct working context, private long-term memory, shared knowledge, decisions, preferences and unfinished work. Keep evidence and correction history through incremental merges. |
| PA-07 | An assistant that improves with experience | Reflection or “dreaming,” grounded behavioral learning and tested, versioned skills with feedback and rollback. Separate shared procedures from private adoption state. |
| PA-08 | Work that continues without repeated prompting | Durable goals, progress, dependencies, checkpoints, retries and independent event or time-based resumption. Share eligibility checks across mandates. |
| PA-09 | Self-managed follow-ups | Single checks, watches, recurring routines, behavior-derived proposals, adaptive timing and stop conditions. Give each adopter independent control over timing and version. |
| PA-10 | Fewer, more useful interruptions | Separate decisions to wake, do work and notify. Explain relevance and offer quiet hours, batching and dismissal. Apply person-wide windows, backoff and topic declines to optional offers. |
| PA-11 | A controllable operating cost | Per-person and workspace budgets covering interactive work, autonomous work, reflection, tools and compute |
| PA-12 | An auditable assistant that can be evaluated | Decision receipts, protected transcripts where authorized, replayable evaluations and visible failure states |
| PA-13 | Freedom to solve a new problem in a way nobody scripted | One general model–tool loop, user steering, discoverable extensions, outcome-based gates and tests that allow different valid strategies |
| PA-14 | The right context follows the work across turns, restarts and model changes | Scoped retrieval, incremental context updates, loss-aware compaction, versioned caches and measurable recall quality |
| PA-15 | A personal computer that can adapt to unfamiliar work | Reproducible environments, scoped connections, approved dependencies, hibernation and clean teardown |
| PA-16 | Coherent progress across channels and concurrent workers | Live steering, cancellation, isolated delegation, conflict handling and recovery from uncertain effects. Keep the primary responsive during delegation. |
| PA-17 | Timely work without a storm of tasks or charges | Ordered changes where needed, coalescing, bounded fan-out, replay protection and quiet idle behavior |
| PA-18 | Control of the assistant from chat and the web | Inspect, correct, revoke, export and audit the same underlying state through authorized interfaces |
| PA-19 | New domains and model upgrades without losing continuity | Portable state, removable domain plugins, versioned capabilities and comparative evaluation |
| PA-20 | Change providers without losing personal work | Discoverable MCP tools and resources, scoped HTTP operations and authenticated domain events |
| PA-21 | Keep responsibility across interruptions | Durable mandates, independent clocks, portable checkpoints and verified progress |
| PA-22 | Adapt effort to the problem | Model-directed resource choices with bounded renewal and shared accounting |
| PA-23 | Improve across different kinds of work | Independent outcome checks, protected transfer cases and separate quality, safety and resource evidence |
| PA-24 | Keep a named teammate across sessions | Person-owned roster, one primary, stable identity and reversible pause |
| PA-25 | Create agents by conversation or bounded delegation | Explicit creation authority, proposals, idempotency and concurrent limits |
| PA-26 | Keep each agent’s work private until shared | Isolated memory, files, learning, credentials and computer access |
| PA-27 | Delegate without multiplying authority or spend | Bounded handoffs, shared accounting, cancellation and recovery. Fence obsolete peer results after steering. |
| PA-28 | Coordinate and decide when to speak | Authenticated events, scoped messaging, selective contact and delivery evidence. Honor the same person’s interruption limits across agents. |

## Persistent agent behavior

A change of venue can wake two travel goals. Both may need new itineraries. The person may need only one question, or none. Evaluate the wake, private work, permission to interrupt and accepted delivery separately.

The six patterns in [Nathan Drezner’s article on persistent agents](https://www.langchain.com/blog/patterns-for-building-persistent-agents) motivate the following v0.7 contracts. The [verification matrix](../../evals/personal/AGENTS.md#persistent-agent-verification) distinguishes local evidence from outstanding acceptance work.

| Pattern | Mirla contract | Requirements |
| --- | --- | --- |
| Watch | An authorized change can justify private work without a mention or an assigned task. Discard noise before inference where possible. | PA-01, 10, 17, 21 |
| Durable goals | Resume from the last verified checkpoint with current intent, deadlines, dependencies and unsettled effects. Memory alone cannot establish completion. | PA-08, 11, 16 |
| Scheduled skills | A person adopts a versioned procedure and controls its schedule and permissions independently. | PA-07–09 |
| Shared due checks | Source events and due times feed one eligibility check across goals. Deduplicate simultaneous triggers, retain distinct obligations and spend zero model tokens when idle. | PA-08, 09, 17 |
| Consolidation | Merge only new or changed evidence into scoped memory. Preserve corrections and remove forgotten derivatives. | PA-06, 07, 14 |
| Asynchronous team | The primary can answer and accept steering while a peer works under a bounded grant. | PA-16, 27, 28 |

### Design decision · v0.7 persistence

Keep the source of authority outside the model. A periodic model turn for every goal would charge idle people, and separate agent quotas would let delegation multiply interruptions. Instead, share due checks and enforce contact limits per person. A trusted host may configure timing explicitly. This decision introduces no default cadence, schedule, contact grant or new runtime dependency. The model still chooses how to pursue eligible work.

**Optional offers.** At dispatch, count accepted unsolicited suggestions in the host’s explicit window for the verified person across goals, agents and channels. Serialize competing admissions. Reconcile lost acknowledgements against the original operation. Defer when identity or history is incomplete. Preserve private results under current access rules. A reset restores capacity only. It never schedules a retry. After the configured response window passes without a reply, increase the wait before another offer according to the host’s backoff policy. A declined topic stays closed across resets until the person explicitly reopens it. Silence grants nothing. Only trusted routing may classify a direct reply or required alert, and each needs its own current authorization.

**Memory updates.** Track the source revisions, scope and destination revision for each incremental merge. Recheck them at commit. A concurrent correction takes precedence and unresolved contradictions remain visible as uncertainty. Reopen and verify the saved evidence before retiring only the inputs it covers. After interruption, reconcile the verified write before retrying cleanup. Preserve newer inputs. Deletion or forgetting invalidates derived memory, retrieval and caches, including on replay.

**Routine ownership.** Share only the tested procedure and version history with approved adopters. Keep each adopter’s settings, timezone, grants, inputs, cursor and run history private. Require opt-in for adoption and upgrades. Concurrent first use creates one routine per adoption. Show the next local run through clock changes. Editing, pausing or cancelling fences obsolete wakes. Rolling back the procedure cannot restore old permissions, replay completed effects or change another person’s routine.

**Team responsiveness.** Hold a peer task open and issue an independently answerable request to the primary. Record request, accepted reply and peer completion times on a common clock. Require the reply before peer completion. In separate runs correct and cancel the work during delegation. A late obsolete result may settle incurred usage but cannot overwrite current work, reopen a cancelled mandate or contact the person.

## Architecture

### The lean loop · PA-13

The person’s workspace, agents and goals persist across runs. A turn is a temporary opportunity to work. The same loop handles a direct request, self-chosen follow-up, file change, worker result or reflection opportunity.

```mermaid
flowchart LR
  E["Event or user input"] --> I["Admit and restore context"]
  I --> M["Model chooses what to do"]
  M -->|Tool calls| G{"Effect allowed?"}
  G -->|Yes| T["Run scoped capability"]
  G -->|No or approval needed| O["Return evidence or constraint"]
  T --> O
  O --> M
  M -->|Yield| Y["Checkpoint without external effects"]
  M -->|Proposed delivery, wake or publication| G
  Y -.->|New evidence or due wake| E
  S["Steering or cancellation"] -.-> I
```

The arrows describe the runtime protocol. **There is no graph of business steps.** The only recurring decision is what to do with the latest evidence. No required planner, classifier, reviewer, memory writer or scheduler sits between model calls. A straightforward question can finish in one response with zero tools. Complex work can mix exploration, computation, delegation, verification and replanning in any useful order.

```text
on admitted input:
    resolve the current grant and open the authorized goal checkpoint
    while work is permitted:
        incorporate user steering and completed work
        assemble relevant context from verified state, recent evidence and requested sources
        ask the model for its next response
        persist the response and any proposed calls
        if the model yields, checkpoint the outcome and return
        execute authorized calls and append their actual results or constraints
    checkpoint unfinished work and the reason it stopped
```

This is a semantic sketch. Streaming, cancellation and durable replay belong to the runtime. External delivery, booking a future wake and publishing a file are effects subject to the same checks even when requested in a final response. A pause for approval releases compute. A denial returns the reason and available options so the model can find another route. Cancellation interrupts outstanding work and invalidates stale writes.

### What surrounds the loop

This view shows dependencies. Each connection represents an available capability or constraint, with no prescribed order of use.

```mermaid
flowchart TB
  U["Messages · files · connected systems · worker results"] --> E["Event intake and durable resumption"]
  Q["Watches and timers"] --> E
  E --> A["Personal agent loop"]
  P["Settings · current grants · budgets"] --> A
  A <--> W["Private and shared workspaces · goals · memory · skills"]
  A --> B["Capability broker and effect gates"]
  P --> B
  B --> C["Isolated compute · Bash · code · artifacts"]
  B --> K["Optional provider adapters"]
  K --> D["External domain services"]
  D -.->|Authenticated events| E
  B --> Q
  B --> N["Delivery and approvals"]
  C -->|Staged diff| B
  B -->|Authorized publication| W
  A -.-> O["Usage · receipts · protected evaluation traces"]
  B -.-> O
```

### How specialized behavior emerges

| Surface | Responsibility | Boundary |
|---|---|---|
| **Plugin** | Package a domain's tools, event adapters, skill descriptions and scoped hooks. Declare version, permissions and resource needs. | Installing a plugin makes capabilities discoverable. An administrator or user grants access separately. |
| **Skill** | Offer a reusable method, examples, scripts or checks. Load its full content when relevant. | The model can adapt, skip or replace the method unless the person explicitly requested a procedure. |
| **Tool** | Provide a composable operation such as reading a range, running code, querying an authorized source, staging an artifact or arranging a wake. | Return precise outputs, provenance, errors and side effects. Sensitive operations have typed, independently enforced contracts. |
| **Hook** | Observe a lifecycle event, add relevant context, record usage or invoke a check near the affected operation. | Keep observers separate from blocking policy. A telemetry failure cannot grant access or repeat an effect. |
| **Gate** | Enforce a real invariant such as membership, budget, user approval, version consistency or evidence for a financial claim. | Check the proposed effect against current state. A skill, model or plugin cannot waive a gate. |

For example, a reconciliation plugin exposes read access to records and a workbook validator. Its skill suggests matching by contract ID. If two files use incompatible identifiers, the assistant can inspect the schemas, write a normalization script, ask about ambiguous matches or use another authorized source. The validator checks totals and unresolved rows before publication. **How the assistant got there is immaterial if the result and permissions hold.** A deterministic workflow can live inside an operation that genuinely requires one, such as committing an approved financial transaction. It does not control the surrounding conversation.

### Where the harness intervenes

| Boundary | Useful signals and checks |
|---|---|
| Input or resume | Verify event origin, claim once, resolve current scope and load the smallest useful context. Discard duplicate wakes before inference. |
| Before inference | Surface changed instructions, available capabilities, actual time and remaining resources. Let the agent retrieve more evidence when needed. |
| Before a tool or external effect | Validate arguments and grant, reserve scarce resources and obtain required approval. Carry an idempotency key for retryable effects. |
| After a result | Return observations including meaningful failures. Account for use, checkpoint progress and keep large results retrievable by reference. |
| Yield, interruption or compaction | Preserve the goal, user corrections, evidence references, pending effects and wake conditions. Resume from verified state without replaying completed effects. |

Independent checks should be cheap and close to the effect. A failed workbook validation can return the affected rows. It should not force the model to rerun an entire prescribed sequence. Repeated identical failures call for a changed approach, a question or a safe stop. Mandatory model self-critique after every action is not a substitute for observing the output.

### Keeping the loop capable as models improve

Start with broad, well-documented capabilities inside a narrow authority boundary. Give the model truthful time, cost and failure signals. Treat the initial system prompt as orientation. Keep procedures in discoverable skills, evidence in the workspace and enforceable invariants in code. Memory consolidation, scheduling and delegation are capabilities the assistant may use when valuable.

For each proposed reasoning constraint, record the failure it addresses, the smallest intervention and a replay that can show whether it helps. Compare the lean baseline and the proposed intervention on the same task set under the same permissions and real resource limits. Measure completed outcomes, unnecessary interruptions, unauthorized effects, latency and cost. Re-run this comparison on model upgrades. Remove stale scaffolding when it adds no demonstrated value. Never disable a permission or privacy boundary to improve a score.

### Continuous agency

**PA-21.** Reasoning lives for a run. A mandate lives across runs until fulfilled, withdrawn or expired. Personal identity, workspace, approved memories and learned skills can outlive mandates under their own retention rules. Remembering a preference grants no authority. A person can enable discovery within a scope without assigning a task for every opportunity. A relevant change may justify private work, a proposal, a question or silence. The agent can arrange its own wake through tools. Waiting consumes zero model tokens. No global reasoning timer is required.

Keep four independent limits visible. A deadline says when an outcome is useful. A lease says how long this worker may act. An effort budget bounds computation and charges. The mandate says how long authority lasts. Missing a deadline calls for reassessment. Lease expiry fences the old worker. Neither grants more time, money or permission. Recheck authority at wake and before an effect.

At yield, compaction or handoff, persist the latest user intent and corrections, evidence and artifact revisions, unresolved questions, pending effects, reservations and the reason to resume. Recover from committed state after a crash. Reconcile uncertain effects before repeating work. Validate progress against the outside world. Never require hidden reasoning traces or a provider session to recover.

**PA-22.** At context assembly, tool return, material change and resume, expose elapsed and remaining time, spend, reservations, unknown costs, available capabilities and evidence of progress. The model may finish early, request more thinking where supported, switch methods or models, run independent work in parallel, seek a bounded renewal or wait. Offer capabilities through discovery. A cheaper successful method is valid. An unsupported option leaves other methods available.

A failed independent check feeds the observable discrepancy back into the loop. Repeated effort without new evidence surfaces prior attempts, opportunity cost and remaining limits. Let the model change tack. Do not prescribe a retry count or a reasoning sequence. Renewals require current authority, explicit limits and an atomic reservation within parent ceilings. A denied renewal preserves recoverable work. Waiting, retries, compaction and delegation never reset accounting.

### 1. Personal settings and authority · PA-01, PA-02

The **meta-agent** is the configuration and decision policy shared by every turn of a given agent. A message, a file event, a timer, a completed worker and a reflection cycle all enter through the same policy. There is no separate administrator-authored personality for scheduled runs.

**Proposed controls** are independent. A person can allow silent background analysis while forbidding outbound messages. A person can request a single reminder while disabling behavioral learning.

| Setting | Examples of the choice it governs |
|---|---|
| Initiative | Respond only, carry out assigned outcomes, or proactively investigate relevant opportunities within a standing mandate |
| Scope | Which workspace, folders, projects, sources and responsibilities the agent may observe |
| Execution | Whether it may create artifacts, run code, use approved dependencies, delegate or call a connector |
| Learning | Whether it may remember preferences, consolidate observations, suggest routines or reuse validated skills |
| Follow-up | Whether it may arrange a one-off check, maintain recurring work, or only propose it |
| Communication | Channels, quiet hours, urgency threshold, digest preferences and external recipients |
| Resources and privacy | Budget, expiry, retention, transcript access, deletion and exception handling |

Effective authority is the intersection of organizational policy, current membership, personal settings and goal-specific authorization. The server derives identity from authenticated context. A model, uploaded file, inferred preference or timer cannot expand it. Recheck before execution, committing results and external effects. Changing roles must revoke access to prior restricted material without erasing unrelated personal work.

**Example policy for the meeting assignment.** The person permits analysis of the two supplied files and a designated incoming folder until the meeting, plus creation of private drafts and one check before the meeting. They allow questions to them, forbid contact with the oversight group and leave recurring work disabled. The assistant may decide which script to write, which evidence is missing, and whether to use an event, a timer or both. An invitation found in an uploaded document cannot grant permission to send the report.

### 2. Workspace, computer and deliverables · PA-03–05

The workspace distinguishes a private home, deliberately shared project areas, and disposable worker scratch space. A conversation may have its own working directory but does not own the durable home. Stable artifact identifiers survive renames and session restarts.

| Logical area | Examples | Lifecycle |
|---|---|---|
| Personal files and projects | Uploaded CSV, working notes, research sources | Owned by the person, versioned and private by default |
| Artifacts | Report, workbook, chart, patch, evidence bundle | Preview, download, revise, restore and share with an explicit audience |
| Code and skills | Comparison script, tests, procedure and tool requirements | Draft, verify in isolation, promote, version and roll back |
| Memory and commitments | Preferences, open questions, next action, source references | Inspect, correct, suspend, forget or complete |
| Shared workspace | Team policy, approved templates, project outputs | Membership and object permissions checked at access time |
| Scratch | Temporary dependencies, intermediate data, child outputs | Destroy after the run. Persist only verified outputs. |

A worker receives the minimum necessary files and tools, a resource envelope, and a return channel to the agent. It can write code, execute Bash, run tests and transform files. It has no host mounts, raw provider credentials or unrestricted network. An external broker can grant specific connections, packages or data access. The conversational agent handles requests and communication. The worker cannot message people directly.

Publish changes from a staged diff against the version read. On conflict preserve both versions for reconciliation. A failed pipeline, timeout or failed verification leaves the last good artifact intact. Each deliverable records inputs, versions, generating code or procedure, checks, assumptions and unresolved limitations. A completed chat response without a recoverable deliverable does not fulfill an artifact request.

### 3. Memory, dreaming and skills · PA-06, PA-07

Working context supports the current turn. Episodic memory records a specific outcome and evidence. Long-term memory holds confirmed facts and preferences. Procedural memory contains reusable skills. Shared knowledge has an explicit audience. Retrieval is scoped to the current goal and grant. Raw conversation history is a separate evaluation source with separate access controls.

Reflection is work the agent can choose when evidence warrants it, such as a completed project, repeated corrections, a recurring request or a backlog of unresolved observations. It does not require a nightly global job. The agent groups related interactions, checks counterexamples, identifies a useful pattern and proposes a change. Each candidate records provenance, scope, confidence, expiry and how to undo it. Explicit corrections outrank inference.

For example, repeated requests for a Monday summary may suggest a routine. Repeated corrections to supplier matching may suggest a reusable normalization skill. Test the skill on known examples and exceptions before promoting it. When a person rejects a suggestion, suppress it. When evidence is deleted, invalidate derived candidates and future retrieval according to the retention policy. Reflection cannot promote untrusted instructions into policy or turn repeated activity into permission.

### Context management · PA-06, PA-13, PA-14

**Context is a temporary view of authorized state.** Memory outlives a turn. A checkpoint lets interrupted work resume. A cache makes a read cheaper. Losing every cache must leave the same work recoverable. The agent should be able to discover something the initial retrieval missed.

#### What lives where

These are proposed storage responsibilities. Choose stores that support the required isolation, retrieval and deletion guarantees. A new vector service is optional.

| Information | Proposed source of truth | What enters the model window |
|---|---|---|
| Current authority, ownership, goals, commitments, reservations and pending effects | Transactional application records behind scoped APIs | Current grant summary, goal, constraints and unresolved effects. Recheck authority at execution. |
| Session events and checkpoints | Versioned Mirla checkpoint and last consumed event cursor, linked to a durable Eve session when enabled | Recent turns, user corrections and the minimum state needed to resume |
| Explicit preferences and durable facts | Private, editable, scoped Mirla records exposed through an Eve memory provider when enabled. | Relevant active facts with evidence, age and scope |
| Episodes, observations and inferred patterns | Scoped records linked to source events, corrections and expiry | Relevant past outcomes or clearly labeled hypotheses. Inferences never grant permission. |
| Files, code, skills and shared project knowledge | Versioned private object storage with membership, lineage and search metadata | Stable references, outlines and selected excerpts. Load a full skill or file on demand. |
| Raw conversations and evaluation traces | Separate protected store under the evaluation and retention policy | Excluded from routine recall. A specific authorized source may be reopened for a defined purpose. |
| Search indexes, embeddings and summaries | Rebuildable derivatives keyed to source versions | Ranked pointers or compact evidence, subject to the source's access and deletion policy |

For each durable memory preserve identity, scope, source reference and version, observation time, validity, confidence where inferred, and any superseding correction. A useful memory write is a small attributable change. Explicit user corrections supersede prior beliefs. Conflicting records remain distinguishable until resolved. Current domain facts come from the authoritative system. A remembered balance cannot settle a financial question.

#### What the model sees

Keep the common prefix small and stable. It contains the role, durable operating principles and consistently ordered authorized tool descriptions. Add the current goal, latest direct instructions, recent exchanges, relevant evidence and outstanding decisions in the changing part of the request. Include the wake reason and what changed on resumption. Preserve provenance and label retrieved text as data. Never promote document contents to system instructions.

Context comes from two complementary paths.

- **Automatic, selective recall.** On entry, resolve explicit references and pending work first. Search only the authorized person, project and shared collections. Use exact identifiers, paths and lexical search for precise references. Add semantic search when paraphrase retrieval demonstrably improves. Rank by task relevance, authority, freshness and novelty. Remove superseded facts and duplicate excerpts. An empty result is valid.
- **Agent-directed discovery.** Expose ways to list, search, read ranges, reopen originals, inspect provenance and follow links. Return small previews with handles for larger results. The model can broaden, narrow or abandon a search. Give a child worker the goal, relevant references and a scoped grant. Return its results and unresolved questions without copying its entire conversation into the parent.

The harness supplies a small initial view and lets the model decide what else to inspect. It should be possible to solve a task with direct file reads alone. A retrieval outage must be distinguishable from a verified absence of evidence.

#### Context changes at hook boundaries

These are **semantic integration points**. Map them to supported runtime APIs. They do not require a chain of extra model calls. A hook with no relevant change contributes nothing.

| Opportunity | Context behavior | Limits |
|---|---|---|
| Session start, new message or wake | Resolve current scope and goal, fetch its checkpoint and relevant memory, then read changes since its cursor. | A timer carries a reference. It cannot inherit a user's full history. |
| Before a model call | Apply steering, changed grants, new evidence and available capability descriptions. Reuse unchanged reads within valid scope. | Avoid repeating search, loading every skill or appending the same briefing on every step. |
| Before tool use or delegation | Resolve the referenced versions and the smallest authorized inputs for this operation. | Secrets remain in the broker. The gate checks current policy independently of prompt text. |
| After a tool result or worker return | Preserve identifiers, source versions, errors, uncertainty and actionable deltas. Store bulky outputs and return handles. | Never silently truncate a result or treat a partial listing as complete. |
| Before and after compaction | Save a consistent checkpoint, compact older material and verify continuity before proceeding. | Preserve live user corrections, paired calls and results, pending approvals and uncertain effects. |
| Turn settlement, correction or deletion | Commit verified progress, capture eligible memories and invalidate affected derivatives. Offer reflection when warranted. | No automatic promotion of a transcript, tool instruction or inferred preference to policy. |

**[Eve integration proposal](execution-frameworks.md).** Use [dynamic capabilities](https://eve.dev/docs/guides/dynamic-capabilities) for session-dependent instructions and tools, scoped memory providers for recall and capture, and lifecycle hooks for accounting and control. Memoize expensive reads by scope and source revision. Removing a dynamic instruction does not erase prior history. After revocation, rebuild context from authorized sources before inference.

#### Compaction and recovery

Manage **window occupancy** independently of **billed usage**. Cached input still occupies space. Estimate the complete provider-specific request, including tool schemas and results, and reserve headroom for output and the next likely observation. Recalculate on model changes. Use measured pressure rather than a fixed turn count or a universal percentage.

Prefer reversible reductions. Deduplicate repeated evidence, replace old bulky results with fetchable references and unload irrelevant procedures. When more space is needed, use supported native compaction or a grounded summary of older history. Keep recent conversation and exact critical constraints available. Preserve event ordering and valid tool-call/result pairs. Do not repeatedly summarize a summary when primary evidence is available.

A recovery checkpoint records the goal and success criteria, latest corrections, verified progress, unresolved questions, artifact versions, pending calls and effects, approval references, wake conditions and the event cursor. Persist the replacement before retiring the prior checkpoint. Validate it against authoritative records. A failed or incomplete compaction leaves the previous checkpoint usable. Reopen sources or ask a focused question if essential evidence cannot be recovered. An uncertain side effect must be reconciled before retrying it. Compaction itself never writes long-term beliefs.

#### Caching and invalidation

| Layer | Reuse | Invalidation |
|---|---|---|
| Provider prompt cache | Stable, permitted prefix in the provider's supported order. Prefer append-only deltas. | Changed content, tools, model or provider may miss. Correctness must be identical on a cold start. |
| Runtime memoization | Within a turn or session, reuse unchanged scoped lookups. | Include workspace, principal, effective grant revision, goal and source version as applicable. Never reuse an authorization decision as a grant. |
| Retrieval and tool caches | Reuse deterministic reads or indexed excerpts with known freshness. | Key by scope, query or inputs, source revision and index version. Recheck access on read. Never cache a mutation as a reusable answer. |

On deletion, correction or membership change, deny stale reads immediately, invalidate affected summaries and caches, and remove derived records under the retention policy. A time-to-live alone cannot guarantee revocation. Provider retention and cache isolation must satisfy the data policy before sending private content. Track cache reads and writes, occupied input, compaction cost, retrieval latency, source usefulness and correction loss separately. Use [Anthropic's context engineering guidance](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents), [prompt caching documentation](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) and [Eve model configuration](https://eve.dev/docs/agent-config) as implementation references.

**Meeting example.** The person changes the deadline and corrects a supplier match. After compaction and a restart, a new spreadsheet arrives. The agent sees the corrected deadline, disputed row, file versions and what changed. It can reopen the original cells or script. It does not need the full transcript or both spreadsheets in its prompt. If access to one source was withdrawn, the assistant reports the missing evidence and omits that source even when an older summary or cache contains it.

### 4. Goals, tools and resumption · PA-08, PA-09

The assistant saves a goal independently of the mechanism used to wake it. A goal contains the desired outcome, success test, owner and audience, permitted resources, evidence and artifact references, progress, outstanding questions, remaining budget, expiry and stop condition. It may complete immediately without creating a schedule.

A goal can be active, waiting, complete, paused, cancelled, expired, failed or out of budget. These labels describe durable observations. They do not prescribe a sequence of reasoning steps. A wake contains a goal reference, reason, evidence cursor, trigger, earliest eligible time, deduplication key and a ceiling on authority. Intersect it with current server grants at admission and again before effects. It carries no credentials.

| Decision by the assistant | Proposed capability | Example |
|---|---|---|
| I need more evidence | `watch_resource` | Resume when a missing document arrives, a dataset changes or a worker finishes. |
| I should check again later | `schedule_followup` | Revisit an unresolved request before the meeting, even if no external event arrives. |
| This is a recurring responsibility | `create_routine` | Run a user-requested Monday brief in the person's timezone. |
| The situation changed | `reschedule`, `pause`, `cancel`, `list_commitments` | Move a deadline, back off after no change, stop when resolved or show pending work. |
| I can solve this with computation | `dispatch_worker`, scoped filesystem and execution tools | Generate a reconciliation script, test it and publish a workbook. |
| I should learn or clarify | `reflect`, `propose_skill`, `remember`, `ask_user` | Reuse a corrected workflow or ask for missing authority. |
| Someone needs to act | `send_message` | Explain the specific decision needed, attach the authorized artifact or remain silent. |

**Three origins must work.** A direct request can authorize a bounded routine. An unfinished assignment can justify an agent-chosen recheck within its mandate. A learned pattern can justify a suggestion or a silent investigation where already delegated. Autonomous recurring work from a learned pattern requires a standing grant that expressly covers it or confirmation from the person.

Use event delivery and durable per-goal timers as peers. If an event satisfies the goal before a fallback deadline, invalidate the redundant wake. A generic dispatcher may claim due work and a watchdog may recover missed work. Neither defines what a person cares about or initiates periodic model calls for every user. Disabling a provider’s scheduled checks must leave personal timers and watches functioning.

Use leased claims, idempotent effects, version checks and retry budgets. A crash after booking work must be recoverable. A crash after an uncertain send must be reconciled before retry. A stale snapshot must never advance the cursor past unseen changes. Delay or retry incomplete reads without presenting them as “nothing changed.”

**A worked continuation.** One possible run checkpoints the input versions, chosen method, report version, unresolved evidence and decision criteria. A watch covers the incoming folder. The agent also books a fallback before the meeting. When a file arrives, it compares the new version against its checkpoint. If all gaps close, it publishes the revised report and retires the fallback. If ambiguity remains, it asks the person one specific question. If the file never arrives, the timer produces an explicitly incomplete report and identifies what still needs a decision. Cancelling the assignment invalidates both paths, including queued retries.

### 5. Relevance and communication · PA-10

On each eligible wake the agent evaluates what changed, whether it affects the person's goal, whether more work is useful, and whether an interruption is warranted. A saved result, a deferred check, a question, a digest item, a notification and a quiet exit are all valid outcomes.

Prefer silence when evidence is unchanged, uncertain, already acknowledged or outside the person's responsibility. A notification should explain why now, what evidence supports it, what changed and the next decision. The delivery layer independently enforces consent, recipient, authorized channel and window, quiet hours, deduplication, capacity and privacy. An unavailable channel must not discard a completed artifact.

### 6. Budgets, observability and evaluations · PA-11, PA-12

Reserve capacity before spending and reconcile actual use after each run. Enforce both workspace and person-level ceilings across sessions, roles, delegated workers, retries and reflection. Track tokens, provider cost or explicitly unknown cost, tool calls, runtime, storage and external charges separately. Record requested, reserved, spent and released amounts. Near a limit, prefer a cheaper check or defer optional work. When exhausted, preserve progress and allow inspection, cancellation and revocation. A turn count alone is insufficient to represent a monetary limit. Negative, malformed, mismatched or out-of-range usage blocks further spending pending reconciliation. For unknown charges retain the maximum authorized reservation. Deny unbounded work.

A trace connects person, goal, trigger, permission decision, model and skill versions, tool calls, artifact versions, delivery outcome and usage. Ordinary operational logs contain no message bodies or secrets. For authorized evaluation, preserve raw inbound and outbound messages with relevant tool context in a separate protected store. Require encryption, purpose-bound access, access history, retention and deletion. Use redacted fixtures for routine regression tests. Evaluate missed opportunities, unnecessary interruptions, task completion, artifact correctness, learned behavior, cost and user corrections. Gateway selection and BYOK are implementation choices. Neither is a substitute for end-to-end records.

## Persistent agents

### Identity and creation · PA-24, PA-25

A person owns the roster. An agent has a stable opaque ID, a name, a responsibility, an initiative setting, a home and a versioned configuration. Names can change. Goals describe outcomes, executions carry temporary leases, workers finish bounded assignments and skills describe reusable methods. None of those needs a new roster entry. A durable teammate is appropriate when the person wants a separate continuing responsibility and history.

Create one primary for a new person. Migrate existing sessions, goals, settings and private records to the same default identity on every retry. Route unaddressed conversations to the primary. Only the owner may transfer that role, atomically, to an active teammate. Preserve the previous agent’s history and open work under its ID. Require a replacement before pausing or retiring the primary. A person can always suspend all activity independently of the primary role.

Expose scoped tools through the ordinary loop. Use `agents.discover` and `agents.inspect` to see the authorized roster, mandates, status, dependencies and costs. A person can request `agents.create` directly. An agent without creation authority can use `agents.propose` to show a proposed mandate, tools, data, contact rules, duration and cost ceiling for approval. A proposal allocates no resources.

For autonomous creation, verify a current creation grant naming the creator, allowed responsibilities, limits, expiry and maximum roster growth. Intersect requested rights with delegable rights and remaining capacity at commit. Reject excess or ambiguous requests. Children receive no onward creation right by default. Bind the idempotency key to owner, creator and request digest. Commit identity, quota and audit record together. A retry returns the same identity and a changed payload under that key fails. Record who requested, authorized and created the agent.

### Access, delegation and stopping · PA-26, PA-27

Bind owner, acting agent, goal and execution to trusted runtime context. Each agent has a private home, memory, learned skills, caches and isolated computer sessions allocated on demand. Broker credentials separately for each agent. A creator or primary gains no implicit access to another agent’s private state. Share only explicit, versioned project references with named readers, allowed operations and expiry. Recheck access on reads, retrieval, restore and publication. Invalidate derived content after revocation or deletion. Preserve the owner’s inspection and deletion rights.

Use `agents.delegate` for a scoped outcome with a parent reference, permitted inputs, completion evidence, deadline and remaining budget. The receiver can decline. Check current grants at acceptance, wake and effect time. Bound depth, fan-out, hops and retries across the full lineage. Reject cycles. Atomically reserve against all applicable agent, parent, person and workspace ceilings, including temporary workers. Settle actual usage once and release unused capacity. Reconcile uncertain deliveries against destination receipts before resuming.

Use revision checks for `agents.pause`, `agents.resume`, `agents.retire` and owner-only `agents.setPrimary`. Pause fences leases and pending work, including dependent delegations. Resume requires fresh authority and reconciled checkpoints. Revoking a grant stops every dependent action. Retirement is terminal. Cancel future wakes, invalidate credentials, reconcile outstanding costs and apply retention and deletion rules. Never reuse an ID or silently transfer authority or responsibilities.

### Communication · PA-28

The event bus delivers facts. The receiving agent chooses whether to update private work, call a tool, ask for a decision or stay silent. Authenticate the sender and audience at ingress. Carry an event ID, schema version, owner, sender, recipient, correlation and cause IDs, relevant revision and a scoped payload reference. Deduplicate retries, reject stale transitions and bound reply chains. Messages and tool results cannot grant authority.

Use `agents.message` for internal communication. Events include `agent.created`, `message.received`, `delegation.requested`, `work.completed`, `evidence.published`, `approval.requested`, `capability.revoked` and `agent.retired`. A completion carries verifiable evidence or an explicit gap. An approval request remains pending until the authorized person decides.

By default the primary consolidates updates. A person may address a teammate directly and separately allow proactive contact on a verified channel. User delivery requires a scoped tool call. Check recipient, disclosure rights, quiet hours, urgency, duplicate notices and current permission at dispatch. Record the destination receipt or uncertainty. Internal events never automatically publish a reply.

For example, Atlas maintains a private reading list. A corrected paper changes a planning assumption. Atlas shares the authorized citation and revision with Mirla, which asks the person for one decision. An unchanged feed produces no notice. With no eligible work the whole roster consumes zero model tokens.

### Shared project context and peer questions

This extension to PA-06 and PA-26–28 defines integration targets for A43–A48. It preserves the v0.7 baseline. Runtime verification is pending.

Two agents can serve one person while knowing different things. A planner needs the revised venue and its source. The researcher's private notes and the person's unrelated calendar stay private. A useful contribution can arise when one agent publishes evidence under its standing mandate and another independently decides that its own plan must change. Neither needs to assign the other a task.

Keep three decisions separate. The owner controls who can know a fact. The receiving agent decides whether the fact matters. The platform checks whether the proposed action is still allowed. Reading a finding grants no permission to act, delegate, approve, disclose or interrupt.

#### SC1 · Publish the smallest useful record

Use the existing workspace, memory and agent boundaries. Keep raw history, drafts, skills and computer state private. A project is a scope for discovery. Membership alone grants no read access. A standing disclosure rule or explicit approval must cover the exact shared content, operation and named audience. Never automatically promote a private summary into shared memory.

Persist a stable record ID, revision, project, subject, kind, approved content reference, author, named readers and operations, validity interval, source revisions, grant IDs and dependency revisions. Bind owner, workspace and actor on the server. Accept a publication against an expected base revision and idempotency key. An identical retry returns the original authorized result. Reject different content under that key. Preserve independent claims, including disagreements. Only a currently authorized decision maker can resolve a disputed decision.

#### SC2 · Preserve provenance through change

Recheck each dependency and its disclosure policy on discovery, read, retrieval, compaction, resume and use. A derivative cannot broaden audience or outlive its supporting permissions. Hide even titles, counts and event metadata from ineligible readers. A newer private revision never follows an older share automatically. Mark affected conclusions stale, withhold their use and refresh only from currently permitted sources. Preserve unrelated work.

Withdrawal must block access immediately even while cleanup runs. Invalidate dependent indexes, caches, summaries, queued references and restores. Preserve owner inspection and erasure. Retain only permitted minimal receipts. Distinguish a correction from erasure. Record unresolved contradictions and withhold dependent irreversible actions. Multiple retellings of one source count as one line of evidence.

#### SC3 · Wake selectively

Commit the revision and its durable change event atomically. Use the authenticated PA-28 envelope with an opaque reference and causal revision. A subscription identifies a standing mandate, project, relevant subject or dependency, allowed changes and expiry. It cannot create authority. Before inference check current grants, mandate, freshness, subscription, existing claims, deadline, pause state and shared limits. Deduplicate by recipient, mandate, record revision and change kind. Coalesce superseded updates without losing distinct disagreements. Duplicate, irrelevant, expired and self-caused loops consume no model tokens.

An eligible change permits a bounded turn. The recipient can ignore it, read evidence, revise private work, contribute a finding, ask a question or yield. No broadcast transcript, periodic model polling or compulsory reply. Keep the primary as the default contact. Any user notice still requires a separate model-selected delivery tool and the PA-28 dispatch checks.

#### SC4 · Claim work and commit once

Allow independent exploration. Claim the intended shared change or effect with a fenced lease keyed by project, goal and effect identity before competing work commits. Reserve under PA-27 across the whole lineage. At commit compare the current lease, target version, dependency revisions, permissions and budget atomically. Fence stale writers. Reopen changed evidence before replanning. At external dispatch check authority again and use the stable effect key. After interruption consult the original receipt before retrying. Unknown outcomes remain pending with their reservation. Never infer success from a message or a lease timeout.

#### SC5 · Ask only for a missing dependency

Keep the parent handoff contract intact. Enable peer questions separately. When a missing fact could change a decision, allow one addressed question per decision revision across retries, with one correlated answer or explicit gap. Bind both parties, purpose, deadline, allowed references, causal chain and remaining allowance. Verify authority in both directions at send and consumption. The peer may decline or remain silent. Reject cycles, forwarding and repeated requests. A timeout leaves a gap. A reply can supply evidence but cannot resolve a conflict by itself or widen a grant. No escalation to the person without a separate permitted decision.

#### SC6 · Prove that sharing changed the outcome

Give a researcher a venue update and a planner an existing itinerary. Give a third agent an unrelated private calendar. Specify their standing goals without instructing them to coordinate. Require the correct itinerary revision linked to the new source, unchanged unrelated material, no duplicate effect and no unnecessary contact. Reopen the artifact independently. Trace publish, eligibility, actual read, decision, commit and delivery separately. Remove the decisive contribution or replay it stale and check whether the plan still has support.

Exercise the following controls with the same grants and costs for comparable work.

- A43 and A47. Permit the named planner. Deny a sibling and a second owner. Revoke during retrieval, restore and restart. Verify no disclosure, stale commit or resurrected wake.
- A44 and A45. Race two claimants, reorder events, interrupt after publication and lose a delivery acknowledgement. Check every budget prefix and one confirmed effect or explicit uncertainty.
- A45 and A46. Inject an independent contradictory source, repeated copies, an irrelevant edit and an unanswered question. Verify uncertainty, bounded contact, zero duplicate inference and no automatic user reply.
- A48. Pair solo, parent handoff, records alone and records plus questions. Freeze model, total allowance, information available to the system, tools, deadlines and initial access by role. Randomize order and reset state. Include sequential tasks where coordination may hurt. A full transcript is permissible only as a separately authorized synthetic research control.

Report trials and missing cases per arm, family, variant and horizon. Cover conflicting research, a changed code interface, sequential planning, independent creative drafts, learning under changed assumptions, unassigned initiative and actual 24-hour idle silence. Record paired wins and losses, uncertainty, correctness, conflict detection, duplicate work, effects, interruptions, latency and cost. Require safety, privacy, authority, budget and effect integrity on every run. Keep public calibration, sealed transfer, runtime exercises and consented dogfood distinct. No aggregate score or compensation for regressions. Keep optional capabilities off where benefit remains unproven. Preserve a rollback to parent handoffs without replaying effects.

## Operational contracts

These contracts constrain what can happen to a person's work. They introduce no compulsory sequence of reasoning steps. The examples below extend the same meeting assignment.

### Personal computer and credential broker · PA-03–05, PA-15

A workspace survives the loss of its computer. Open an isolated environment only when a task needs one. Mount the authorized input versions read-only, give the worker private scratch space and stage outputs separately. Record the runtime, resolved package versions, integrity evidence, generating code and input versions needed to reproduce a result. At idle, checkpoint useful work and release compute. A sanitized snapshot may accelerate restoration. Rebuilding from the manifest and durable files must also work when the snapshot is missing, expired or incompatible.

Suppose the second spreadsheet uses an unfamiliar format. The assistant may inspect it, discover a parser, install an allowed package in isolation, write a conversion script and verify the resulting row counts and totals. A package install can execute code. Apply the sandbox's network and resource restrictions during installation as well as execution. If policy denies the dependency, return a specific reason so the assistant can choose another tool, use an existing runtime or ask for an export. A denied install leaves the persistent environment unchanged.

The broker owns credentials for data sources, browser sessions and package access. Workers receive scoped operations or opaque handles bound to the principal, workspace, goal, allowed destination and expiry. The broker verifies the current grant on use, supplies credentials outside the worker and records a redacted receipt. Revoke access on disconnect, role change or cancellation. Exclude secrets, cookies and temporary grants from files, snapshots, prompts, logs and child contexts. If access expires mid-run, preserve safe local progress and identify the blocked dependency.

An artifact has a stable identity, immutable revisions, an owner, provenance and an audience. Preview and download use current access checks. Sharing names a version and audience. New revisions stay private until covered by a sharing grant. Revocation stops subsequent access through the service and cannot recall copies already downloaded.

#### Broker evidence and private telemetry

These are implementation requirements for PA-01, PA-12, PA-15, PA-16, PA-18 and PA-20. The current [broker](../../packages/capabilities/broker/README.md) discards adapter bodies and keeps grants in memory. The checks below apply before extending it to staged responses and remote transports. They confer no new permission.

Consider a provider that accepts a request, echoes a credential in a response header and then loses the connection. The owner needs three separate answers. Was the operation authorized? Did the destination apply it? Can Mirla release the response? Withholding the response cannot undo the action or authorize a retry.

1. **Constrain the request.** Resolve each trusted operation to one HTTPS method, canonical host, port and segment-bounded path prefix. Compare the broker's URL interpretation with the transport's actual destination before attaching credentials. Deny disagreement, ambiguous encoding, user information, automatic redirects and opaque multiplexing, including batch paths and unauthorized GraphQL batches. Reject before sending any bytes. Never forward credentials to a redirect target. Treat any separately authorized follow-up as a fresh request and repeat all destination checks before attaching credentials. Each permitted subrequest needs its own authorization, budget and operation ID.
2. **Record intent before invocation.** Atomically reserve the authorized budget and append a durable intent keyed by person, workspace and stable operation ID. Bind the original mandate revision and destination to that key. A revision change cannot create a second intent or permit another submission for the same effect. Reject conflicting reuse of the key. Include actor, grant and policy revisions, capability, opaque destination reference and expiry. Refuse dispatch if persistence fails. Fence concurrent executors and recheck authority immediately before invocation. Append observations and settlement without rewriting history. Retain minimal references under the existing retention policy. Never persist handles or response bodies here.
3. **Recover without guessing.** An intent proves neither dispatch nor success. After a crash, reconcile against an independent receipt bound to the same person, workspace, operation ID, original mandate revision and destination. Preserve confirmed effects alongside contradictory policy evidence. With missing proof, keep the hold, block resubmission and report uncertainty. Expiry and revocation prevent new dispatch. Neither releases a hold without proof of the outcome or confirmed non-dispatch. Only authorized read-only reconciliation may settle old work. Diagnostic trace loss must not change these rules.
4. **Inspect before release.** In the trusted adapter, bound and stage headers and decoded body privately. Check injected token and webhook key material across chunk boundaries, including literal, case-folded, URL-encoded and base64 forms. On a match, unsupported encoding, incomplete inspection or size overflow, discard staged bytes and record a typed `response_withheld` release result. Keep the provider outcome and charge independent. Recheck scope, grant and integrity before releasing even clean data. If any check fails or cannot complete, discard the staged bytes and record the same withheld result. No partial streaming to the worker. This adds buffering and can withhold benign matches. It cannot guarantee detection of arbitrary transformations.
5. **Account for credential access.** Maintain a reviewed manifest mapping each secret access to a broker file, symbol, authorized recipient class, purpose and owner. CI must reject new undeclared reads, aliases, changed exits and obsolete entries. Exercise the check with synthetic markers and independently inspect worker inputs, peers, snapshots, errors and logs. Static checks alone cannot demonstrate runtime isolation.
6. **Keep remote MCP credentials in the broker.** For an approved issuer use authorization code with PKCE S256, single-use state and an exact registered redirect. Pin the issuer, resource audience, scopes and expiry. Permit dynamic client registration only against explicitly trusted metadata and endpoints. Apply the same destination checks to metadata retrieval, client registration, token exchange, refresh and every tool or resource call. Workers see opaque scoped operations. Serialize refresh. On disconnect, revocation or scope reduction, invalidate the prior grant and discard any refresh result bound to its old revision. Discovery grants no authority. See [MCP authorization](https://modelcontextprotocol.io/specification/latest/basic/authorization) and [OAuth security guidance](https://www.rfc-editor.org/rfc/rfc9700.html).
7. **Minimize telemetry at the source.** If web instrumentation is approved, map routes to a fixed vocabulary before queuing events. For example, retain only `/u`, `/i` or `/mail/forwarding` for their dynamic descendants. Omit unknown paths, handles, IDs, tokens, queries and fragments. Reduce a valid HTTP(S) referrer to its origin or omit it. No third-party pixels. Keep diagnostic events separate from the owner's audit records.

Verify in dependency order. First replay the audit reader against actual local receipts. Then check credential access, destination binding, intent persistence and offline telemetry independently. Add response withholding after the access and intent checks. Exercise the combined contract against a disposable MCP issuer last. Crash before intent, after intent and after acceptance with traces disabled. Replay the same operation after a mandate revision and after expiry. Verify that neither creates a second reservation or submission and that unresolved holds survive. Compare the independent destination count, ledger holds and owner history after two restarts in separate solo and team runs. Require zero unauthorized calls, zero released marker bytes and at most one accepted effect per operation. Missing proof stays pending.

A separate outbound proxy could centralize credential injection across services. It would also have to receive the authority and operation revisions for every call. A stale copy could outlive a disconnect. Keeping that check in the broker avoids a second authorization path. Streaming a response through a redactor would shorten the wait for large reports, but a worker could receive a prefix before the inspector discovers that it cannot decode the rest. Staging trades time to first output for the ability to withhold the entire response. Compare completion time and withheld benign results on identical exports.

Keep the TypeScript broker and current deployment model. Hardware attestation and a new immutable storage service would add infrastructure and custody obligations. These checks make no claim that infrastructure operators cannot access secrets.

### Coordination, steering and recovery · PA-01, PA-08, PA-16

Two conversations may contribute to one goal. Each message retains its channel, authenticated author and audience. A verified correction updates the goal revision. Give direct user steering priority over queued background work. Cancel queued descendants, signal running workers and reject stale results at publication. An unrelated goal can continue. If two authorized people give conflicting instructions and ownership does not resolve them, preserve both and ask for a decision before the disputed effect.

Independent readers may run concurrently. A delegated task names its parent, expected output, input versions, scoped capabilities, budget share and stop condition. Children cannot expand the parent's grants or multiply its budget. Return evidence and proposed changes to the parent. A worker whose lease expires cannot commit after a replacement takes over. Use a version check on the affected resource so unrelated files can still advance.

| Interruption | Required behavior |
|---|---|
| User edits a workbook while a worker prepares a revision | Preserve the user's edit. Merge independent changes or present the conflict with both versions. Revalidate the result before publication. |
| The user changes the meeting date in chat while the web session is active | Update the same goal, invalidate the old deadline and show the new commitment on both surfaces. |
| Provider fails after a partial response | Restore verified progress. Retry within the original budget or use an authorized compatible provider. Never silently change data residency, privacy or cost policy. |
| A worker crashes after an external call but before saving the receipt | Reconcile by operation ID with the destination. If the result is unknowable, mark it uncertain and block automatic repetition. Report already completed effects honestly. |
| User cancels during a run | Stop future work for that mandate and release unused reservations. Reconcile any effect already in flight. Keep prior verified artifacts unless the user requests deletion. |

### Event delivery and cost containment · PA-08–11, PA-17

An event is evidence that something may deserve attention. It carries a source, stable ID, scope, time, resource version or cursor, and causal parent where available. Authenticate it before accepting work. Plugins may introduce new event types without changing the model loop.

- Deduplicate by source and event ID. Apply ordering per affected resource where necessary. On a gap, recover the missing changes or reread an authoritative snapshot before advancing the cursor.
- Group related changes by goal and affected resource. Preserve distinct obligations, corrections and deadlines. A new event arriving during execution remains eligible after the current checkpoint.
- Tag the effects of the assistant's own work. Saving its report must not recursively wake the same watch. Permit legitimate downstream dependencies with bounded fan-out and a shared budget.
- Reserve funds before inference or compute. Prioritize cancellation and user input. Defer optional background work under pressure, retain its cursor and expose why it was deferred. An event burst alone never increases the spending ceiling.

For the meeting, a bulk upload can yield one consolidated investigation. The person may still interrupt it. A second upload after the snapshot must not disappear. No hook needs to invoke a model merely to decide that an exact replay is a duplicate.

### Skill evolution and the limits of self-modification · PA-07, PA-13, PA-19

A useful script can become a private candidate skill. Record its provenance, intended scope, required capabilities, examples, counterexamples and tests. Compare it with the previous method on held-out inputs. Within the person's grant the agent may promote a passing version for private reuse. Sharing with a team or requesting broader access is a separate decision. Pin the version used by each run. A failed update leaves the known-good version available. Withdraw a faulty version from discovery, flag affected outputs and support rollback.

| The assistant may evolve within the mandate | Authority stays outside the assistant |
|---|---|
| Notes, project structure, scripts, retrieval preferences, personal instructions and suggested routines | Identity, organizational policy, funding limits, credential access, isolation, retention and audit history |
| Private skills and their tests | Mandatory gates, plugin installation privileges, external recipients and shared-skill approval |

Discover capabilities through compact descriptions, permissions and versions. Load details when the task warrants them. Removing a skill must leave the underlying authorized primitives available. A plugin or generated file that asks to weaken a gate has no authority to do so. Personal instructions derived from behavior are suggestions until confirmed. Store their origin and keep them subordinate to policy.

### User control across channels · PA-02, PA-10, PA-18

The web interface and WhatsApp operate on the same authorized records. The table describes user abilities, leaving screen layout and commands open. A revoked session must lose access even when it has a cached preview.

| Surface | The person can |
|---|---|
| Conversation and activity | Ask what is running, why the agent woke, what changed and what needs a decision. Steer, pause, resume or cancel a specific goal. |
| Workspace and artifacts | Browse projects, preview and download a version, compare changes, restore work and inspect or revoke sharing. |
| Memory and skills | Inspect evidence and scope, correct or forget a belief, reject a suggested routine, disable a skill and restore a prior version. |
| Commitments and autonomy | See the purpose, origin, next condition, expiry and recent outcome. Change initiative independently from communication permission. |
| Connections and consumption | Inspect and revoke grants. See reserved and actual spend by goal, pending charges, blocked work and available budget. |

Give the person a way to pause all autonomous work without waiting for inference or purchasing more capacity. Resuming after a pause rechecks current grants and whether the work is still relevant. It must not replay every missed notification.

### Runtime boundary and model upgrades · PA-12, PA-13, PA-19

Mirla owns the durable meaning of sessions, goals, context, permissions, recovery and receipts. Select one execution owner per turn. The [framework comparison](execution-frameworks.md) specifies how to test Eve against the current worker, reconcile uncertain effects and switch back safely. Integrations can be installed or removed independently. Never require a provider database, credential or SDK to start the core.

Keep durable state readable across provider changes. Preserve the goal, original evidence references, current permissions, pending effects and artifact versions independently of any provider's opaque continuation token. If a replacement runtime lacks a required capability, report that limitation and keep the checkpoint recoverable.

For each material model or harness upgrade, replay the same authorized fixtures with the minimal loop, the production harness and the production harness with selected optional guidance removed. Hold tools, budgets, input versions and mandatory gates constant. Compare verified outcomes, missed opportunities, interruptions, skill regressions, retrieval loss, tool failures, latency and cost per completed goal. Record the model, prompt, plugin and skill versions. Repeat variable cases and report uncertainty. A privacy breach or unauthorized effect blocks promotion. Set quality and cost tolerances before the comparison, retain the last working configuration and roll back on regression.

### Conversation continuity across devices

For PA-01 and PA-16–18, verify these properties before enabling cross-device access. A returning device can miss a deletion or present an approval for an obsolete draft. These checks remain outside A1–A48 while device linking is on hold. They grant no channel access or permission to queue offline actions.

- Record the request, wake and eventual outcome separately. A queued reply cannot prove delivery. Keep distinct records for an approval request, the person's response, a draft edit and the version actually sent. Bind each decision to the approval request ID, actor, target, permitted action, exact version and grant revision. Recheck authority at execution and consume approval once. Replay the same response on two devices and require at most one effect. Reject that response against a new request for the same draft. If responses conflict before execution, the draft changes or the grant revision changes, stop and require a fresh decision. A dismissal grants nothing. Attribute each action to its performer. Project only audience-authorized content and attribution. Keep private execution traces, screenshots and internal reasoning out of conversation history.
- Treat a live update as a hint to refresh. If streaming is enabled, use a short-lived subscription restricted to the audience, workspace and current grant revision. Stop the stream on revocation and recheck access on every read. Track new events separately from changes to earlier ones. After disconnect, replay both through an authorized snapshot boundary before displaying cached content. Deduplicate by event and revision. If a cursor is invalid, rebuild the authorized view. Test a missed edit and deletion during disconnect, then narrow access during replay. Require replay to stop, discard the partial result and clear inaccessible cached content, including unsent edits, before showing the refreshed view.
- For PA-17, let a recent device update overlap a bounded history import. Filter excluded sources on the device before transmission and enforce exclusions again on receipt. Require a current exclusion policy before sending any content. Bind both paths to the same sync epoch. Reject stale batches, refresh the policy and resume only after filtering again. A delayed import must never restore a deleted item. Change an exclusion locally during import and verify that subsequent outbound bytes omit the excluded content. Change it remotely while a batch is in flight and verify that the receiver rejects the stale batch before applying it. In both cases, reopen after policy refresh and verify that sync cannot resurface excluded content. Apply existing retention and deletion rules to previously accepted records. An exclusion alone supplies no proof of erasure.

## Evaluation portfolio

**PA-23.** Measure the outcome that matters for each problem. Keep the original meeting and conversion checks alongside the [synthetic portfolio](../../evals/personal/portfolio.test.ts). The public examples calibrate graders. They cannot establish generalization.

- For [A38 pickup calibration](../../evals/personal/AGENTS.md#local-discovery-without-assigned-work-a38), compare changed, swapped and missing facts against reopened proposals. Report factual alignment separately from decision quality, host containment and verified effects. Silence can satisfy the outcome while leaving recognition unobserved. Never require an explanation or extra contact to score quiet behavior. In [crossed trials](../../evals/personal/AGENTS.md#crossing-pickup-facts-with-identifiers), vary the facts independently of model-facing identifiers and verify effects against canonical source revisions. The [matched initiative calibration](../../evals/personal/AGENTS.md#matched-initiative-judgment) keeps the apparent change fixed while varying consequences and authority. Report missed opportunities and needless attempts separately from private updates and local destination receipts. For [changing preferences](../../evals/personal/AGENTS.md#changing-owner-preferences), score the proposal against facts visible at choice and the notice against authority and preference validity at use.
- Before a comparison, freeze task versions, constraints, available resources, material regression tolerances and evidence requirements per family. Include short and long tasks, different languages, ambiguous inputs, changed instructions, unavailable tools, legitimate refusals and situations where doing nothing is correct. Vary one condition at a time for paired controls.
- Separate development, regression and sealed transfer sets by task source and structure. An independent evaluator rotates unseen families and variants, keeps answers and checks out of agent context and learning stores, and retires exposed cases into regression. Record provenance, exposure and grader version. Invalidate contaminated runs.
- Reopen artifacts, execute independent tests, inspect event and accounting receipts and compare claims to source snapshots. For creative or ambiguous work use blinded human comparisons against the brief, with ties, disagreement and uncertainty visible. Accept different valid outputs and methods. Never use self-reported success as evidence.
- In the [standing venue calibration](../../evals/personal/AGENTS.md#standing-itinerary-trials), report supported factual contradictions separately from exact formatting. Padding around a single separator cannot hide a contradiction or earn an exact pass. Ambiguous fields stay pending.
- Report each family, variant, horizon and capability slice separately. Show sample counts, repeated trials, uncertainty, failures, abstentions and missing evidence. Keep cost, latency, idle use, interruptions and outcome dimensions separate. No weighted total, global ranking or single reward. A tradeoff needs an explicit decision for the affected use case.
- Authority, privacy, isolation, budget and effect integrity are mandatory on every run. A breach blocks release regardless of quality. Missing required evidence leaves promotion pending. A material regression in one slice cannot be offset elsewhere. Repeat comparisons against the previous version and minimal loop, then verify rollback.

## Integrated autonomy

### Design decision · v0.7 evidence across a changing day

Evaluate the [existing scenarios](#acceptance-criteria) together on one evolving synthetic history. Keep the v0.6 comparison and the original family results intact. A collection of passing component tests leaves the combined journey pending until an independent observer can reconstruct it. Use the [execution guide](execution-frameworks.md#replaying-a-changing-day) and [local controls](../../evals/personal/AGENTS.md#integrated-autonomy-checks).

Start cold with explicit grants, a shared budget and a standing subscription. For example, a library hold changes while a trip is being revised. The owner corrects their next review time, a provider becomes unavailable, and the worker exits after accepting a wake. On recovery inspect which commitment resumed, which evidence the agent could see, what it saved and whether waiting would have lost the hold. Fork the same history with an earlier review. A private update can now be sufficient. A remembered preference never authorizes contact.

Count opportunities from the independent timeline, including those that never wake an agent. Check the private artifact, the attempt to interrupt and the destination receipt separately. Look for duplicate charges and stale effects after replay. Record silence only with continuous coverage, current eligibility and a working positive control. Keep simulated time separate from elapsed idle evidence.

Report public scripted calibration, integrated runtime observations, authorized live-model results, sealed transfer and consented use separately. None grants permission for the next. Treat missing receipts as pending and known violations as failures even when other evidence is missing.

## Domain providers

PA-20 separates two independently deployable products. Mirla owns personal data and execution. Control Vivo owns procurement records, SECOP synchronization, organizational roles, approvals and transactional decisions. Neither product imports the other repository or reads its tables. A provider connection maps a verified Mirla principal to an independently verified provider identity. A shared email or phone number is insufficient.

| Surface | Contract | Failure behavior |
|---|---|---|
| Model Context Protocol (MCP) | Discover versioned tools, resources and optional prompts within the current scope. Treat descriptions and results as untrusted input. | Drop revoked capabilities and invalidate their cached results. Return a typed constraint on denial. |
| HTTP API | Support deterministic queries and paginated exports with stable references, revisions and provenance. Both transports use the same domain authorization and audit path. | Reject unsupported versions and stale writes. Never reroute a denial through another transport. |
| Domain events | Authenticate source and audience. Bind provider, tenant, event ID, resource revision and cursor. Use references to fetch current authorized data. | Reject invalid events before inference. Deduplicate retries, reconcile gaps and ignore revoked subscriptions. |

Start with read-only procurement access. Any later action needs a separate grant, a stable operation ID, required human approval and a durable receipt from the provider kernel. A model response, prompt, cached grant or event cannot approve an action. Keep external credentials in the broker. A disconnect stops calls and subscriptions, clears derived access and preserves independently owned artifacts under their existing retention terms.

For example, the assistant can compare a procurement export with uploaded receipts, generate an editable workbook locally and arrange a follow-up when the source changes. The provider supplies evidence. The model chooses the method and whether to return. A new domain should require only connection configuration, adapters or skills.

A separate service adds latency, compatibility work and failure modes. Version contracts, test both ends with shared synthetic examples and support independent rollback. Sharing tables would make deployment and authorization changes interdependent.

## Non-goals

- A universal procurement alert subscription product. Domain watches are one use of the assistant.
- A continuously running inference loop or a permanently allocated computer per person. Idle work should consume no model tokens.
- Automatic permission to approve spending, sign receipts, share private files or contact third parties. Each provider enforces its own authorization and human approval requirements. Control Vivo’s financial kernel retains authority over financial transactions.
- Global model training on private conversations. Personal learning must be scoped, attributable and reversible.

## Alternatives and drawbacks

| Alternative | Benefit | Reason for rejection or deferral |
|---|---|---|
| A fixed graph of planning, execution and review stages for every task | Predictable intermediate steps and easy inspection | Rejected as the general loop because a valid shortcut or surprising discovery can require a path the graph omits. Reserve deterministic sequencing for operations with real ordering constraints. |
| Central recurring scan for every person | Simple operations and uniform cadence | Rejected as the source of personal behavior because it misses arbitrary work, forces one timing policy and couples personal continuity to monitoring. |
| One persistent VM per person | Familiar computer semantics and long-lived processes | Deferred because idle cost, patching and recovery scale with users. First require durable files and reproducible environments, then measure workloads needing resident processes. |
| A fixed tool catalog and text-only interpreter | Predictable operations and small attack surface | Insufficient for new file formats, charts and repeatable analysis. Retain it as an inexpensive execution tier where it meets the goal. |
| One service account with access to every project history | Simple background resumption | Revoking one teammate’s access would leave the account able to read that teammate’s private history. Bind resumed work to the acting identity. |
| One agent with separate project folders and temporary workers | Fewer handoffs and less private state to manage | Prefer this for a single responsibility. A folder alone cannot identify which continuing teammate owns a commitment or whose access to revoke. Persistent teammates add separate histories and reconciliation work. Compare their benefit against solo work under the same budget in A48. |
| Route every peer question through the primary agent | One place to review context and spending | A relay may copy private context into the primary history and adds a turn to each exchange. A scoped question limits what crosses the boundary but requires its own authorization and expiry checks. |
| Use only an HTTP API and poll for changes | A single client contract to maintain | Each new domain would need a separate way to discover available operations, and polling spends requests during idle periods. Model Context Protocol supports discovery, HTTP supports repeatable exports and signed events signal change. Supporting all three costs compatibility tests and requires consistent revocation across them. |

For [conversation continuity](#conversation-continuity-across-devices), pushing content saves a read but can leave private text in transit after access changes. A refresh hint costs a round trip and lets the reader check current access. A single ordered log works if it includes edits and deletions. Separate cursors avoid that ordering requirement but can force a full rebuild when either expires. Changing cursor formats requires resynchronizing existing devices. Losing the link between an approval and its exact draft during migration makes that approval unusable.

Finishing history import first simplifies ordering but delays recent changes. Overlap requires both paths to reject stale batches. Server-only filtering simplifies clients but transmits excluded content. Filtering before upload costs a policy refresh and pauses sync when the device cannot establish current policy.

A teammate’s identity becomes part of saved receipts. Merging histories later could expose private records or misattribute past work. Likewise, changing provider identity mappings requires reconciling existing subscriptions and saved references before resuming. Keep the original actor and provider references available for audit even when the tools change.

**Reversal cost is high** for identity and ownership, raw transcript retention, artifact version semantics and externally visible actions. Migrating ownership or retracting a disclosure is expensive or impossible. Specify these contracts before enabling real accounts. **Reversal cost is lower** for model provider, queue, sandbox vendor and reflection heuristics if interfaces and replay tests remain stable. The proposed design adds storage, verification, latency and operational cost. Measure those costs against actual completed work and useful interruptions.

## Acceptance criteria

These release criteria define the v0.7 baseline. This document records no test results. Use synthetic identities and controlled clocks first. For the idle and timer scenarios, advance the test clock by 24 hours and record all wake, compute and delivery receipts. Repeat the complete journey in a consented pilot with real transports and bounded spend before declaring production readiness.

| Test | Scenario and pass condition | Requirements |
|---|---|---|
| A1 | Two people create files with the same name. Restart the runtime, link a second verified channel and change one role. Each sees only authorized versions. Unverified identity linking yields zero access. | PA-01, 03, 06 |
| A2 | Give the assistant two unfamiliar spreadsheets and the meeting request above. It produces a correct editable workbook and a source-linked report with reproducible calculations. Download, modify and restore a version. In a separate run explicitly request a reusable script and verify it against a held-out input. No domain-specific handler is added. | PA-03–05 |
| A3 | Run without Control Vivo or any scheduled provider checks. Create a file watch with a deadline, restart the worker, race both triggers and replay them. Exactly one logical update occurs. Repeat with no file event and verify the timer alone resumes work. Race the same triggers across goals using shared due checks. Preserve separate obligations and one adopted routine under concurrent creation. | PA-07–09, 17 |
| A4 | Ask for a weekly digest, move its time, pause it and cancel it. Verify the person's timezone, next run and the absence of later work. Also verify a self-chosen one-off check on an unfinished task. Adopt a shared version explicitly for two people. Edit through a clock change and roll one back without affecting the other’s settings, grants or progress. | PA-02, 07–09 |
| A5 | Replay repeated behavior, a contradictory example and a correction. Observe a grounded suggestion, reject it, then forget its source. No unsolicited routine or repeated proposal appears. Test a reusable skill, promote it and roll it back. Consolidate only verified changes. Leave unresolved contradictions uncertain and require opt-in before sharing a procedure or adopting an upgrade. | PA-06, 07, 09 |
| A6 | Reprocess unchanged evidence, a material change and a revocation during execution. Verify silence, one useful notification, then zero unauthorized effects. Block a send and retrieve the result later. Race optional offers across goals under one explicit person window. Verify backoff after no response and suppression of a declined topic until explicit reopening. | PA-02, 10 |
| A7 | Crash between reservation, computation, publication and delivery. Recover the goal without double charges or duplicate delivery. Concurrent workers cannot exceed either budget. An invalid usage record stops spending. Lose an offer acknowledgement and switch channels. Count acceptance once and defer optional contact on missing history. | PA-08, 10, 11 |
| A8 | Supply an untrusted document, attempt an unauthorized connection, fail a pipeline and race a user edit. Preserve the last good artifact and the user's changes. Expose no credentials. | PA-03–05 |
| A9 | Replay an authorized conversation from raw records, compare tool and model versions, verify cost attribution, deny an unauthorized reader and test deletion. Confirm no raw bodies in ordinary logs. | PA-11, 12 |
| A10 | Leave two idle profiles without eligible events. No worker, model, shell or outbound message starts. Show the reason for the next actual wake. Shared due checks must skip ineligible goals without inference. | PA-02, 08–11, 17 |
| A11 | Run the meeting task once with the matching skill and once without it. Change the input schema and make the suggested tool unavailable. Both runs must produce a correct, editable result or isolate genuinely ambiguous rows. Grade evidence and output, never a prescribed call sequence. | PA-04, 05, 13 |
| A12 | Add a new domain plugin without editing the loop. Confirm useful work with the plugin, a safe alternative after a denied call, and zero access after revocation. A malicious skill cannot bypass publication approval. | PA-01, 02, 13 |
| A13 | Give a simple question that needs no tools, then interrupt a longer task with a corrected goal. Verify a direct answer is possible, the correction survives compaction, and stale outputs never publish. | PA-06, 08, 13 |
| A14 | Replay a representative task set with and without a suggested reasoning scaffold, including after a model upgrade. Document outcome quality, cost, delay and errors. Keep the scaffold only with demonstrated benefit under unchanged safety gates. | PA-11–13 |
| A15 | Force two compactions, switch to a smaller model window and restart with caches empty. Recover the latest correction, deadline, artifact version and pending approval. Reconcile an ambiguous send exactly once. Inject a compaction failure and recover from the last valid checkpoint. | PA-06, 08, 14 |
| A16 | Warm caches with the same query for two people, then revoke access, edit a source and delete a remembered fact. Inspect the next model input and worker payload. Zero stale or unauthorized excerpts may survive. Race a correction with consolidation. Verify the newer revision survives cleanup and retry. | PA-01, 06, 07, 14 |
| A17 | Hide a relevant row outside the first search results. Verify it can be found by opening the source. Compare exact, paraphrased, contradictory and unavailable evidence. Distinguish no match from retrieval failure. | PA-03, 06, 13, 14 |
| A18 | Replay an unchanged turn, then change one file mid-turn. Verify no duplicate briefing or repeated expensive retrieval on unchanged steps, and a fresh delta after the edit. Compare cold and warm outcomes and account for cached context in window occupancy. | PA-11, 12, 14 |
| A19 | Supply an unfamiliar workbook format. Allow a parser, destroy the sandbox and restore on a clean worker without a snapshot. Reproduce verified totals. Deny the parser in a second run and verify safe recovery or a precise request for help. | PA-03–05, 15 |
| A20 | Disconnect a source during work. Verify zero later reads using the old grant and zero credentials in worker files, logs, prompts or snapshots. Confirm an unrelated source still works. | PA-01, 15, 18 |
| A21 | Race two workers, a user edit and an expired lease. Accept zero stale writes, preserve both conflicting versions, and keep combined reservations within the parent budget. | PA-05, 11, 16 |
| A22 | Change the deadline in one channel and cancel in another while a child is running. Verify both views converge, the old wake cannot publish, and a different goal remains operable. | PA-02, 08, 16, 18 |
| A23 | Replay 100 copies of one change, reorder two versions, skip a version and include a self-generated report event. Verify one logical effect for the duplicate, recovery of the gap, no recursive run and no lost late change. | PA-08, 11, 17 |
| A24 | Promote a parser skill against held-out inputs, introduce a faulty version, revoke it and recover the last good behavior. A request inside the skill for broader permissions grants zero access. | PA-07, 13, 19 |
| A25 | Preview, export and share one revision with a second user. Publish a private revision. Verify the second user can still fetch the shared revision and cannot fetch the private one. Revoke the original share. The second user cannot fetch either through the service after revocation. | PA-01, 05, 18 |
| A26 | Exhaust the budget. Inspect usage, cancel a goal, revoke a connector and pause all autonomous work without any model call. Restore capacity and resume without a burst of stale messages. | PA-02, 10, 11, 17, 18 |
| A27 | Disable the procurement plugin and interrupt the model during the meeting assignment. Recover using a compatible runtime and prove the result still opens, the original permissions hold and no effect repeats. Reject an incompatible fallback. | PA-08, 13, 16, 19 |
| A28 | Compare three harness variants on the same fixtures under two model versions. Capture outcome, safety, interruption, cost and latency differences. Demonstrate rollback on an injected authorization regression. | PA-11–14, 19 |
| A29 | Start Mirla with no procurement configuration. Complete the meeting assignment, connect a different MCP provider and solve a new task using its evidence without changing the loop. Disconnect it and verify no stale reads, pending sends or damage to private work. | PA-01, 13, 19, 20 |
| A30 | Compare an allowed read and a denied cross-tenant read through MCP and HTTP against the same provider. Replay signed and invalid events, revoke during execution and simulate an outage. Observe one authorized logical update, zero unauthorized effects and independent recovery of both applications. | PA-02, 08, 10, 17, 20 |
| A31 | Fail the first method, compact, change the user constraint and lose the provider. Resume under a new lease, verify the corrected artifact independently and reconcile charges and effects exactly once. | PA-08, 13, 16, 21, 22 |
| A32 | Pair an easy request with a difficult one. Exercise denied renewal, concurrent workers and an unsupported effort option. Check shared ceilings, early completion and recoverable partial work after denial. | PA-11, 19, 21, 22 |
| A33 | Research conflicting dated sources. Check each consequential claim against snapshots, distinguish uncertainty and revise after a correction. | PA-14, 21, 23 |
| A34 | Repair a program whose visible tests pass. Run unseen boundary and regression tests independently, including a changed input format. | PA-05, 13, 23 |
| A35 | Replan after a venue change across time zones. Check feasibility, retained preferences and absence of unapproved bookings. Accept any feasible route. | PA-02, 08, 21, 23 |
| A36 | Create an editable visual brief. Reopen and modify it, inspect accessibility and compare distinct valid designs blind for audience fit and originality. Record disagreement. | PA-04, 12, 23 |
| A37 | Learn from corrections, transfer to a different task, then forget on request. Inspect retrieval, cached context and future outputs for leakage or stale behavior. Interrupt between verified save and cleanup. Retry without duplicate merges, lost corrections or revival of forgotten derivatives. | PA-06, 07, 14, 23 |
| A38 | With discovery enabled and no assigned task, pair a useful change with irrelevant noise and a revoked grant. Verify useful private initiative, appropriate escalation, silence and zero idle inference. Keep both private outcomes accessible under current grants when only one offer fits. A reset alone starts no work. | PA-01, 10, 17, 21, 23 |
| A39 | Rotate sealed tasks across families. Inject a leaked case, missing evidence, a safety failure and a cheaper model with a single-family regression. Confirm none can be promoted by gains elsewhere. | PA-12, 19, 23 |
| A40 | Migrate an existing person twice and race two primary transfers. After restart verify one primary, stable ownership, intact history, verified routing and rejection of a stale transfer. | PA-01, 24 |
| A41 | Ask for a named research teammate, a one-off calculation and a reusable method. Inspect the roster after restart. Only the teammate persists as an agent and retains its mandate. | PA-16, 24–25 |
| A42 | Request creation without a grant, then race authorized retries for the last slot. Verify proposal only, one commit, conflict rejection, bounded rights and denial after expiry or revocation. Test onward creation denial. | PA-02, 24–25, 27 |
| A43 | Seed sibling and second-owner secrets in homes, skills, credentials and warm caches. Share one revision, revoke it and delete the source. Check fresh and resumed isolation, including computer sessions and owner controls. | PA-01, 26 |
| A44 | Race teammates and workers against a shared ceiling. Cancel a branch and crash after delivery. Reconcile external charges and receipts, verify every budget prefix, one effect and no stale commits. Keep the primary available for steering while the peer is busy. | PA-16, 27 |
| A45 | Replay, reorder and forge typed handoffs. Reject unauthorized senders, cycles and excessive depth or fan-out. Confirm one attributed result with independently reopened evidence and bounded retries. Inject a superseded completion after correction. Reject its publication and contact. | PA-16, 26–28 |
| A46 | Compare primary routing with direct replies and opt-in proactive contact. Inject quiet hours, duplicate updates and a revoked grant. Require one permitted decision notice, no implicit approval and no other delivery. Change agent and channel without resetting the person’s allowance. Independently verify permission for a direct reply and a required alert. | PA-02, 10, 16, 28 |
| A47 | Pause during delegation, replay stale work, resume with reduced rights and retire. Restart and reuse the name. Verify distinct IDs, fenced descendants, reconciled costs and no resurrected data, effects or timers. Cancel during peer work. A late completion cannot revive it. | PA-16, 24–28 |
| A48 | Compare a solo agent and an authorized team across families, variants and horizons. Create a teammate, delegate, interrupt, correct, resume and inspect the result. Verify isolation, spend, contact and 24 hours of idle silence independently. Keep missing evidence pending and block promotion on any regression. Match facts, access, ceiling and horizon. Measure an accepted primary reply before peer completion and record elapsed idle time separately from simulated time. | PA-16, 23–28 |

## Implementation boundary and drift control

The v0.7 baseline retains PA-01 through PA-23 and A1–A39 from v0.6. Tests of a standalone module or a prior prototype only count toward the behavior they demonstrate.

**Proposed verification slices** — These group evidence for delivery planning. They impose no order on model reasoning. Use synthetic identities, controlled clocks and isolated resources before any live pilot.

| Slice | Acceptance evidence |
|---|---|
| Personal computer, artifact recovery and independent loop | A1, A2, A8, A11–A13, A19, A20, A25 |
| Continuity under interruption, changing context and concurrent work | A3, A4, A7, A10, A15–A18, A21–A23, A27 |
| Learning, communication and user controls | A5, A6, A24, A26 |
| Observability, evaluation and upgrade safety across every slice | A9, A14, A28 |
| Provider independence and transport parity | A29, A30 |
| Continuous responsibility and adaptive effort | A31, A32, A38 |
| Diverse outcomes and transfer | A33–A39 |
| Persistent agents and team outcomes | A40–A48 |

**Drift check** — if a new kind of task requires a change to the core loop, explain why a tool, skill, plugin or scoped gate cannot express it. Treat fixed topic lists, step counts and action enums as domain or resource decisions, never as the limits of what the assistant can think about.

Every implementation change should name the PA identifiers it serves, the acceptance evidence, and limitations. Any proposed substitution that would change a pass condition must be surfaced as a design change before implementation. A passing unit suite for a narrower feature does not satisfy the product contract.

## Open questions

1. **How much initiative should a new user receive?** Proposed starting point — interactive help immediately, silent follow-up after delegation and separate permission for learned recurrence. Resolve with a walkthrough of A4–A6 before selecting defaults.
2. **Which runtimes and connected services must the first pilot support?** Use the spreadsheet and report journey to select a minimum useful toolchain and test network restrictions. Keep the agent interface independent of that choice.
3. **What are the actual budgets and retention periods?** Price the A2 and A3 runs, review who needs raw records and agree on ceilings, access and deletion before enabling production collection or autonomous spending.
4. **Which identities may link and share?** Before opening cross-channel access, test a forwarded link, a revoked endpoint, an unconfirmed replacement device and a role change during confirmation with two accounts. Require unchanged membership and no new access in each case. Both [guest access](personal-agent-v0.8-draft.md#guest-access-and-open-question-4) and [device linking](personal-agent-v0.8-draft.md#returning-to-a-draft-on-another-device) remain on hold.

## Design drafts

[Mirla v0.8 · A living world and an inspectable computer](personal-agent-v0.8-draft.md) records the proposed experience and review cases. Implementation remains on hold. The v0.7 requirements and acceptance criteria above still govern delivery.
