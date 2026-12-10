# a-jit

**Working name: agent-capacitor.** A framework for agents that act on your behalf through typed definitions, with a single dispatch that enforces safety and a runtime that lets agents combine, show and schedule those definitions within limits you set.

MCP tools multiplied and models got better at reasoning, but getting real work done still meant boilerplate and agent-wrangling, while the security concerns grew. a-jit takes a different shape:

- **Developers write definitions:** one typed file per capability, with its effect and data labels declared.
- **Agents write plans and programs:** a plan is data that says which definitions to run and how values flow between them. A program is small sandboxed JavaScript that bridges shapes between steps.
- **The host makes every call.** It checks shapes before anything runs, tracks where data came from, and asks the user before anything changes, showing the exact values.

It started as a prototype for letting an agent render live browser components. The typed definitions and the dispatch underneath turned out to be the product.

> Status: pre-v1 research code. Agents write plans today. The proposed user-facing language is Unix-style `|` pipes, described under [Proposed direction](#proposed-direction). The code still uses the old names (`capability`, `subscribe`, `binding`). See [Current state](#current-state).

## Contents

- [Quick start](#quick-start)
- [Primitives](#primitives)
- [Architecture](#architecture)
- [Safety model](#safety-model)
- [Current state](#current-state)
- [Proposed direction](#proposed-direction)
- [Repository map](#repository-map)

## Quick start

You need Node 22 or later, and an OpenAI-compatible endpoint whose model supports tool calls. That can be local (LM Studio, Ollama) or hosted (OpenRouter and others).

```sh
npm ci
npm run build        # bundles the page; the page-server tests also need it
npm test             # unit tests plus the eval's scripted reference answers

cp .env.example .env # set AJIT_BASE_URL, AJIT_API_KEY, AJIT_MODEL
npm start            # terminal chat over examples/bindings, with the page for components and approvals
```

| Script | Does |
|---|---|
| `npm start` | Terminal chat with every agent tool (`a-jit chat examples/bindings`) |
| `npm run mcp` | Serves the component tools over MCP on stdio (`a-jit mcp examples/bindings`) |
| `npm run compose` | Runs hand-written plans from `scripts/compose.ts`, with no model |
| `npm run demo` | Shows fixed components on the page, with no model |
| `npm run eval:plans` | The plan-writing eval. See [`evals/plans/README.md`](evals/plans/README.md) |
| `npm run typecheck` | Type checks the host and the page |

Settings come from the environment or `.env`:

| Variable | Default | |
|---|---|---|
| `AJIT_BASE_URL` | `http://localhost:8080/v1` | OpenAI-compatible endpoint |
| `AJIT_API_KEY` | `lm-studio` | |
| `AJIT_MODEL` | none | When unset, the CLI lists the endpoint's models and asks |
| `AJIT_PORT` | `8080` | Page port. Falls back to a free port if it is taken |
| `AJIT_HOME` | `~/.a-jit/home` | The agent's home, where its programs are saved |

## Primitives

There are few primitives, on purpose. Anything that can be answered by composing invocations should need no new primitive.

### Definitions

One file is one definition, named by its file: `garden.water.ts` provides `garden.water`. Files starting with `_` or `.`, tests and subdirectories are skipped. A file that fails to load is reported, and the rest still load. Definitions run as host code, so agents must never be able to write them.

```ts
import { request } from "a-jit";
import { z } from "zod";

export default request({
  description: "Water the garden",
  effect: "mutating",        // none | mutating | destructive
  external: false,           // can input leave the network? assumed true if unset
  labels: [],                // private | untrusted: labels for the data it returns
  input: z.object({ duration: z.number().min(1).max(60) }),
  output: z.object({ success: z.boolean() }),
  binding: async ({ signal }, { duration }) => ({ success: true }),
});
```

| Kind | Gives | Effect |
|---|---|---|
| `request` | One value | Any |
| `stream` | Values from an async iterable | Always `none` |
| `subscribe` (an event) | Pushed values, with a teardown | Always `none` |

The dispatcher parses every input and output against the definition's Zod schemas.

### Invokables

Inside the host, definitions, programs and plans all compile to one shape, an **Invokable**. It carries what it accepts, what it gives, its effect and an `invoke` that only the host calls. Values travel as `{ value, labels }`. A composite takes the most severe effect inside it, so composites nest freely.

### Plans

A plan is plain JSON that describes order. It can't run anything itself.

```json
{ "pipe": [
  { "use": "sensor.readings", "take": { "collect": 5 } },
  { "use": "home.celsius_from_readings" },
  { "use": "thermostat.set" }
] }
```

| Form | Does |
|---|---|
| `{"use": name, "input"?, "take"?}` | Runs one definition. A fixed `input` replaces whatever value reaches it |
| `{"pipe": [...]}` | Steps in order, each output feeding the next input. A failure stops the pipe, and changes already made are not undone |
| `{"all": {key: plan}}` | Read-only steps at once on the same input. Gives `{key: output}` |
| `{"each": plan}` | Once per list item, in order. A changing step inside must be a single definition, so one approval lists every item |

Streams and events settle to one value with an **adapter** in `take`. `{"next": true}` gives the next value to arrive. `{"collect": N, "min"?}` gives a list. Both have a `within` timeout (10 s by default), and lists are capped at 1,000 items. There are no loops: a plan is a finite tree, so the whole of it can be shown.

**Fit checking.** `compile` compares schemas strictly and treats anything it can't prove as an error, ranges included: a plain number doesn't fit an input that stops at 60. Broken plans are explained by form and path (`plan.pipe[0].take: ...`), and a misfit shows both sides. Every value is still validated at run time. Schemas guarantee shape, not meaning.

### Programs

Programs are the glue between steps, and the place for any logic over data. The agent writes them as needed with `submit_program`. The user never asks for one or reviews one.

```js
export const input = z.array(z.object({ temp: z.number() }));
export const output = z.object({ celsius: z.number().min(10).max(30) });
export function run(readings) {
  const avg = readings.reduce((s, r) => s + r.temp, 0) / readings.length;
  return { celsius: Math.min(30, Math.max(10, avg)) };
}
```

- Each program runs in **QuickJS compiled to WASM**, with a fresh runtime per run. It has no host functions, network, files, clock or randomness. The limits are 1 s, 32 MB of memory and 1 MB of JSON in or out.
- Its schemas are evaluated inside the sandbox too, with Zod loaded, so model-written code never runs on the host. They are kept as JSON Schema for fit checking.
- Programs are saved in the agent's home and appear as definitions named `home.<name>`.
- A program's effect is always `none`. Its output carries its input's labels plus the session labels it was written under, and it is validated against `output` on every run. A program can therefore narrow a type: readings in, an integer from 1 to 60 out, which then fits `garden.water`.
- A wrong program gives a wrong value, and the user sees that value in the approval. That is why approvals show values, not logic.

### Components

The agent can also show live views. A component is Preact TSX with a **contract**, which lists the definitions it uses by key. Each entry has a `start` of `mount` or `demand`, a `keep` of `latest`, `all` or the last N, and an optional default `input`. The component reads each entry with `useData(key)`, and the host checks the contract against the catalog before compiling the source.

### Agent tools

| Tool | Host | Does |
|---|---|---|
| `run_plan` | chat | Compiles a plan and returns every compile error, or runs it with approvals. Withholds values and error text from definitions the agent can't read |
| `submit_program` | chat | Checks a program's schemas and that its source loads, then saves it to the home |
| `submit_component`, `list_components`, `remove_component` | chat, MCP | Manage components on the page |
| `open_sandbox`, `get_capabilities` | MCP | Start the page, and describe the definitions, for hosts that don't use a-jit's own prompt |

The model is shown each definition's **Zod source**, read straight from the file with a real parser, rather than JSON Schema. Ranges and descriptions appear as the developer wrote them. When a schema uses something imported, the host falls back to printing it from JSON Schema.

## Architecture

```
                      ┌──────────────────────────────── host process ─────────────────────────────────┐
  model (OpenAI API)  │  hosts/chat ─┬─ agent tools ── run_plan ── invokables.compile ──┐              │
        ▲  tool calls │  hosts/mcp ──┘               submit_program ── programs (QuickJS/WASM)        │
        └─────────────┤                                                                 ▼              │
                      │  capabilities: catalog (bindings dir + home.*) ──► dispatch/authorize ──► binding
                      │                                                       │ approvals              │
                      │  sandbox/server: localhost page, session token, CSP ◄─┘                        │
                      └────────────────────────────┬───────────────────────────────────────────────────┘
                                                   │ HTTP + bridge
                                  host page (approvals, outside the frame)
                                                   │ postMessage only
                                  sandboxed iframe: components, useData()
```

| Layer | Where | Responsibility |
|---|---|---|
| Definitions | `src/capabilities` | `request`/`stream`/`subscribe` factories, loading a directory into a catalog, `dispatch` and `authorize` |
| Engine | `src/invokables` | The plan format, `compile`, fit checking, adapters, label propagation |
| Programs | `src/programs` | The QuickJS sandbox, the program format and the on-disk store in the home |
| Schemas | `src/schemas` | Reading Zod source from files, and printing schemas for the model |
| Agent | `src/agent` | Tool definitions and the system prompt |
| Hosts | `src/hosts` | Terminal chat (OpenAI-compatible) and MCP over stdio |
| Page | `src/sandbox`, `src/page` | Page server, bridge, contracts, component compilation, approvals, and the frame runtime |

**Dispatch is the only way to run anything.** It parses the input once, so what the user approves is exactly what runs. It asks for approval when needed and owns the call's lifecycle and cancellation.

## Safety model

Two kinds of marking are kept separate:

- **Data labels** describe a value and travel with it. `private` data shouldn't leave the network. `untrusted` data came from outside.
- **Destination properties** describe a definition: its `effect` and whether it is `external`.

**Dispatch decisions (built):**

| Situation | Result |
|---|---|
| Effect `none`, and no private data reaching an external definition | Runs |
| `mutating` | Asks, showing the exact values, with a warning if the input may be untrusted |
| `destructive` | Asks, every time |
| Private input reaching a definition that isn't `external: false` | Asks |

**Labels move with the data.** A definition's output carries its own labels plus those of its input. A combinator's output carries the labels of everything that fed it. In chat, the session takes the labels of every value the agent reads, and never loses them. Programs written afterwards carry those labels. On the page, labels are tracked for the whole page and only grow, because components share one frame.

**What the agent may read.** Until permissions exist, the agent may read everything except `private` data. If a plan uses a definition it can't read, `run_plan` returns only the outcome, the result's shape and labels, and the failing step, never the value or the message. The user always sees the full result.

**Approvals** show values, not plans. An `each` asks once and lists every item. Approvals are asked in the host page, outside the frame that runs model-written code, with invisible characters escaped. Three refusals in a row stop the asking until the page reloads.

**Isolation:**

| Part | Runs in |
|---|---|
| Components | One sandboxed iframe with a strict CSP and no network. `postMessage` is the only way out |
| Host page | Localhost, a session token, a `Host` check, and its own CSP. It can't be framed |
| Programs | QuickJS compiled to WASM |

**Known limits.** A broad definition such as `exec(cmd)` gives back everything the sandbox took away. Definitions can read every secret in the environment. A generated chart can be wrong, which is why approvals never rely on one. Every change asks, which can lead to approval fatigue. Untrusted data can still steer an agent that reads it, within its permissions. Components share one frame, so any of them can use another's contract.

## Current state

As of December 2026, the agent can **act**, not just render. In terminal chat, a model writes plans, writes sandboxed programs to bridge shapes, and runs them, and every change is approved on the page.

**Built**

- Definitions (`request`, `stream`, `subscribe`) loaded from a flat directory, with labels, effects and `external`
- Dispatch with approvals for changes, untrusted input and private data leaving the network
- Plans: `use`, `pipe`, `all`, `each`, `next`, `collect`, strict fit checking, and errors explained by form and path
- Programs in QuickJS/WASM, `submit_program`, the agent's home, and validation on every run
- `run_plan` in chat, with read-withholding for `private` definitions and session labels
- Zod source shown to the model instead of JSON Schema
- The component page: sandboxed iframe, contracts, `useData`, approvals outside the frame
- Terminal chat host (every tool) and MCP host (component tools only)
- 165 tests, all passing after `npm run build`

**The plan-writing eval** (`evals/plans`) tests the first claim v1 must show: a model can write a plan, with a program where shapes need bridging, and get it to compile within a few attempts. It has 14 tasks: 4 direct, 8 that need a program, and 2 that need branching. They run on fixture definitions with the agent's real tools, and nothing real is touched. On a local Qwen model, 40 of 42 runs passed, and every plan compiled within 3 attempts. Showing Zod source instead of JSON Schema kept a similar pass rate, compiled more often on the first try, and used about a third fewer tokens. Each task's reference answer also runs in `npm test`, so every task is known to be solvable.

**Against the v1 plan**

| v1 step | State |
|---|---|
| 1. Names, defaults and a directory tree | Not started |
| 2. The shell: chat in the browser page | Not started |
| 3. `run_plan` with read defaults | Done |
| 4. Programs | Done |
| 5. Grants, `sudo` and session labels | Session labels done in chat. Permissions not started |
| 6. Demo, README, and the v1 checks | This README. Demo not started |

The direction below reorders the remaining steps around the pipe language.

## Proposed direction

**v1 goal:** close the loop from a request in chat to a checked, approved action, in one browser shell.

### `|` is the language

The user-facing language is a Unix-style pipe line, not the plan format. Plans become an internal representation: the host parses a pipe line into one, so everything in [Primitives](#primitives) (fit checking, labels, approvals) still applies, but nobody writes JSON.

| Syntax | Means | Plan underneath |
|---|---|---|
| `a \| b` | Output of `a` is the input of `b` | `pipe` |
| `a,b \| c` | Run `a` and `b` together and feed both to `c` | `all` |
| `a --threshold 50` | Flags are the definition's input fields | `use` with `input` |
| `alerts \| collect --count 5` | Settle a stream or event | `take` |

Fit checking runs on every `|`, so a pipe that doesn't fit is rejected with both sides shown before anything runs. The vocabulary stays small: list handling (`each`, `collect`) and branching can mostly live in programs and preset stages rather than in new syntax.

### Pipes, proposed or written

A pipe line can come from either side, and both go through the same mechanism:

```
user> @security-1 keep track of any human detection with a confidence greater than 50%

proposed pipe render_alert: camera.backyard.alerts --threshold 50 | collect --count 5 | render
Approve? Y / n
```

The agent proposes a pipe, and the user approves the line itself. The user can also write it directly. `create pipe <name> ...` stores it as a **derived invokable**, named and usable like any definition, the same way `home.*` programs are today:

```
user> create pipe market-news news.finnapi,news.yahoo | processResult | interpret --query "Analyze the data you see and ..."
WARNING: interpret means the agent will read the output of your data directly.
If using an untrusted provider, reconsider allowing this action. Y / n
```

A pipe that starts from a stream or event, such as `alerts | collect --count 5`, keeps running. It becomes a **job**, which needs the daemon and a job list the user can see and stop.

### Preset stages

Three kinds of stage do the work between definitions. Only two of them involve a model.

| Stage | Does | Model sees |
|---|---|---|
| Programs, e.g. `processResult` | Transform data in the QuickJS sandbox | Nothing at run time. No model is involved |
| `render "prompt"` | A model writes a component for the prompt. The host feeds the values into the sandboxed iframe. Cached per pipe and prompt, and updates live for streams | Only the input *shapes*, never the values |
| `interpret --query "..."` | A quarantined model call with no tools and no grants. Its output is labelled `untrusted` | The values |

`interpret` warnings come from the labels upstream, not from a hand-written list. Data labelled `untrusted` warns about the source. Data labelled `private` warns that a model will read it.

```
user> host.health,service.health,nas.health | render "Make me a master dashboard of ..."
[ rendered component ]

user> @security-1 make me a master dashboard of ...
security-1> Okay, here is your component:
[ rendered component ]
```

The first is the user writing the pipe. The second is an agent building the same thing within its own permissions.

### Agents and permissions

Agents are users. `create agent` opens a checklist of the hierarchical capability names, and checking a branch selects everything under it:

```
user> create agent security-1

Choose capabilities
[ ] allow all
[ ] camera.*
[X] camera.backyard.*
[X] camera.backyard.snapshot
[X] camera.backyard.alerts
```

`@security-1 ...` then acts only within those grants. Underneath, these are `rwx` bits on definitions and directories:

| Bit | The agent may | Without it |
|---|---|---|
| `x` | Use it in a pipe or a component | It doesn't exist for that agent |
| `r` | See its values | It gets only the outcome and the result's shape |
| `w` | Run a `mutating` call without asking | Every `mutating` call asks |

The defaults are `r-x` for anything not `private`, and `--x` for `private`. `grant`, `revoke` and `sudo @agent <request>` change them afterwards. `destructive` always asks. Once a session holds `untrusted` data, grants stop applying.

### Next steps, none started yet

1. **Renames and layout.** `Capability` becomes Definition, `binding` becomes `call`, and `subscribe` becomes `event`. Definitions load from a directory tree, so `camera/backyard/alerts.ts` provides `camera.backyard.alerts`. Add the `latest` adapter.
2. **The pipe language.** A parser from pipe lines to plans, flags mapped to input fields, fit errors reported per `|`, and `create pipe` for stored pipes as derived invokables. The agent proposes pipe lines for approval instead of calling `run_plan` with JSON.
3. **Preset stages.** `render` (shapes-only component generation, cached, live for streams) and `interpret` (quarantined, `untrusted` output, label-derived warnings).
4. **Agents and permissions.** `create agent` with the capability checklist, `@agent` addressing, the bits above, `grant`, `revoke` and `sudo`.
5. **Fail-closed labels.** An external definition's output becomes `untrusted` unless its labels say otherwise. No error text reaches an agent that lacks `r`.
6. **Program errors on private data.** Show the model why its program failed on data it can't read, without showing the data.
7. **The shell.** A monorepo with `core`, `daemon`, `shell` and `cli` packages. The shell goes in the browser first, with Tauri later, and components move to a separate origin. Chat, pipe lines, inline components and approvals all live in one page, and the terminal chat host is retired.
8. **Jobs.** Long-running pipes from streams and events, in the daemon, with a job list.

**Open questions.** Whether branching (`when`/`match`) needs syntax or can stay in programs. How `each` reads in a pipe line. Whether `render` components are stored alongside the pipe that made them.

### After v1

A daemon with an inbox (`user.notify`, `user.ask`, schedules), MCP servers as a definition source, `recover`/`retry`/`timeout`, one iframe per view, declared resources instead of `process.env`, Effect as the runtime, and Python or jq programs.

## Repository map

```
src/
  index.ts              public API for definition authors: request, stream, subscribe
  main.ts               CLI: a-jit <mcp|chat> <bindings-dir>
  config.ts             AJIT_* settings
  protocol.ts           page <-> frame <-> host message types
  capabilities/         define, catalog, dispatch, view
  invokables/           plan format, compile, fit checking
  programs/             QuickJS sandbox, program format and store
  schemas/              Zod source extraction and printing
  agent/                tools (plans, programs, components) and the prompt
  hosts/                chat (OpenAI-compatible, terminal) and mcp
  sandbox/              page server, bridge, approvals, contracts, component compile
  page/                 host page and frame runtime (Preact)
examples/bindings/      8 example definitions on mock data (garden, camera, weather, news, telemetry)
evals/plans/            plan-writing eval: tasks, fixtures, episodes, report
scripts/                compose.ts (plans without a model), demo.ts (page without a model)
```
