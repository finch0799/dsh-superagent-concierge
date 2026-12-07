# 010 在 Windows 上运行：实测边界

目标平台是 Linux（tmux + POSIX shim + python 服务脚本）。这一页不是"Windows 支持说明"，是**实测记录**：在一台干净的 Windows Server 上能走到哪一步、卡在哪、还差什么。部署的完整步骤见 [006 部署](006-deployment.md)。

## 测试环境

| 项 | 值 |
|---|---|
| 机器 | 云电脑，`Windows Server 2022`（10.0.20348.5756） |
| 身份 / 会话 | `nt authority\system`，session 0（没有桌面） |
| Node | v26.13.1（便携版，`C:\ProgramData\dsh-agent\rt\node-v26.13.1-win-x64`） |
| npm / pnpm | npm 11.20.0；pnpm 11.7.0（现场装的） |
| 缺什么 | **没有 git，没有 python**；没有 PowerShell 7，只有系统自带的 5.1 |
| 网络 | 能访问 `registry.npmjs.org` 与 Gitee（都返回 200） |

## 结果

| 步骤 | 结果 |
|---|---|
| `npm install` | ✗ `ERESOLVE`（peer 依赖冲突）—— 这个仓库由 pnpm 管理，lockfile 是 pnpm 的 |
| `npm i -g pnpm@11.7.0` + `pnpm install --frozen-lockfile` | ✓ **50 秒**，`node_modules` 6596 个文件 |
| `pnpm typecheck` | ✓ **16 秒** |
| `pnpm build` | ✓ **4 秒**，21 个产物 / 1204 KB |
| `node -e "import('./lib/index.js')"` | ✓ 导出 27 个符号（`Config`、`Engine`、`apply`、`key` …），模块在 Windows 上能加载 |
| `pnpm exec vitest run` | ✓ 1206 条：**1167 通过、39 跳过、0 失败**（同一套代码在本机跑是 1173 / 33 / 0，差的就是那 6 条 git 用例） |

也就是说：**引擎、构建、测试这一层在 Windows 上是可用的**；不可用的是外面那层"服务壳"。

## 三个坑（都踩过）

1. **npm 装不上**。`peerDependencies` 和 `devDependencies` 的版本交错，npm 7+ 的严格解析会直接 ERESOLVE 退出。要么 `--legacy-peer-deps` 硬装，要么按仓库自己声明的 pnpm 来（推荐：只有 pnpm 才有意义地消费 `pnpm-lock.yaml`）。
2. **SYSTEM 会话的 PATH 里没有 node**。`pnpm typecheck` 这类脚本实际由 `.cmd` 转发，会报 `'node' 不是内部或外部命令`。先把 node 所在目录加进 `PATH`：
   ```powershell
   $env:PATH = "C:\ProgramData\dsh-agent\rt\node-v26.13.1-win-x64;$env:PATH"
   ```
3. **没有 git 的机器会连累一批用例**。8 条"起一个仓库"的用例原本直接 `spawn git ENOENT` 失败。现在 `tests/fixtures/git.ts` 导出 `hasGit`：6 条真正要仓库的用例跳过，2 条只测配置结构的用例把 `beforeEach` 里的 `git init` 变成可缺省，于是照跑。云电脑上最终是 39 条跳过。

## 在 Windows 上不能跑的部分

| 组件 | 原因 |
|---|---|
| `scripts/dsh-superagent`（停/启/状态/守护） | python3 + `ps` + `tmux` + `fcntl`，四样都是 POSIX |
| `worker-bin` 的 shim（`gh`、`lark-cli`、被禁命令） | 生成的是 `#!/bin/sh` 脚本，Windows 没法按名字执行 |
| `scripts/deploy-vm.sh` | bash，且假定目标机用 tmux 管服务 |
| 41 条测试 | 同因：`sh`、`chmod`、`tmux`、python 服务脚本 |

`tests/` 里这些用例用 `skipIf(process.platform === 'win32')` 或 `skipIf(!hasGit)` 标了出来，在 Linux 上照常跑。

## 真要在 Windows 上把它跑起来，还差

1. **一个 Windows 服务壳**：计划任务或 `nssm` 拉起 `dsh --profile superagent`，替代 tmux + `scripts/dsh-superagent`
2. **shim 改写**：`worker-bin` 里的包装脚本生成 `.cmd`（或在受控环境里用 Git Bash 的 `sh`）
3. **DSH 本身**：这个仓库只是一个 DSH bundle；Windows 机器上同样要先装 DeepSeek Harness
4. **桌面会话**：session 0 没有桌面，任何依赖浏览器/窗口的步骤（例如引导登录）都不成立，得在有交互会话的账户下跑

## 复现

```powershell
# 1) 本机打源码包（不含 node_modules 与 .git）
git archive --format=tar.gz -o win-test.tar.gz HEAD

# 2) 传到目标 Windows（9001 是这台云电脑上的命令通道，见 AGENT-README-cloudpc.md）
curl.exe -X POST --data-binary "@win-test.tar.gz" `
  "http://<cloud-pc>:9001/file?path=C%3A%5CProgramData%5Cdsh-agent%5Cwin-test.tar.gz"

# 3) 目标机器上解压、装、跑
tar.exe -xzf C:\ProgramData\dsh-agent\win-test.tar.gz -C C:\ProgramData\dsh-agent\dsh-superagent
$env:PATH = "C:\ProgramData\dsh-agent\rt\node-v26.13.1-win-x64;$env:PATH"
npm i -g pnpm@11.7.0
cd C:\ProgramData\dsh-agent\dsh-superagent
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm exec vitest run
```

一次完整复现大约 **2 分钟**（装依赖 50 秒、测试 53 秒），不需要人工点击。

