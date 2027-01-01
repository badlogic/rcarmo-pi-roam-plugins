---
title: Pi Roam architecture
brand: Pi Roam
subtitle: Core abstractions, runtime components and plugin extension patterns
kind: Architecture reference
edition: Version 1.12.0
audience: System architects and plugin authors
scope: "@earendil-works/pi-roam 1.12.0, Chord 1.12.0, Durable 1.12.0 and rcarmo/pi-roam-plugins"
description: Workspace hierarchy, capability-admitted references, multi-host plugin facets, atomic commit pipelines, session harnesses and collaborative UI extensions across `@earendil-works/pi-roam` 1.12.0 and `rcarmo/pi-roam-plugins`.
---

<!--
Canonical source for the reference manual. Everything in the book comes from this file, claims.json,
sources.json and figures/; adding content needs no code changes. Run `make` after editing.
Directives are HTML comments, written here without their comment markers ([...] = optional):
  summary ... /summary        the one-page summary
  front ... /front            scope and reading order
  part deck="..." [tier="..."] [art=containment|commit|host|catalogue|plain] [id=...]
                              after each "# Part" heading; up to nine Parts, numbered and coloured in order
  sec deck="..." claims="C1 C2" [id=...]
                              after each "## Section" heading; ids default to the heading text
  claims: C1 C2               at the end of a summary paragraph or list item
