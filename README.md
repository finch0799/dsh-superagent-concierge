# dsh-superagent-concierge

**语言 / Language：** **简体中文** | [English](README.en.md)

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

## 给普通用户：5 分钟上手（绿色免安装桌面版）

不需要懂代码、不需要安装 Node 或任何环境，下载解压后双击即可使用：

1. **下载并解压**：下载 `Superagent-Studio-win-x64-portable.zip`（Linux 用 `.tar.gz`），**先把整个压缩包解压到一个普通文件夹**（例如 `D:\Superagent-Studio`），不要在压缩包里直接双击运行。
2. **双击启动**：打开解压后的文件夹，双击 `superagent-studio.exe`（Linux 为 `superagent-studio`）。如果 Windows 提示「已保护你的电脑」，点「更多信息 → 仍要运行」。
3. **跟着 3 步新手引导走**：第一次打开会看到「这是什么 → 3 步怎么用 → 立即开始」的简要引导。
4. **接入 AI 模型**：点「去配置 AI 模型」，推荐选择 DeepSeek（新手推荐）——按界面里的「3 步拿 Key」指引，到官网注册并复制 API Key，粘贴后点「测试并保存」即可开始对话。
5. **开始使用**：在输入框用大白话提需求（写方案、做 PPT、总结文档、整理资料），生成的文档可在右侧直接预览；改错的文件可以「查看改动 / 一键撤回」。

更详细的小白图文说明（解压、SmartScreen、拿 Key、备份、更新、常见问题）见 **[小白使用说明](docs/013-beginner-guide.md)**；随压缩包附带的纯文本速查版见 **[desktop/使用说明.txt](desktop/使用说明.txt)**。

> 数据安全提醒：你的对话、记忆、知识库和设置都保存在解压目录的 `data/` 文件夹里；API Key 以明文保存在 `data/studio.env`。**换电脑请复制整个 `data/` 文件夹，切勿把 `data/` 或 `studio.env` 发给别人。**

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of our team's day-to-day development work, with much of the engineering done by coding agents. Treat it as research code, not production-ready software. It may still contain bugs, and its coding style and engineering practices may be inconsistent. Review and adapt it before using it in your own environment.
>
> This is a fork of the upstream `dsh-superagent` bundle: it replaces the GitHub entry with a chat one, described in **What this fork adds** below. Everything upstream documents about the design still applies.
>
> We have adapted it for publication, so it is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in the article are directions for future development and are not implemented in this prototype.

dsh-superagent is a proactive coding agent for one GitHub repository, packaged as a bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/). It listens to GitHub and, optionally, Feishu. When someone allowed asks the agent for work, it opens a work item, works on it in its own agent session and directory, and answers in the original conversation, for example with a pull request. A web panel shows what needs a person.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

## What this fork adds

This branch replaces the GitHub entry with a **chat** one: a WeChat-shaped page (workspaces, members, messages and task cards) where one sentence dispatches work, and each worker reports back under its own role name. Every ticket can get its own git worktree of the workspace repository, so parallel tickets never touch the same tree, and the panel merges, discards or cleans that worktree when a person accepts the result. [docs/009-concierge.md](docs/009-concierge.md) lists the files, the upstream changes and how to reproduce it on another machine.

- **内置零配置免费联网搜索（`superagent-web-search`）**：主 Session 与执行器开箱即用，无需额外搜索 API Key，自动按 `Bing → Exa → DuckDuckGo` 顺序回退并内置冷却探测、响应体大小上限与回环/内网 SSRF 拦截；若已配置自定义搜索 Provider 则自动让位。如需彻底关闭外网检索以保护隐私，可在环境变量或 `data/studio.env` 中设置 `DSH_WEB_SEARCH_PROVIDER=off`（亦支持 `none` / `disabled`）。

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## Documentation

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source
- [009 Concierge](docs/009-concierge.md): a chat entry instead of GitHub, with the panel that drives it
- [010 Windows](docs/010-windows.md): what actually runs on a bare Windows Server, measured
- [011 Business testing](docs/011-business-testing.md): layered business regression and before/after baseline diffs for upgrades (Chinese)
- [012 UX roadmap](docs/012-ux-roadmap.md): staged beginner-friendliness work on the Concierge page (Chinese)
- [013 Beginner guide](docs/013-beginner-guide.md): step-by-step illustrated guide for desktop portable users (Chinese)

Design records that are not part of the numbered series live in [docs/plans](docs/plans/README.md).

## Desktop app

[desktop/](desktop/README.md) wraps the bundle in a portable Tauri window that carries its own Node and DSH host.
`pnpm desktop:portable` assembles it locally; `.github/workflows/release-desktop.yml` builds it on a `v*` tag.

## Development

`pnpm check` runs the typecheck, the tests and the build.

The suites that drive a POSIX shell, `tmux` or a Python service (`scripts/dsh-superagent`) skip themselves on Windows,
where those programs do not exist; everything else runs on both platforms. Run the whole suite on Linux before shipping
(`scripts/deploy-vm.sh` builds and restarts the service but deliberately runs no tests).

## License

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) (`LicenseRef-MITNC-1.0`) © 2026 finch0799.

This project is a fork of the upstream `dsh-superagent` by DeepSeek Harness Team, originally licensed under
the MIT License; see [LICENSE](LICENSE) for the full license text and upstream attribution notice.
Third-party open-source components bundled with the desktop portable package are listed in
[THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
