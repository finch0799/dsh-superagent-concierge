# dsh-superagent-concierge

**Language:** [简体中文](README.md) | **English**

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

## 5-Minute Quick Start (Portable Desktop App)

No coding background, Node.js installation, or CLI setup required — download, unzip, and double-click to start:

1. **Download and extract**: Download `Superagent-Studio-win-x64-portable.zip` (or `.tar.gz` on Linux) and **extract the entire archive into a normal folder** (for example, `D:\Superagent-Studio`). Do not double-click the executable inside the zip preview.
2. **Launch**: Open the extracted folder and double-click `superagent-studio.exe` (`./superagent-studio` on Linux). If Windows SmartScreen says *"Windows protected your PC"*, click **More info → Run anyway**.
3. **Follow the 3-step welcome guide**: On first launch, a short walkthrough explains what Superagent Studio does, how to use it in 3 steps, and how to connect an AI model.
4. **Connect an AI model**: Click **Configure AI Model** (DeepSeek is recommended for beginners; OpenAI, Anthropic Claude, Google Gemini, SiliconFlow, OpenRouter, local Ollama, and custom compatible gateways are also supported). Paste your API key and click **Test & Save**.
5. **Start working**: Describe what you want in plain language (draft proposals, build slide decks, summarize files, organize notes, or fix code). Generated documents preview live on the right, and file edits can be inspected via **View Diff** or reverted with **One-Click Rollback**.

For illustrated step-by-step instructions (extraction, SmartScreen, getting an API key, backups, upgrades, and FAQ), see the **[Beginner Guide (Chinese)](docs/013-beginner-guide.md)**; the plain-text quick reference bundled in the portable zip lives in **[desktop/使用说明.txt](desktop/使用说明.txt)**.

> **Data safety notice:** All chats, memories, knowledge base notes, and preferences live inside the `data/` folder beside the executable; API keys are stored in plaintext inside `data/studio.env`. **Back up or migrate by copying the entire `data/` folder, and never share `data/` or `studio.env` with anyone.**

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of day-to-day engineering work, with much of the implementation written by coding agents. Treat it as research software rather than production-hardened software. Review and adapt it before running it in your own environment.
>
> This repository is a fork of the upstream `dsh-superagent` bundle: it replaces the GitHub entry with a local-first chat and Concierge Studio entry, described in **Architecture & What This Fork Adds** below. Everything upstream documents about the core design still applies.
>
> It has been adapted for open-source publication and is not identical to the internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in that article remain future directions not implemented here.

`dsh-superagent` is a proactive coding agent packaged as a bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/). It evaluates requests under an explicit authorization Policy, turns authorized work into Tickets, executes each Ticket in its own isolated agent Session and working directory, and reports back in the original conversation.

It embodies one core principle: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule allows it, and speaks only when someone must decide or can use a result. See [docs/000-philosophy.md](docs/000-philosophy.md).

## Architecture & What This Fork Adds

This fork replaces the GitHub entry with **Concierge Studio** — a chat-shaped, local-first workspace (workspaces, members, conversations, task cards, and a live document/slide canvas) where a single sentence dispatches work and each worker reports under its own role name:

- **Per-ticket isolation & safe verification**: Every ticket in a Git workspace gets its own `git worktree` branch so parallel tickets never collide; automated minimal regression checks (`/concierge/verify`) gate merging, PR creation, discarding, and cleanup. Non-Git workspaces support per-turn diff inspection and safe reverse-patch rollback.
- **Local-first memory & personal knowledge base**: Built-in SQLite FTS5 long-term memory (pinned core memory, CJK + English BM25 recall, supersede chains, work ledger) and a Personal Knowledge Base with tags, multi-provider AI organization (OpenAI Completions/Responses, Anthropic Messages, Google Gemini), Markdown/JSON export, deduplicated import, and secret-free rolling local backups.
- **Generation archiving & hand-offs**: Rotate long conversations into a clean new generation with a structured carry-over summary while keeping past generations browsable in read-only mode.
- **Automation & live Studio canvas**: Scheduled triggers, RSS/CVE/KEV/OSV/health-probe feeds, multi-role read-only roundtables, and a split-pane Markdown document & slide-deck live preview canvas.
- **Built-in zero-config free web search (`superagent-web-search`)**: Works out of the box for both the main Session and workers with no search API key required, using keyless `Bing → Exa → DuckDuckGo` failover with cooldown recovery probing, response-size caps, and loopback/private-network SSRF filtering. Custom search providers always take precedence; to opt out completely for privacy or offline use, set `DSH_WEB_SEARCH_PROVIDER=off` (also accepts `none` or `disabled`) in your environment or `data/studio.env`.

See [docs/009-concierge.md](docs/009-concierge.md) for the Concierge architecture and reproduction steps.

## Setup (CLI / Bundle Mode)

Bundle setup has several steps, so an agent can guide you through it. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and installs and configures everything following [SETUP.md](SETUP.md).

## Documentation

Read the numbered design documents in order; each builds only on the earlier ones:

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades, and troubleshooting
- [007 Architecture](docs/007-architecture.md): module index, persistence, model interfaces, and test matrix
- [008 Cookbook](docs/008-cookbook.md): adding a Source
- [009 Concierge](docs/009-concierge.md): the chat entry and Concierge panel
- [010 Windows](docs/010-windows.md): measured behavior on a bare Windows host
- [011 Business testing](docs/011-business-testing.md): layered business regression and baseline diffs (Chinese)
- [012 UX roadmap](docs/012-ux-roadmap.md): staged beginner-friendliness roadmap (Chinese)
- [013 Beginner guide](docs/013-beginner-guide.md): illustrated guide for portable desktop users (Chinese)

Design records outside the numbered series live in [docs/plans](docs/plans/README.md).

## Desktop App (Portable)

[desktop/](desktop/README.md) wraps the bundle in a self-contained Rust + Tauri v2 desktop window carrying its own portable Node 24 runtime and isolated `DSH_HOME` host (zero conflict with any system-installed `dsh`, plus automatic `--headless` support on Linux servers).

```bash
# 1. Build the Rust Tauri v2 desktop binary
cd desktop/src-tauri && cargo build --release && cd ../..

# 2. Assemble the portable distribution locally
pnpm desktop:portable
```

GitHub Actions (`.github/workflows/release-desktop.yml`) automatically builds portable archives for Windows (`x64`) and Linux (`x64`) on `v*` tags.

## Development & Testing

Requires Node.js `>= 24.9.0` and `pnpm`.

```bash
pnpm typecheck                                 # TypeScript check (tsc --noEmit)
pnpm test                                      # Full Vitest test suite
pnpm check                                     # Typecheck + tests + UI/bundle build (shipping gate)
node scripts/build-concierge-ui.mjs --check    # Verify assembled assets/concierge.html is in sync
pnpm exec vitest run tests/<name>.spec.ts      # Fast single-spec loop
```

Suites that drive a POSIX shell, `tmux`, or a Python service (`scripts/dsh-superagent`) automatically skip themselves on Windows where those tools are absent; everything else runs on both Windows and Linux. Run the full suite on Linux before shipping (`scripts/deploy-vm.sh` builds and restarts the service without running tests).

## License

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) (`LicenseRef-MITNC-1.0`) © 2026 finch0799.

This project is a fork of the upstream `dsh-superagent` by DeepSeek Harness Team, originally licensed under the MIT License; see [LICENSE](LICENSE) for the full license text and upstream attribution notice. Third-party open-source components bundled with the portable desktop package are listed in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