Figures: an image alone on its line, then a caption paragraph that opens with a **bold finding**.
  ![Title](figures/name.json "kind · provenance")   a diagram scene, rendered to diagrams/name.svg
  ![Title](images/name.png "kind · provenance")     any local SVG, PNG, JPEG, WebP or GIF
  An optional "fig [id=...] [title=...] [tag=...] [claims=...] [source=...]" directive line before the image
  overrides the defaults (title = alt text, tag = image title, claims = the section's, sources = those claims cite).
Inline: [[source:lines]] cites the frozen sources (sources.json); [text](#id) is a cross-reference;
"--" outside code and tables becomes an em dash in the book.
Front matter: title, brand, subtitle, kind, edition, description (cover text) and optional short/author.
-->

<!-- summary -->

Pi Roam organises collaborative human and agent work around a small server base, a single rooted tree of workspaces, and capability-filtered object references. Documents, execution machines, model providers and tool switches are all typed records ("things") stored inside workspaces ("places"), while a unified role calculation governs every operation across browser tabs, the central server and per-session worker processes. <!-- claims: C1 C2 C6 C8 C10 -->

<h3>Architectural invariants</h3>

1. **Workspaces and capability references replace per-handler ACLs.** Places nest from Global down to leaf sessions, content stays in its home workspace while configuration cascades downward, and Chord omits ungranted methods from every object reference before plugin code executes. [Workspaces, things and interfaces](#ia-places) <!-- claims: C6 C7 C8 C9 -->
2. **Host features and external extensions share one facet contract.** Sessions, the Coding interface, the agent harness, machines, providers and vault storage ship among 44 built-in plugins compiled into isolated server, web and worker bundles that reload live without stopping the daemon. [Base daemon, facets and live reload](#mx-kernel) <!-- claims: C2 C3 C4 C16 C29 -->
3. **Single-line commits couple admission, storage and live frames.** `ThingsStore` checks permissions and tree invariants inside one SQLite write transaction and flushes `World` updates before returning, paired on each session worker with Durable's checkpointed transcript log and deterministic QuickJS replay. [Chord, the World and commits](#mx-commit) <!-- claims: C19 C21 C22 C24 -->
4. **Session workers isolate agent authority, secrets and context budgets.** Each session's agents act as a scoped party (`Editor` locally, capped at `Participant` on ancestors), never receive stored vault keys, and discover plugin and MCP tools on demand through one-line Code Mode namespaces. [Session capabilities and Code Mode](#ag-session) <!-- claims: C11 C13 C28 C37 -->
5. **External catalogues compose backends and collaborative UI without base patches.** The 34 opt-in plugins in `rcarmo/pi-roam-plugins` implement polymorphic `Machine` and `ModelProvider` backends, partition high-rate SQLite and file state outside `ThingsStore`, and enforce human-reviewed snapshots and advisory pane closes across Elanor views. [Extending internals in rcarmo/pi-roam-plugins](#as-internals) <!-- claims: C45 C46 C48 C49 I1 -->

<h3>Scope and evidence</h3>

All mechanisms, contracts and state transitions are derived from the documentation and manifests in `@earendil-works/pi-roam` 1.12.0, `@earendil-works/chord` 1.12.0, `@earendil-works/pi-durable` 1.12.0, `@earendil-works/pi-codemode` 1.12.0, and the public plugin specifications in `rcarmo/pi-roam-plugins`. Planned markers in upstream design notes are excluded; every cited behaviour corresponds to a shipped contract or verified extension pattern.

<!-- /summary -->

<!-- front -->

## Scope and reading order

Designing a multi-user agentic platform requires settling how state, authority, credentials, long-running shells and user interfaces compose across process crashes and live code updates. Pi Roam addresses those requirements with a compact set of orthogonal primitives: a tree of places, typed things behind polymorphic interfaces, capability-admitted Chord references, checkpointed Durable worker logs, and stateless React projection surfaces.

This manual documents Pi Roam 1.12.0 (`@earendil-works/pi-roam`, `@earendil-works/chord`, `@earendil-works/pi-durable`, `@earendil-works/pi-codemode` and `@earendil-works/pi-env`, all at 1.12.0 with `@earendil-works/elanor-react` 0.3.3) alongside the 34 opt-in plugins in `rcarmo/pi-roam-plugins`. It treats Pi Roam both as an operational platform and as a concrete reference architecture whose internal boundaries and design trade-offs inform new systems.

Part 1 defines the data and capability model: [workspaces, things and interfaces](#ia-places), [configuration cascade and policy locks](#ia-effect), and [roles, ticks, reference holds and sessions](#ia-roles). Part 2 maps those abstractions onto runtime processes and state machines: [the base daemon and three-facet bundles](#mx-kernel), [atomic commit pipelines in Chord and Durable](#mx-commit), and [session workers, `pi-env` terminals and vault isolation](#mx-boundaries). Part 3 examines execution inside a session and in the browser: [harness assembly and Code Mode](#ag-session), [subagents, peer messaging and transcript continuity](#ag-hands), and [the page host and UI extension points](#ag-ui). Part 4 shows how `rcarmo/pi-roam-plugins` builds on those contracts across [server and worker internals](#as-internals) and [collaborative UX](#as-ux), closing with [architectural trade-offs](#as-strain).

Diagrams assign consistent semantic roles: blue denotes code, facets and active processes; teal denotes workspaces and persisted stores; violet denotes workspace things and schemas; amber denotes role, tick and admission control; green denotes execution machines, background jobs and held PTYs; and coral marks refusals, revocations or unreachable boundaries. Solid arrows trace containment, synchronous calls or state transitions; dotted lines denote declared contracts; dashed lines mark inheritance, asynchronous wakeups or reconnect paths.


<!-- /front -->

# Core abstractions and object model

<!-- part id=part-model tier="CORE" art=containment deck="Workspaces, typed things, polymorphic interfaces and capability-filtered object references." -->

## Workspaces, things and interfaces

<!-- sec id=ia-places deck="A single rooted workspace tree separates container hierarchy from typed records and polymorphic service contracts." claims="C6 C14 C34 C42" -->

An installation of Pi Roam is a single-owner server called a Pi, running on a host environment named `This device`. Its structural backbone is one rooted tree of workspaces ("places") stored in its own `Workspaces` table apart from domain records: Global sits at the root (exposed to agent tools as `Root`), plugin-defined intermediate workspace kinds such as Coding projects branch beneath it, and sessions sit strictly at the leaves. [[overview:14-18]] [[target:64-73]] [[names:17-20]]

Domain objects live inside those places as things: individual UUIDv7-identified records of a plugin-declared `Kind`, such as a collaborative Markdown document, a Canvas board, an `AGENTS.md` instruction rule, an MCP server, an SSH machine or a model provider account. Every thing belongs to a single home workspace -- the data model permits no multi-parent links -- and is visible in every descendant workspace unless explicitly hidden along the path. [[target:68-73]] [[names:20-21]]

When multiple plugins provide interchangeable implementations of the same capability, they implement a shared `thingInterface` owned by one contract plugin. Built-in `This device`, SSH hosts and Radius environments (alongside external backends such as `rcarmo.hydra`) all implement the `Machine` interface; the file vault and macOS Keychain implement `pi.secrets.vault`; provider plugins and policy wrappers implement `ModelProvider`; and switchable tool groups implement `AgentTools`. Consumer code holds the interface polymorphically without importing concrete kind definitions. [[machines:10-32]] [[secrets:10-16]] [[harness:448-456]]

| Abstraction | Role in the object model | Runtime owner |
|---|---|---|
| Workspace (place) | Node in the single hierarchy: Global, intermediate project, or leaf session | `ThingsStore` workspaces table |
| Workspace kind | Template defining child rules, default app (`opensWith`) and fixed starter things | Plugin contract + `workspaceServer` |
| Thing | Single-home instance of a kind, visible downward unless suppressed | `ThingsStore` things table + kind store |
| Kind | Versioned schema, narrow mutation methods, tick table and creation rules | Plugin `contract.ts` + `server.ts` |
| Interface | Polymorphic contract shared across concrete kinds (`Machine`, `ModelProvider`) | Owning plugin's `contract.ts` |
| Party | Principal capable of holding a role: person, group, or session agents (`agent:S`) | `ThingsStore` role rows |
| Role rung | `Viewer`, `Participant`, `Editor`, `Admin`, or `None` to sever inheritance | Set on a place or individual thing |
| Tick | Named capability verb (`read`, `write`, `use`, `work`, `configure`, `send`) | Computed into an `Answer` by `World` |
| Admitted reference | Live handle exposing only the methods and data granted by the caller's ticks | Chord runtime on server, tab or worker |
| App and view | Full-page frame (`CodingApp`) or target view and session `sidePart` | Stateless `web.tsx` facet projection |

Pi Roam enforces exact naming across server contracts, UI labels and tool descriptions in `docs/names.md`: workspaces for containers, parties for principals, ticks for permissions, locations for `(machine, folder)` pairs, and conversations for individual transcript threads within a session. Presentation surfaces (`appView`, `thingPage`, `sidePart`) hold references and render snapshots, owning no authoritative persistence of their own. [[names:17-20]] [[names:51-90]] [[apps:5-18]]

<!-- fig id=fig-ia title="Data model and object architecture" tag="source-derived · object model" source="target names machines apps" claims="C6 C14 C34 C42" -->
![Data model and object architecture](figures/ia.json)

**Containment, polymorphic typing and capability admission form orthogonal axes.** Workspaces nest in the left column, interfaces and kinds type single-home things in the centre, and parties resolve through role rungs into method-filtered Chord references on the right.

## Configuration cascade and policy locks

<!-- sec id=ia-effect deck="Content stays in its owning workspace while configuration propagates downward under file-level policy locks." claims="C7 C31 C33" -->

Every kind declares whether its instances represent content or configuration. Content things -- Markdown documents, Canvas boards, HTML widgets, System Maps -- are worked on in their home workspace and listed in the Coding sidebar. Configuration things -- prompt instructions, coding-tool switches, skills, session defaults, model providers, machines and MCP servers -- shape their workspace and every descendant beneath it, surface under Settings, and inherit sharing directly from their containing place. [[overview:20-28]] [[plugins:279-290]]

Configuration kinds propagate down the workspace path through additive accumulation or nearest-visible override:

- Additive kinds (the default) accumulate every active instance from Global down to the leaf session in ancestor-to-child order. A session receives Global `AGENTS.md` and instruction things followed by project-level instructions, while any child place can silence a specific inherited item with `Disable here`. [[plugins:279-283]]
- Override kinds permit at most one instance per workspace (`AgentTools` switches, `pi.mcp.files`, session defaults, folder themes). The nearest unhidden instance along the path wins; `Override here` clones the active ancestor values into a local copy for editing, whereas `Disable here` suppresses the entire kind for that subtree without falling back to higher ancestors. Kinds that only seed child places, such as session defaults, reject creation inside leaf sessions. [[plugins:279-285]] [[harness:448-456]] [[mcp:108-109]]

Above interactive workspace settings sits file-backed administrative policy. Seeded global kinds accept values and field locks from JSON configuration, where `/etc/pi/pi.json` (device policy) outranks `<data>/pi.json` (instance configuration), which in turn outranks browser or RPC writes. `ThingsStore` validates locked fields inside every write commit and withholds `World` answers altogether for policy-denied kinds or disallowed `pi.mcp.server` addresses, preventing even server-side plugin code from activating blocked endpoints. Turning off an `mcp.json` switch or locking it by policy withdraws that place's file-defined MCP servers immediately before any asynchronous step settles. [[things:249-261]] [[mcp:126-140]]

<!-- fig id=fig-effect title="Configuration cascade and policy precedence" tag="source-derived · cascade rules" source="overview plugins things mcp" claims="C7 C31 C33" -->
![Configuration cascade and policy precedence](figures/effect.json)

**Effective session configuration is computed by walking from Global to the leaf under commit-time file locks.** Additive rules concatenate in path order, override switches take the nearest visible instance, subtree suppression cuts ancestor fallbacks, and `/etc/pi/pi.json` locks outrank both instance files and UI mutations.

## Parties, roles, ticks and sessions

<!-- sec id=ia-roles deck="Role rungs map to per-kind ticks, Chord strips ungranted object members at admission, and server-hosted agent records decouple session metadata from worker processes." claims="C8 C9 C10 C11 C12 C26 C35 C36" -->

Access control avoids per-resource permission matrices. People assign `Viewer`, `Participant`, `Editor` or `Admin` (or `None` to cut inheritance) to a person, a group or an agent party at a workspace or on an individual thing. Role grants flow downward to child places until they encounter a `Private` workspace, where non-Admin roles from above stop. Each kind's contract maps its own capability verbs ("ticks" such as `read`, `write`, `use`, `work` or `configure`) to the minimum rung required for people, for agents, or for both. [[overview:30-35]] [[target:70-72]]

When a caller in a child workspace reaches up to an inherited thing owned by an ancestor workspace, `World` caps the effective rung on that ancestor thing at `Participant`. A tick can opt into child-workspace evaluation (`here`), as Machine's interactive `Use` tick does at `Editor`: a project Editor can therefore open shells on a Global SSH host inside that project without holding Global Editor, while still lacking `Configure` on the host record itself. [[target:86-90]] [[machines:15-21]]

Chord enforces ticks at object admission. Opening a reference from a browser tab, a session worker or a caller-scoped server handler constructs an object whose ungranted methods and data slices are omitted. Kind handlers on the server contain no permission conditionals because ungranted members cannot be invoked, and UI views, apps and Code Mode tools all traverse the same reference boundary. If a held reference loses access or its target is deleted mid-operation, synchronous reads retain the last received snapshot, subsequent method calls reject for that target, and event streams terminate cleanly; during transient WebSocket or IPC drops, Chord re-holds references automatically on reconnect. [[target:75-92]] [[plugins:482-485]] [[plugins:733-745]] [[chord:20-42]]

Sessions bind workspace hierarchy to agent identity. Creating a session commits the leaf workspace, its `agent:S` party granted `Editor` locally, and one fixed `pi.sessions.agent` thing in a single transaction, resolving omitted defaults from the nearest visible ancestor (allocating `<scratch>/<session-id>` on `This device` when location is null). Agents receive no automatic owner role on new things they create; when a tool call lacks a required rung, `pi.harness` returns a structured refusal naming `pi__things__workspace__ask_elevation` for time-bounded `Admin` elevation. [[plugins:536-539]] [[harness:148-152]] [[sessions:29-48]]

Serving `pi.sessions.agent` from the server's SQLite store keeps sidebar navigation decoupled from worker processes: listing hundreds of sessions, model badges and working indicators never spawns an idle worker. Desired state written by people or agents (model, `(machine, folder)` location, compaction) lives in separate columns from worker-reported telemetry (active status fenced by incarnation and sequence), preventing late worker packets from overwriting newer configuration edits. Its tick table separates human authority (`send` and `stop` admit people at `Participant`) from agent self-management (`spawn` admits agents at `Editor`). [[sessions:54-90]]

<!-- fig id=fig-authority title="Reference admission and hold state machine" tag="source-derived · admission & state machine" source="target plugins machines sessions chord" claims="C8 C9 C10 C11 C21 C26 C36" -->
![Reference admission and hold state machine](figures/authority.json)

**Object admission strips ungranted methods up front while held references track disconnects and revocations.** Upper lanes contrast a project Editor with a child session's `agent:S` party capped at `Participant`; the lower state machine traces admission, transport re-holding and revocation.

# Runtime components and state machines

<!-- part id=part-machinery tier="INFRA" art=commit deck="Process boundaries, three-facet plugin compilation, atomic commit lines, persistent shells and server-only secrets." -->

## Base daemon, facets and live reload

<!-- sec id=mx-kernel deck="A minimal base daemon hosts 44 built-in plugins and external repositories compiled into isolated server, browser and worker bundles." claims="C1 C2 C3 C4 C5 C16 C29 C30" -->

Pi Roam restricts its non-plugin base to HTTP and WebSocket transport, `ThingsStore` and the in-memory `World` engine, `WorkerRunners`, browser bootstrap (`src/web/page.tsx`), and the versioned `@earendil-works/pi-roam/v1*` entry points. Every user-facing subsystem -- `pi.coding`, `pi.sessions`, `pi.harness`, `pi.transcript`, `pi.canvas`, `pi.markdown-documents`, `pi.html-widgets`, `pi.vcs`, `pi.environments`, `pi.ssh`, `pi.radius`, `pi.terminals`, `pi.providers`, `pi.mcp` and `pi.secrets` -- ships among 44 built-in plugins importing the same public `/v1*` surface available to third-party plugins. [[readme:3-11]] [[overview:14-18]] [[pkg:14-40]] [[install:1-7]]

Each plugin directory pairs a declarative `plugin.json` manifest (read without executing plugin code) with up to three TypeScript entry facets compiled on demand by Chord and `esbuild`:

- `server.ts` executes once per Pi inside the central Node daemon with trusted server authority, registering kind stores, background schedulers and server-only services. [[plugins:5-28]]
- `web.tsx` executes inside each connected browser tab as the signed-in person on React 19 and Elanor (`@earendil-works/elanor-react`), contributing apps, target views, session panes and chrome tokens. [[plugins:18-28]] [[pkg:145-163]]
- `worker.ts` executes inside each active session's `worker.js` OS process under that session's `agent:S` party, contributing harness extensions, prompt sections and Code Mode tools. [[plugins:18-28]]

Plugin bundles share no live JavaScript module instances outside host-provided packages (`react`, `react-dom`, `@base-ui/react`, `@earendil-works/elanor-*`, `@earendil-works/chord`, `@earendil-works/pi-durable`, `@earendil-works/pi-ai` and `/v1*`). Importing another plugin's `contract.ts` or a repository-local `shared/` helper compiles a private copy into the consumer bundle. Cross-plugin coupling occurs strictly through versioned Chord contracts, replaceable UI component tokens, place registries and `namedContext(name, fallback)` instances whose default values must be plain JSON so old plugin closures are never retained across reloads. [[plugins:169-175]] [[plugins:210-212]] [[page:20-26]]

Startup fails open for optional plugins: a compile or activation error disables and reports the offending plugin while the server continues booting, halting only when one of Pi Roam's six required built-in plugins fails. Disabled plugins are neither built nor loaded. Toggling optional plugins or triggering `Apply` recompiles changed facets live while `store.sqlite`, active session workers and open browser tabs stay up -- remounting affected React subtrees and requiring superseded server and worker closures to become unreachable within one code generation. Stored schemas never mutate in place: altering any SQLite table, Durable document or kind state contract requires incrementing its version, supplying a migration and testing against prior store snapshots. [[plugins:28-38]] [[plugins:206-208]] [[plugins:617-621]] [[plugins:698-716]] [[data:3-8]]

<!-- fig id=fig-components title="Runtime process topology and credential boundaries" tag="source-derived · runtime topology" source="readme plugins runner secrets machines terminals" claims="C1 C13 C14 C16 C17 C18" -->
![Runtime process topology and credential boundaries](figures/components.json)

**Persistent state and vault keys stay in the server daemon while clients and workers talk over scoped links.** Each session runs an isolated worker process for Durable and QuickJS, whereas `pi-env` daemons own filesystem operations and long-lived PTYs.

## Chord, the World and commits

<!-- sec id=mx-commit deck="Single-line SQLite transactions on the server and checkpointed task commits on the worker enforce identical atomicity guarantees." claims="C19 C20 C21 C22 C25 C27" -->

Chord (`@earendil-works/chord`) supplies the object activation, RPC and reactive storage layer across server, browser and worker hosts. Object factories declare synchronous structure while Chord manages principal-keyed instance lifetimes, watched SQLite queries, `kind`-discriminated tagged unions and transparent reference re-holding across transport drops. Chord and Durable share aligned commit-line, watch and storage-error semantics so server stores and worker transcripts obey identical invariants. [[chord:20-42]]

On the server, `ThingsStore` is the sole writer of workspace, thing, role, person and read-mark tables, while `World` maintains live rows in memory and memoises `(caller, thing, workspace) -> Answer` lookups. Every guarded write executes along one serialised SQLite commit line:

1. Inside the commit step, `ThingsStore` validates caller permissions and workspace-tree invariants against the current `World` caches; any failure aborts with a uniform `denied` error that leaks nothing about whether the target exists or is hidden. [[things:20-25]] [[things:232-240]]
2. Admitted mutations write row changes and enqueue durable post-commit jobs (`made`, `deleted`, `workspaceGone`) in the same SQLite transaction so external cleanup retries with backoff after a crash. [[things:235-246]]
3. Before the write RPC resolves to its caller, `World.apply` pushes updated snapshots to every affected reference hold and watched list, guaranteeing read-your-writes consistency across projections. [[things:20-35]] [[things:232-246]]

Durable (`@earendil-works/pi-durable`) applies the same single-line commit discipline inside each session worker's SQLite database. `conversation.commit((tx) => ...)` atomically appends immutable transcript entries (`pi.user`, `pi.assistant`, `pi.tool-result`, `pi.system`, `pi.reset`), updates typed JSON documents (`pi.agent`, `pi.provider`, `pi.live`, `pi.inbox`, `pi.usage`) and checkpoints durable tasks (`pi.generation` and child `pi.tool` tasks), exposing nothing to readers until committed. [[durable:94-114]]

These storage rules constrain plugin state design. Each datum has a single owner, and mutation methods must modify only the fields they name inside the store's transaction; whole-record setters overwrite concurrent edits from a second browser tab or parallel `Promise.all` tool calls. Watched SQLite lists run queries only while at least one client follows them and require explicit index pagination without hidden row limits. High-frequency counters or telemetry streams belong outside `ThingsStore` because subtree operations such as archiving thousands of sessions hold the single `ThingsStore` write line for their entire commit. [[things:303-305]] [[plugins:306-312]] [[plugins:626-628]] [[plugins:669-673]]

<!-- fig id=fig-commit title="Atomic commit pipelines on server and worker" tag="source-derived · commit pipelines" source="things chord durable harness" claims="C19 C21 C22 C24" -->
![Atomic commit pipelines on server and worker](figures/commit.json)

**Server and worker stores both funnel state changes through a single atomic commit step before exposing updates.** Left: `ThingsStore` couples admission checks, row writes, durable jobs and `World` frame publication. Right: `pi-durable` commits transcript entries, `pi.live` task state and QuickJS call journals together.

## Workers, Durable tasks, machines and the vault

<!-- sec id=mx-boundaries deck="State machines govern session worker lifetimes, replayable or parked tool calls, detached pi-env shells and server-bound secrets." claims="C13 C14 C15 C17 C18 C23 C24 C32" -->

`pi.runner` manages per-session worker processes on demand. Opening or messaging a session forks `worker.js`; once all runs, timed scripts and active holds finish, the worker exits after five idle minutes. Runner transitions are strictly serialised so two workers for one session never run concurrently. Unexpected worker exits back off exponentially from one second to ten minutes, whereas a lost IPC heartbeat grants the worker five seconds to exit before killing its process group -- marking the session faulted if the link drops a second time within 60 seconds. [[runner:9-30]]

Inside `worker.js`, Durable governs tool execution and crash recovery through explicit task states:

- Durable commits tool-call intent before invoking `execute()`. If the worker crashes before a result is committed, reopening the session reruns `execute()` only when the tool declares `replay: "safe"` (reattaching completed nested calls by positional or explicit `key`); replay-unsafe tools settle immediately as `interrupted` with any partial output already stored. Any task cut off by five consecutive crashes (`settings.restartLimit`, default 5) terminates with `restart_limit` so deterministic OOM or native crashes cannot loop indefinitely. [[durable:265]] [[durable:341]] [[durable:392]]
- Tools awaiting human approval (`beforeTool` hooks) or external webhooks return `{ kind: "sleep", signals, until, checkpoint }` or `{ kind: "wait", on, policy, checkpoint }`. Once committed, a parked call holds no OS process; if every pending nested call inside a Code Mode script is parked, QuickJS stops its VM and thread so an idle worker can exit, replaying journaled results and passing `api.wake` plus `api.checkpoint` when the signal arrives. [[target:10581-10582]] [[durable:400-436]] [[durable:479]] [[harness:567-570]]

Filesystem access, fuzzy path search, port forwarding and interactive shells execute outside `worker.js` inside `pi-env` daemons on whichever `Machine` (`This device`, SSH host, Radius environment or `rcarmo.hydra` node) backs the conversation's location. Every operation checks the shared machine rule (`See` for read-only terminal viewing, child-evaluated `Use` for human typing and resizing, and `Work` for agent execution, capped at eight concurrent agent terminals per session). `pi-env` holds open PTYs across tab closes, plugin hot-applies and `pi-roam` server restarts. Live access revocation acts immediately: demoting `Use` to `See` closes the writable stream, discards in-flight keystrokes and reattaches read-only, whereas revoking `See` ends the view; closing a terminal or archiving its session kills the shell programs. [[machines:10-32]] [[terminals:3-6]] [[terminals:76-91]]

Credentials stay sealed inside the central server. `pi.secrets` maintains one active vault per Pi -- `pi.secrets.file` with an external key file outside backups, or `pi.secrets.macos-keychain` -- while each plugin stores per-thing AES-256-GCM ciphertexts in `store.sqlite` bound to the owning thing and vault. Neither browser tabs nor workers can open the server-only `Secrets` contract; `pi.providers` binds model definitions to short-lived request authorisation in memory at dispatch (`authorize({ model, revision })`). Backups hold ciphertexts and key fingerprints without keys, requiring original keys (or both keys across an interrupted migration) on restore. [[secrets:10-27]] [[secrets:48-55]] [[harness:625-639]]

<!-- fig id=fig-lifecycle title="Worker, Durable call and terminal state machines" tag="source-derived · state machines" source="runner durable terminals machines" claims="C14 C17 C18 C23" -->
![Worker, Durable call and terminal state machines](figures/lifecycle.json)

**Independent state machines decouple worker restarts, parked tool calls and persistent shell processes.** A worker can exit while parked on human approval or crash and replay safe calls without disturbing detached `pi-env` PTYs, whose browser streams downgrade or close live as machine access changes.

# Agent harness, Code Mode and UI host

<!-- part id=part-inside tier="STUDIO" art=host deck="How a session worker builds prompts and sandboxes from held things, coordinates subagents, and mirrors state in the browser." -->

## Session capabilities and Code Mode

<!-- sec id=ag-session deck="Held workspace things assemble prompt sections and switchable tool namespaces while QuickJS bounds script memory and replays nested calls." claims="C11 C13 C24 C28 C37 C38" -->

Inside `worker.js`, an agent has no global view of the server. The sessions worker opens its leaf workspace and `pi.sessions.agent` under the `agent:S` party, lists ancestor places as `inert: true` path breadcrumbs so unrelated sibling projects and sessions stay invisible, and watches every visible thing along the path whose kind contributes to `pi.harness`. [[overview:39-41]] [[sessions:29-32]] [[harness:45-59]]

Harness contributions separate per-call target tools from reactive runtime parts:

- Acting kinds (`pi.markdown-documents`, `pi.canvas`, `pi.html-widgets`, `pi.sessions`, `rcarmo.systemmap`) register `thingTools` that open the target thing inside each call's `agent:S` Chord context, inheriting live admission checks automatically. [[harness:45-59]] [[harness:135-152]]
- Shaping kinds (`AgentTools` switches, `ModelProvider`, `Machine`, `AGENTS.md` rules, skills, `pi.mcp.server` and `pi.mcp.files`) register reactive `thingHarness` parts that rebuild the active extension set whenever held things or granted ticks change. Every built-in tool family (`coding`, `codemode`, `subagents`, `terminals`, `docs`, `context`, `vcs`) implements the override `AgentTools` interface seeded on at Global, so switching `bash` or `subagents` off at a project removes those tools from child sessions on the next request. [[harness:448-456]] [[harness:551-556]]

Before each model turn, Durable renders installed keyed prompt sections and writes a `pi.system` transcript entry only when a section's text differs from the prior request. Standard sections cover `<codemode>` namespace summaries, `<senders>` and `<a2a>` attribution rules, `<identity>` (appending local Pi Roam, Chord and Durable source paths only while `agent:S` holds `Work` on `This device`), `<where>`, `<mentions>`, `<history>`, `<machine>` (`Tools run on <machine>, in <cwd>`), path-ordered `AGENTS.md` instructions, and `<available_skills>` listing skill names and `SKILL.md` paths whose bodies stay on disk until read. User turns arrive prefixed with a `<sender>` block, an optional multi-user `<chat>` digest, and numbered `<mention>` snapshots. [[harness:381-414]]

<!-- fig id=fig-agent title="Session harness pipeline and Code Mode execution" tag="source-derived · harness pipeline" source="harness durable catrules" claims="C24 C28 C37 C38 C47" -->
![Session harness pipeline and Code Mode execution](figures/agent.json)

**Deferring plugin and MCP schemas behind Code Mode keeps steady-state prompt prefixes compact and cacheable.** Shaping things assemble differential prompt sections and a one-line-per-namespace directory; scripts inspect TypeScript signatures via `api()` and chain admitted calls inside a 64 MiB QuickJS isolate.

Code Mode (`@earendil-works/pi-codemode`) prevents tool-schema bloat when dozens of plugins and MCP servers are active. Direct model tools (`read`, `write`, `edit`, `bash`, `codemode`, `handoff`) send full JSON schemas on every request, whereas Code Mode tools appear in the system prompt as one summary line per namespace (`pi__markdown_documents__document`, `mcp__<alias>`, `rcarmo__proxmox__cluster`). When needed, the model calls `api(...)` inside a JavaScript snippet to inspect exact TypeScript declarations and executes multi-call loops, filtering and aggregation inside a dedicated worker thread running a QuickJS WebAssembly VM capped at 64 MiB (`CODEMODE_HEAP_BYTES`). Exceeding 64 MiB fails the script without crashing `worker.js`, and sessions that never invoke `codemode` never load QuickJS Wasm. [[harness:549-570]] [[durable:464-475]]

QuickJS execution is deterministic across worker restarts: the sandbox substitutes a virtual clock, UTC environment and seeded random generator, journaling every `api()` lookup and nested tool `structuredOutput` before returning it to JavaScript. On reopen after a crash or wake from a parked approval gate, Code Mode reruns the script against the journal so completed calls reattach by key without repeating external side effects, aborting with a divergence error if non-deterministic code takes a different branch. [[durable:389-395]] [[durable:477-479]]

## Subagents, peer messaging and continuity

<!-- sec id=ag-hands deck="Child Durable conversations scope subagent tools deterministically while context search preserves full recall across resets." claims="C15 C39 C40 C41" -->

Subagents (`pi.subagents`) combine server-visible metadata rows on `pi.sessions.agent` with child Durable conversations inside the same session worker. Spawning a subagent selects either a `fresh` empty context or a `fork` of the parent conversation prefix, optionally overrides the model or `(machine, folder)` location, and optionally attaches a JSON-Schema `reply` tool with `once: true` so structured subagent tasks return typed objects and auto-archive on completion. [[sessions:134-148]] [[harness:676-693]]

Tool scoping for subagents follows deterministic set rules compiled into a live Durable filter:

- Tools marked `scope: "main"` (`pi.subagents` spawn/update/stop, `pi.agent-to-agent`, `handoff`, workspace tool-switch mutations) are stripped from every subagent unconditionally. [[harness:678-686]]
- Supplying a non-empty `tools` allowlist grants the named direct tools and whole Code Mode namespaces, automatically adding sibling `send`, `answer` and `list` tools plus `codemode` when any namespace is included. Waiting on a subagent uses Durable's `SubmissionSettled` signal so parked parent calls release resources cleanly. [[durable:261]] [[durable:435]] [[harness:678-690]]
- Supplying an empty allowlist (`tools: []`) withholds `codemode` as well, producing an isolated reviewer or synthesiser whose sole output channel is its final report to the main agent. [[harness:684-693]]

Cross-session agent collaboration avoids overloading human prompt permissions. Because `send` and `stop` on `pi.sessions.agent` admit people only, peer messages between separate sessions travel through `pi.agent-to-agent` on the server and enter the recipient's turn prefixed with `<sender kind="agent" session="…">`, instructing the recipient to weigh peer requests separately from owner instructions and reply explicitly through `pi__agent_to_agent__messages__send`. [[sessions:54-75]] [[harness:385-387]]

Long-running conversations separate active model context from permanent storage. Every entry stays in the session worker's SQLite transcript, while active requests read from the newest `pi.reset` marker onward. Automatic compaction summarises older turns in place when context windows fill; explicit `handoff` (invoked only at a person's request) writes a `pi.reset` entry and seeds the fresh context with a self-contained continuation note. Across either boundary, `pi__context__tools__search` and `__read` query and quote earlier committed entries directly from SQLite without relying on lossy summaries. [[durable:96]] [[harness:538-547]] [[harness:593-611]]

## Page host and UI extension points

<!-- sec id=ag-ui deck="Stateless React projections render held reference snapshots through replaceable tokens, slot registries and viewport-windowed engines." claims="C5 C42 C43 C44" -->

Pi Roam's browser runtime (`src/web/page.tsx`) mirrors the server's capability model without duplicating domain state. `HeldStore` maintains client-side reference holds (`read`, `can`, `plain`), re-subscribing automatically across reconnects, while uncaught render or promise errors are attributed to the originating plugin bundle and reported back to the server (`web/page-errors.ts`); if the chrome facet itself fails to mount, `no-root.tsx` renders CLI recovery instructions (`pi-roam status`, `pi-roam apply`) in place of a blank screen. [[page:8-16]]

Full-page applications (`appView`, such as `pi.coding.app`) are pure browser constructs resolved by `pickApp` from the URL `?app=` query, the nearest ancestor workspace's `opensWith` setting, or the installation's `DefaultApp`. An app either shares the top window row (`extendIntoTitleBar: true` via `useTitleRow`, as Coding does for session tabs on desktop) or manages outer chrome visibility directly (`chrome: "app"` via `useChrome(visible)`). For individual kinds, `thingPage` keys component mounts by target ID so local React state never leaks between things, handling loading, `"Not available"` and error states before rendering `ThingViewProps`. [[page:67-76]] [[apps:5-62]]

`docs/ui-extension-points.md` standardises how plugins extend pages without importing private host internals:

1. Token replacement (`Components` with `componentOf(Token, Impl, { replaces: true })`) swaps any named surface -- `TitleBarView`, `RailFootView`, `CodingScreenTitle`, `SessionStripView`, `PaneTab`, `ComposerFooterView` or `AnswerFoot` -- passing either a headless model or pre-rendered pieces plus `BuiltIn` so wrappers can filter or rearrange items non-destructively. [[uiext:11-33]] [[uiext:169-245]]
2. Place and kind registries (`CodingRailSections`, `CodingRailRows`, `SessionParts` / `sidePart`, `ComposerParts`, `FileViewers`, `ToolCards`, `EntryRenderers`, `HomeParts`, `PiSettings`, `MachineSettingsParts`, `ShareParts`, `MentionTypes`) compose entries contributed across active plugins in deterministic plugin order. [[uiext:35-42]] [[uiext:80-167]]
3. In-place declarations (`TitleBarTitle`, `TitleBarItem`, `usePhoneNavigation`) project contextual controls into window chrome for the exact lifetime of the mounted subtree, while a single scoped key dispatcher coordinates `⌘K` and shortcut bindings across popovers and split panes. [[page:15]] [[uiext:44-62]]

To keep large transcripts and source views responsive without allowing arbitrary dynamic `import(x)` inside plugin bundles, `page.tsx` provides shared lazy engines (`KaTeX`, `Pele` and `Shiki`) through `MarkdownEnginesProvider` and `CodeText`. Tokenising an entire 1 MB TypeScript file in Chromium produces 233,000 spans and 480 MB of DOM; `CodeText` colours visible 64-line blocks on demand, keeping the live tree near 2,000 nodes (33 MB) while warming common grammars during idle frames (`useWarmCodeColors()`). [[page:32-62]]

<!-- fig id=fig-ui title="Browser host and UI extension architecture" tag="source-derived · UI architecture" source="page apps uiext" claims="C5 C42 C43 C44" -->
![Browser host and UI extension architecture](figures/ui.json)

**Browser surfaces project live `HeldStore` snapshots through token replacement, slot registries and mounted chrome controls.** Plugins replace named tokens in `Components`, register entries into place and kind slots (`sidePart`, `fileViewer`, `toolCard`), or mount declarative title-bar items without coupling bundle instances.

# Extending Pi Roam in rcarmo/pi-roam-plugins

<!-- part id=part-assessment tier="OBS" art=catalogue deck="How a 34-plugin catalogue composes internal backends, storage layers and collaborative UX on public host contracts -- and where the architecture trades off." -->

## Extending internals in rcarmo/pi-roam-plugins

<!-- sec id=as-internals deck="Polymorphic backends, partitioned SQLite and file stores, cross-plugin contracts and cache-stable prompt discipline across 34 opt-in plugins." claims="C25 C45 C46 C47 I1" -->

The `rcarmo/pi-roam-plugins` monorepo packages 34 community and operator plugins inside a single Chord workspace (`"workspaces": ["plugins/*"]`), shipping raw TypeScript facets compiled by Pi Roam's server `esbuild` pipeline with zero bundled host packages (`peerDependencies` only). Every manifest sets `"default": "off"` under a single-word `rcarmo.<slug>` namespace so installing `git:github.com/rcarmo/pi-roam-plugins` registers the catalogue without activating dormant code or triggering hyphen-to-underscore Code Mode warnings; each plugin also ships `docs/agent-guide.md` for zero-cost on-demand lookup via `pi__docs__tools__read` even while disabled. [[catreadme:3-6]] [[catreadme:42-77]] [[catrules:5-32]]

Catalogue plugins extend the platform without patching the host base by implementing Pi Roam's polymorphic interfaces and typed Chord contracts:

- `rcarmo.hydra` implements the `Machine` interface to enrol remote Linux hosts alongside `This device`, SSH and Radius for Files, terminals and agent work; `rcarmo.steward` implements `ModelProvider` by wrapping an upstream provider thing, exposing only a configured model allowlist to session agents and subagents while optionally routing `Auto` requests through a ranked model order and classifier; `rcarmo.turnstile` extends personal authentication with WebAuthn passkeys and TOTP codes; and `rcarmo.mindmap` exposes `AgentTools` switches alongside built-in tool groups. [[catreadme:55-56]] [[catreadme:63]] [[catreadme:72]] [[panes:45]] [[shared:63-64]]
- Where plugins cooperate, the provider exports only `./contract*` entry points consumed via versioned Chord bindings -- `rcarmo.goals` reads `rcarmo.plan`'s version 1 checklist through `plan-contract`; `rcarmo.dream`, `rcarmo.steward` and `rcarmo.telemetry` consume session token feeds from `rcarmo.usage` via `usage-contract`; `rcarmo.subscriptions` verifies model masking against `steward-contract`; and `rcarmo.daisy` launches Ghostty shells at inspected paths through `rcarmo.webterm`'s `folder-terminal` contract. [[catrules:32]] [[catrules:56]] [[shared:104-109]]

Storage architecture across the catalogue follows `ThingsStore`'s single-line commit boundary. Low-frequency workspace configuration and collaborative records (`rcarmo.plan`, `rcarmo.goals`, `rcarmo.systemmap`, `rcarmo.webhooks`, `rcarmo.restic`, `rcarmo.crm`, `rcarmo.themes`, `rcarmo.steward`) live as Things mutated through narrow, revision-checked store transactions. High-rate operational streams and search indexes stay out of `ThingsStore`: `rcarmo.usage` and `rcarmo.telemetry` maintain separate SQLite ledgers and demand-driven 2-second hardware samplers that stop and clear baselines when the last visible owner tab unmounts; `rcarmo.dream` and `rcarmo.crm` run dedicated FTS5/archive indexes; `rcarmo.proxmox`, `rcarmo.portainer` and `rcarmo.hydra` coalesce pending server refreshes per credentialed Thing and window; and workspace-file editors (`rcarmo.editor`, `rcarmo.flint`, `rcarmo.kanban`, `rcarmo.mindmap`, `rcarmo.drawio`) guard writes with `noFollow` UTF-8 reads and path-bound SHA-256 revisions (`shared/file-revision`). [[plugins:306-312]] [[panes:59-77]] [[shared:57-68]]

On the worker side, catalogue plugins preserve model prompt-cache prefixes by keeping tool schemas and system prompt sections byte-identical across turns -- never embedding wall clocks, counters or live checklist text in `section.render()`. Mutable state such as `rcarmo.plan` checklist edits, `rcarmo.decisions` answers or `rcarmo.webhooks` payloads enters the conversation as committed entries only when changed, verified in tests by diffing serialised request prefixes across multi-turn tool rounds and compactions. [[catrules:76-80]]

<!-- fig id=fig-catalogue title="Mapping rcarmo/pi-roam-plugins onto host contracts" tag="source-derived · catalogue architecture" source="catreadme catrules panes shared" claims="C45 C46 C48 C49" -->
![Mapping rcarmo/pi-roam-plugins onto host contracts](figures/catalogue.json)

**All 34 catalogue plugins compose over `/v1*` interfaces, isolated stores, Code Mode and host UI slots.** Proportional bars count surface types across the catalogue; the table maps versioned cross-plugin Chord contracts.

## Collaborative UX and Elanor integration

<!-- sec id=as-ux deck="Choosing between session side panes, workspace Things and Inbox requests while enforcing advisory closes and reviewed snapshots." claims="C48 C49 C50" -->

Mapping 34 diverse domains onto Pi Roam's browser host requires matching each workflow to the right persistence and routing surface (`DESIGN.md` and `PANE-CAPABILITIES.md`):

- Session `sidePart` panes (25 plugins, including `Plan`, `Goals`, `Webterm`, `Daisy`, `Gitea Tracker`, `GitHub Tracker`, `Proxmox`, `Portainer`, `Hydra`, `Usage`, `Subscriptions`, `Scheduler`, `Dream` and `PowerToys` timing) mount beside a conversation via host `Shows` without creating shells or mutating files on open. [[catrules:64]] [[panes:3]] [[design:21-25]]
- Workspace `Thing` views (`System Map`, `CRM` archives/contacts/organisations, `Restic` repositories, `Webhooks`, `Themes`, `Steward`, `Sample counter`) represent durable shared objects opened by UUID via `pi__things__workspace__open`. [[catrules:64]] [[panes:3]] [[panes:13]]
- File viewers and editors (`Editor`, `Flint`, `Office`, `Draw.io`, `Viewer`, `Kanban`, `Mindmap`) bind into `FileViewers` and target canonical `(machine, path)` pairs under the caller's live machine `Read` / `Use` / `Work` admission. [[panes:24-28]] [[panes:32-33]] [[panes:50]]
- Native chat and Inbox surfaces (`rcarmo.decisions`, plus approval flows in `rcarmo.syncthing` and `rcarmo.hydra`) raise structured requests directly in the conversation and owner Inbox without introducing redundant panes, while authentication (`rcarmo.turnstile`) lives solely under personal settings. [[panes:3-8]] [[panes:40]] [[panes:47]]

Across all surfaces, human-authority UX invariants govern collaboration between people and agents:

1. Advisory view lifecycle and draft isolation: worker close tools (`rcarmo__*__close`) emit fire-and-forget requests returning `{ requested: true }` because a worker cannot inspect or force-close a person's browser DOM. Receiving tabs match exact Thing IDs or canonical `(machine, path)` routes (`shared/pane-close`) and skip any tab holding an unsaved draft, an open property form, an in-flight save or an active comment review; `shared/draft-keys` likewise prevents an `Escape` press in one split pane from clearing a search or draft in an adjacent pane. [[catrules:65-66]] [[panes:11-14]] [[shared:45]] [[shared:62]]
2. Explicit `Send to Agent` snapshot review: opening a pane grants zero agent data access. Across 20 side panes and `Sample counter`, `shared/send-to-agent` previews the exact bounded text that will enter the prompt, checks source `Read` and target conversation `Send` independently, freezes the preview against background refreshes, and strips URLs, API keys, billing balances, raw logs and off-screen terminal scrollback. [[catrules:67]] [[panes:17-20]] [[design:37-40]]
3. Reviewed external mutations: where an agent proposes an irreversible external action -- posting an issue comment in `rcarmo.gitea`, pairing a folder in `rcarmo.syncthing`, or provisioning a remote host in `rcarmo.hydra` -- the server holds a time-limited, single-use proposal (ten minutes in `rcarmo.gitea`, never auto-retried on ambiguous transport errors) that an admitted owner must confirm in the UI or Inbox. [[panes:29]] [[panes:40]] [[panes:47]]

Visually and interactively, plugins consume Pi Roam and Elanor controls directly (`TitleRow`, `RowList`, `SearchField`, `SegmentedControl`, `Field`, `Button` `pending`, `ConfirmPopover`, `ErrorLine`, `NotAvailable`, `TextEditor` + `useCollabText`, and `WorkingMark` from `/v1/web/transcript`), extracting `shared/*` primitives (`viewport`, `canvas-gestures`, `presence-cursor`, `sparkline`, `sunburst`, `resource-dashboard`) only when two or more plugins share concrete interaction logic. All icons, canvases and controls bind to host `--semantic-*` CSS tokens (`color-scheme: light dark` plus `rcarmo.themes`'s 56 workspace-inheritable palettes) so live theme switches preserve focus, selections and unsaved drafts. [[catrules:33-39]] [[catrules:48-58]] [[shared:7-22]] [[design:41-45]]

| Synchronisation pattern | Representative plugins | Shared state vs local browser boundary |
|---|---|---|
| Live Chord reference hold | `Plan`, `Goals`, `System Map`, `Webhooks` | Immediate `World` frame updates; local drafts, camera pans and send previews stay per-tab |
| Revision-guarded workspace file | `Editor`, `Flint`, `Kanban`, `Mindmap`, `Draw.io` | Authoritative file on `Machine` checked by SHA-256 revision; dirty tabs reject overwrite and close |
| Coalesced server read cache | `Usage`, `Subscriptions`, `Proxmox`, `Portainer`, `Hydra` | Scoped server cache joins concurrent refreshes and redacts credentials; pins and filters stay local |
| Single-use owner review queue | `Gitea Tracker`, `Syncthing`, `Hydra` provisioning | Expiring in-memory or Inbox proposal verified against target revision; never retried automatically |

## Architectural trade-offs for system designers

<!-- sec id=as-strain deck="Where Pi Roam's choices trade write concurrency, fine-grained intent, cross-node identity and memory footprint for strong invariants." claims="C15 C20 C33 I1 I2 I3 I4" -->

Using Pi Roam as a reference architecture for other agentic platforms requires weighing the structural trade-offs embedded in its design:

| Design choice | Guarantee gained | Cost and compensating pattern |
|---|---|---|
| Single SQLite write line (`ThingsStore`) | Atomic permission + tree checks and synchronous `World` frames without lock deadlocks | Long subtree writes (10,188-session archives) block concurrent writes; metrics, ledgers and FTS5 indexes use separate SQLite stores |
| Workspace role rungs + member omission | Eliminates handler ACL bugs and per-resource permission drift across all three hosts | No base per-call or per-person subagent model hooks; fine intent uses `beforeTool` sleep, `ModelProvider` wrappers (`Steward`) or review queues |
| Single-Pi `World`, `Secrets` & OAuth `pi.mcp` | Zero credential exposure to workers or tabs; deterministic local authority graph | Identity and references stop at one server; custom-header HTTP MCP and cross-Pi delegation require server bridges or peer capability grants |
| Multi-process (`server` + `worker.js` + `pi-env`) | Session crash isolation, 64 MiB Wasm cap, live facet reload and restart-surviving PTYs | Higher V8/Wasm memory and IPC overhead than a single-process CLI; justified for multi-project, remote-host and multi-user sessions |

Serialising every `ThingsStore` mutation along one commit line trades write concurrency for airtight invariants [[things:232-235]] [[things:303-305]]; systems adopting this pattern should keep the central object graph strictly for metadata and roles while routing event logs, telemetry and search indexes to dedicated per-plugin databases. Capability admission at the object-reference boundary solves coarse authorisation cleanly while leaving sub-role human intent outside the base [[target:70-72]] [[target:10581-10582]], suggesting that new runtimes pair capability-stripped references with explicit, identity-scoped policy hooks around model selection and external writes [[panes:29]] [[panes:39]] [[panes:45]]. Bounding `World` and `Secrets` to a single Pi keeps cryptographic state self-contained [[overview:14-16]] [[secrets:20-27]] at the cost of explicit bridging for non-OAuth LAN endpoints and peer key delegation across servers [[mcp:9-19]]. Finally, splitting `server`, `worker.js`, QuickJS and `pi-env` trades process memory for fault isolation [[readme:3-11]] [[runner:9-30]] [[terminals:3-6]]: a crashed script leaves the worker up, an idle worker exit leaves `pi.sessions.agent` browsable, and a server restart leaves `pi-env` builds running. <!-- claims: C15 C20 C33 I1 I2 I3 I4 -->
