# AGENTS.md

Working agreements for this repository. A Session reads this before acting; the numbered documents under
`docs/` carry the design, and this file carries only what an agent needs to start work correctly.

## What this is

`dsh-superagent-concierge` is a DeepSeek Harness bundle: a proactive coding agent with a chat entry. A person
writes one sentence, the orchestrator routes it, and a worker Session executes that ticket in its own git
worktree. The design is documented in order:

| Read | For |
| --- | --- |
| [000-philosophy](docs/000-philosophy.md) | Why the agent acts only when asked or when a rule allows it |
| [001-domain](docs/001-domain.md) | Trigger, Eval, Ticket, Assignment, Report, Channel |
| [002-authorization](docs/002-authorization.md) | The gate and Mandates |
| [003-execution](docs/003-execution.md) | Tickets, worker Sessions, directories |
| [004-prompts](docs/004-prompts.md) | Which prompt text a role reads, and what a team may edit |
| [007-architecture](docs/007-architecture.md) | Module by module, plus the test table |
| [009-concierge](docs/009-concierge.md) | The chat entry and its panel |
| [010-windows](docs/010-windows.md) | What a bare Windows host actually runs (measured) |

## Commands

```bash
pnpm typecheck                 # tsc --noEmit
pnpm test                      # vitest run, every spec
pnpm check                     # typecheck + test + build, the gate before shipping
npx vitest run tests/<name>.spec.ts   # one spec, for the fast loop
```

A single spec finishes in about 2–3 s and the whole suite in about 50 s. Suites that drive a POSIX shell,
`tmux` or a Python service skip themselves on Windows; run the whole suite on Linux before shipping.

## Rules this repository enforces itself

Some conventions are tests rather than prose, so they cannot drift:

- `tests/docs.spec.ts` — documents are numbered consecutively, every local link resolves, and the module and
  test tables in `007-architecture.md` list exactly the files that exist. **A new spec or a new `src` file must
  be added to those tables in the same change**, or the suite fails.
- `tests/class-docs.spec.ts` — every `class` carries a JSDoc block immediately above it.
- `tests/styles.spec.ts` — every `.dt-*` class in `src/client/client.css` is used by a component.
- `tests/bundle-patch.spec.ts` — `cordis.patch.yml` is parsed with the dialect DSH reads it with, and the
  presets it defines are checked entry by entry.
- `tests/model-surface.spec.ts` — the main Session and the worker each have a character budget for prompt plus
  tool schemas. **Adding prompt text without removing some fails the gate**; the worker budget is nearly full.

## Development conventions (oil-dev)

- **Fast checks**: `npx vitest run tests/<affected>.spec.ts`, plus `pnpm typecheck`. Both are seconds.
- **Gate**: `pnpm check`, run once before merging, never in a loop while editing.
- **High-risk areas** — review these as a whole rather than by diff size:
  `src/core/` (the domain model and the Engine), `src/app/migration.ts` (stored settings and prompt
  migrations), `src/app/store.ts`, `src/app/sessions.ts` (Session lifecycle, tool and skill scopes),
  `src/executor/dsh.ts`, `src/app/http.ts` (the loopback-only management API and its same-origin check),
  `src/sources/github.ts`, and anything that writes to a user's files or git history.
- **Do not touch**: `lib/` (build output), `node_modules/`, `*.tgz` (packed bundles), and `.dsh/` (local
  state). `tests/` is not off limits, but deleting or weakening an assertion to make a run green is not a
  fix: report the blocker instead.
- **A prompt file is not free**: `prompts/*.md` is injected into every Session of a role, and
  `tests/model-surface.spec.ts` bounds the total. Change wording, not length, unless you also trim.

## Environment notes that cost real time

- This bundle runs on Windows too. A profile that offers `bash` sets `DSH_SUPERAGENT_BASH=1`; the presets
  then enable `bash` and disable `pwsh`, because a shell is one service and only one may mount.
- The management API answers only a loopback `Host` and requires `x-orchestrator-request: 1`. A panel opened
  by IP address cannot call it; the panel proxies what it needs through its own routes.
- The main Session's id is read through a getter, never cached: archiving a generation rotates it.
- Messages carry the generation they were written in; a line without one is the first. Append-only
  `inbox.jsonl` and `outbox.jsonl` are never rewritten.

## When in doubt

Prefer the smaller change. This codebase is a research prototype maintained by one person with AI agents:
a clear, tested, narrow fix beats a general mechanism, and a rule worth keeping belongs in a test rather
than in this file.
