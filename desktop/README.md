# Superagent Studio Desktop（Windows & Linux 绿色免安装版）

基于 **Rust + Tauri v2** 的跨平台绿色免安装桌面端——**不需要运行安装向导、不写注册表、不依赖全局 Node**：

```text
Superagent-Studio-win-x64/          # （Linux 为 Superagent-Studio-linux-x64/）
├── superagent-studio.exe           # 双击直接运行（Linux 为 ./superagent-studio）
├── portable.flag                   # 启用绿色便携模式：所有数据固定存在同级 data/
├── LICENSE                         # MITNC-1.0 许可证与上游归属声明
├── THIRD_PARTY_NOTICES.txt         # 内置第三方开源组件声明
├── 使用说明.txt                     # 纯文本速查版使用说明
├── 详细使用说明.md                  # 带真机截图的新手使用说明
├── images/beginner-guide/          # 详细使用说明引用的界面截图
├── data/                           # 聊天记录、记忆、提示词、工作履历、studio.env、SQLite 都在这
└── runtime/
    ├── node.exe                    # 内置便携 Node 24（自带 node:sqlite，零 C++ 依赖）
    ├── boot.mjs                    # 跨平台进程启动器（DSH_HOME 彻底隔离，不与本机 dsh 冲突）
    ├── bundle/                     # dsh-superagent-concierge 完整构建产物
    └── dsh/                        # 内置 MIT 协议 @deepseek-ai/dsh 宿主（零外部依赖）
```

## 特性亮点

- **真正绿色免安装、零外部依赖、零冲突**：
  - 不需要用户电脑预装 Node、pnpm 或 `dsh`；
  - 即使机器上原本已经装了 `dsh` 并在运行，绿色版通过独立 `DSH_HOME=<解压目录>/data/dsh` + 内置 `PATH` 隔离 + `--no-open` + 自动避让端口（3082 被占自动顺延 3083+），**两者互不干扰、可同时运行**；
  - 移动文件夹即可带走全部数据（首次移动自动重绑 plugin 路径），删除文件夹即彻底卸载。
- **Windows 优化**：内置 `CREATE_NO_WINDOW` 无黑框静默拉起引擎；支持单实例保护；关窗默认智能判断（有定时任务/订阅源时最小化到系统托盘继续运行，否则直接优雅退出，亦可在设置中固定行为）。
- **Linux 桌面 & 服务器双通吃**：
  - 启动时自动设置 `WEBKIT_DISABLE_DMABUF_RENDERER=1`，规避 NVIDIA / Wayland 下 WebKitGTK 黑屏问题；
  - 检测到无图形界面（无 `DISPLAY` / `WAYLAND_DISPLAY`）或传入 `--headless` 时，自动跳过建窗以纯后台服务运行并输出访问地址；
  - GNOME 等默认无托盘的桌面环境关窗直接优雅退出，不会找不到窗口。
- **开箱即用**：首次启动在「系统设置 → 模型与成员」图形化填写 API Key 与接口地址即可使用。

## 本地打包命令

前置依赖：
- Node.js `>= 24.9.0` & `pnpm`
- Rust stable（[rustup.rs](https://rustup.rs/)）
- Linux 额外系统开发库：`sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev`

```bash
# 1. 编译 Rust Tauri v2 桌面二进制（纯便携二进制，不生成安装向导）
cd desktop/src-tauri && cargo build --release && cd ../..

# 2. 一键组装绿色便携目录（自动拷贝二进制 + node + bundle + 创建 portable.flag & data/）
pnpm desktop:portable

# 若希望一并打入已安装的 DSH 宿主目录，追加 --dsh-dir：
# node desktop/scripts/pack-runtime.mjs --portable-out desktop/dist/Superagent-Studio --dsh-dir /path/to/dsh
```

## GitHub Actions 双平台自动出包

推送 `v*` 标签（或在 Actions 页面手动点击运行 `Build Portable Desktop (Windows & Linux)`）会自动并行构建并产出：
- `Superagent-Studio-win-x64-portable.zip`（Windows 绿色免安装版）
- `Superagent-Studio-linux-x64-portable.tar.gz`（Linux 绿色免安装版）
