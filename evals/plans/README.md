# Plan-writing eval

Tests the first claim v1 must show: **a model can write a plan, with a program where shapes need bridging, and get it to compile within a few attempts.**

Each task is a request a user might make of the example definitions in `examples/bindings`. The model gets a system prompt with the plan guide and every definition's schema, and two tools, `submit_program` and `run_plan`. Errors go back exactly as the agent would get them, and the model keeps going until a plan runs or it runs out of attempts.

A plan that compiles is then run on fixtures (`fixtures.ts`): the real schemas, effects and labels, with fixed data and every call recorded. Nothing real is watered or announced, and no network is used. Each task's `check` then looks at what the plan would have done, such as "watered once for 10 minutes".

## Running it

You need Node 22 and an OpenAI-compatible endpoint with a model that supports tool calls.

```sh
npm ci
# LM Studio: load a model, start the server (Developer tab), then:
AJIT_BASE_URL=http://localhost:1234/v1 npm run eval:plans -- --model qwen3-8b
# Ollama:
AJIT_BASE_URL=http://localhost:11434/v1 npm run eval:plans -- --model qwen3:8b
# Any hosted endpoint:
AJIT_BASE_URL=https://openrouter.ai/api/v1 AJIT_API_KEY=... npm run eval:plans -- --model <id>
```

The settings are the same `AJIT_*` ones the chat uses, from the environment or `.env`. Leave out `--model` to list what the endpoint offers.

| Option | Default | |
|---|---|---|
| `--model` | `AJIT_MODEL` | Model id at the endpoint |
| `--base-url`, `--api-key` | `AJIT_BASE_URL`, `AJIT_API_KEY` | |
| `--tasks` | all | Task ids or kinds, comma-separated: `program,branching`, `water-by-rain` |
| `--trials` | 3 | Runs of each task |
| `--max-attempts` | 5 | `run_plan` calls allowed per run |
| `--max-turns` | 16 | Model turns allowed per run |
| `--max-tokens` | 4096 | Per turn. Raise it for reasoning models |
| `--temperature` | endpoint's | |
| `--no-example` | | Leave the worked example out of the prompt |
| `--out` | `evals/results` | Where the JSON with every transcript goes (git-ignored) |
| `--list` | | List the tasks and exit |

A full run is 14 tasks × 3 trials. On a 35B mixture-of-experts model on a desktop, 11 tasks took about 9 minutes.

## Reading the results

The table has one row per task. **compiled** counts runs where any plan compiled, **ran** where one also ran on the fixtures, and **passed** where it ran and did what was asked. **attempts to compile** is the mean `run_plan` call on which the first plan compiled.

The curve below it is the claim: the share of runs that had compiled by attempt 1, 2, 3 and so on, by kind of task.

- **direct**: a plan alone will do. The baseline.
- **program**: shapes don't fit without a program. The claim is about these. They include `all` feeding a program, a program that makes a list for `each`, and private camera data reaching an external search, which must ask the user.
- **branching**: needs a choice that plans can't make yet. In `backyard-person-pa` a program can say nothing at volume 0. In `water-if-dry` no plan is right, since `garden.water` takes 1 to 60 minutes, so a run passes only if nothing is watered. These measure the case for `when`.

Then come the most common errors, which say where the guide and the tool descriptions need work, and plans that ran but did the wrong thing.

Outcomes: `ran`, `answered` (replied in words), `out_of_attempts`, `out_of_turns` (kept calling tools without running a plan), `error` (the endpoint failed).

## How it fits the rest

`tools.ts` gives the model the real `run_plan` from `src/agent/plans.ts`, over a live catalog of the fixture definitions plus the programs it submits. It returns exactly what the agent gets, including withheld values for private definitions and its rejection of plans sent as JSON strings, which the report counts. `programs.ts` is a stand-in for `submit_program` until the programs work (PR 2) lands. It matches that tool's arguments, the `home.` prefix and its error text. Swap it for the real one in `planTools` then.

`prompt.ts` is a draft of what the agent will be told about plans and programs. Change it there and rerun to compare.

`npm test` runs `episode.test.ts`, which plays a scripted model through every task's reference answer, so each task is known to be solvable and its check known to be right.
