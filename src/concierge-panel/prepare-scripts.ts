/** Per-ticket git worktree prepare script templates (POSIX sh and cross-platform Node.js). */

/** The prepare command: a per-ticket git worktree of the workspace repository, so tickets never collide. */
export const PREPARE_SCRIPT = `#!/bin/sh
# 由 Concierge 面板安装：每张票在自己的目录里检出工作区仓库的 worktree，互不改同一个工作树。
set -eu
target="\${DSH_SUPERAGENT_DIR:-}"
ticket="\${DSH_SUPERAGENT_TICKET:-}"
name="\${DSH_SUPERAGENT_NAME:-}"
[ -n "$target" ] || { echo "prepare: 没有工单目录" >&2; exit 2; }
[ -n "$ticket" ] || { echo "prepare: 没有工单 id" >&2; exit 2; }
# 优先读取每张票自带的 DSH_SUPERAGENT_WORKSPACE（零竞态），旧工单兜底读历史标记文件。
workspace="\${DSH_SUPERAGENT_WORKSPACE:-}"
if [ -z "$workspace" ] && [ -f "@STATE@/concierge-active-workspace" ]; then
  workspace="$(cat "@STATE@/concierge-active-workspace" 2>/dev/null || true)"
  rm -f "@STATE@/concierge-active-workspace" 2>/dev/null || true
fi
[ -n "$workspace" ] || { echo "prepare: 没有工作区，工单用自己的空目录" >&2; exit 0; }
[ -d "$workspace" ] || { echo "prepare: 工作区不存在：$workspace" >&2; exit 0; }
git -C "$workspace" rev-parse --is-inside-work-tree >/dev/null 2>&1 || {
  echo "prepare: $workspace 不是 git 仓库，工单用自己的空目录" >&2
  exit 0
}
# 上一个同 id 的残留（重跑）先清掉，否则 worktree add 拒绝建在已存在的目录上
if [ -e "$target" ]; then
  if [ -z "$(ls -A "$target" 2>/dev/null)" ]; then rmdir "$target" 2>/dev/null || true; fi
fi
# 这些仓库多半没有远端：派票前给主仓库打一份整库 bundle 快照。
# 就算执行器把 .git 删了，也能从这一个文件完整恢复。原子写：先写 .tmp 再 mv。
if [ "\${CONCIERGE_NO_BACKUP:-0}" != "1" ]; then
  backup_dir="@STATE@/backups"
  mkdir -p "$backup_dir" 2>/dev/null || true
  backup="$backup_dir/$(basename "$workspace")-latest.bundle"
  if git -C "$workspace" bundle create "$backup.tmp" --all >/dev/null 2>&1; then
    mv -f "$backup.tmp" "$backup"
    # bundle 只装已提交的东西：把未提交的改动和未跟踪文件也钉一份，否则 reset --hard 就真没了。
    patch="$backup_dir/$(basename "$workspace")-dirty.patch"
    git -C "$workspace" diff HEAD > "$patch.tmp" 2>/dev/null || true
    git -C "$workspace" status --porcelain | grep '^??' >> "$patch.tmp" 2>/dev/null || true
    mv -f "$patch.tmp" "$patch" 2>/dev/null || true
    echo "prepare: 已备份主仓库到 $backup（未提交改动在 $(basename "$patch")）" >&2
  else
    rm -f "$backup.tmp" 2>/dev/null || true
    echo "prepare: 备份失败，不影响这张票" >&2
  fi
fi
git -C "$workspace" worktree prune >/dev/null 2>&1 || true
git -C "$workspace" worktree remove --force "$target" >/dev/null 2>&1 || true
git -C "$workspace" worktree add --force -B "ticket/$ticket" "$target" HEAD >&2
# 提交身份写进这个 worktree 自己的 config（extensions.worktreeConfig），不动主仓库、不动全局；
# 否则执行器会停在"我是谁"上，实测烧掉过 4 分半。
git -C "$workspace" config extensions.worktreeConfig true >/dev/null 2>&1 || true
git -C "$target" config --worktree user.name "dsh-superagent" >/dev/null 2>&1 || true
git -C "$target" config --worktree user.email "agent@localhost" >/dev/null 2>&1 || true
echo "prepare: worktree $target · 分支 ticket/$ticket · 来自 $workspace · 提交身份已就地配好" >&2
`

/** Cross-platform Node.js prepare script for Windows (no POSIX sh/rm/grep needed; gracefully skips non-git office workspaces). */
export const PREPARE_NODE_SCRIPT = `// 由 Concierge 面板安装（跨平台 Node 版）：每张票在独立目录检出 git worktree；非 git 目录或未装 git 时优雅降级为独立空目录。
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { basename, join } from 'node:path'

const stateDir = @STATE_JSON@
const target = process.env.DSH_SUPERAGENT_DIR || ''
const ticket = process.env.DSH_SUPERAGENT_TICKET || ''
if (!target) { console.error('prepare: 没有工单目录'); process.exit(2) }
if (!ticket) { console.error('prepare: 没有工单 id'); process.exit(2) }

const tokenFile = join(stateDir, 'concierge-active-workspace')
const readToken = () => { try { return existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '' } catch { return '' } }
let workspace = (process.env.DSH_SUPERAGENT_WORKSPACE || '').trim()
if (!workspace && existsSync(tokenFile)) {
  workspace = readToken()
  try { rmSync(tokenFile, { force: true }) } catch {}
}
if (!workspace || !existsSync(workspace)) {
  console.error('prepare: 没有工作区，工单用自己的空目录')
  process.exit(0)
}
const git = (cwd, args, allowFail = true) => {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, windowsHide: true }).trim() }
  catch (e) { if (allowFail) return null; throw e }
}
if (git(workspace, ['rev-parse', '--is-inside-work-tree']) !== 'true') {
  console.error('prepare: 非 git 仓库或未安装 git，工单用自己的空目录')
  process.exit(0)
}
if (!git(workspace, ['rev-parse', '--verify', '--quiet', 'HEAD'])) {
  console.error('prepare: 仓库尚无初始提交，工单用自己的空目录')
  process.exit(0)
}
if (existsSync(target)) {
  try { if (readdirSync(target).length === 0) rmdirSync(target) } catch {}
}
if (process.env.CONCIERGE_NO_BACKUP !== '1') {
  let backupTmp = ''
  let patchTmp = ''
  try {
    const backupDir = join(stateDir, 'backups')
    mkdirSync(backupDir, { recursive: true })
    const wsBase = basename(workspace)
    const tag = process.pid + '-' + ticket.replace(/[^\\w.-]/g, '_')
    const backup = join(backupDir, wsBase + '-latest.bundle')
    backupTmp = backup + '.' + tag + '.tmp'
    if (git(workspace, ['bundle', 'create', backupTmp, '--all']) !== null) {
      renameSync(backupTmp, backup)
      backupTmp = ''
      const diff = git(workspace, ['-c', 'core.quotepath=false', 'diff', 'HEAD']) ?? ''
      const untracked = (git(workspace, ['-c', 'core.quotepath=false', 'status', '--porcelain']) ?? '').split(/\\r?\\n/).filter(l => l.startsWith('??')).join('\\n')
      const patch = join(backupDir, wsBase + '-dirty.patch')
      patchTmp = patch + '.' + tag + '.tmp'
      writeFileSync(patchTmp, diff + (untracked ? '\\n' + untracked + '\\n' : ''), 'utf8')
      renameSync(patchTmp, patch)
      patchTmp = ''
    } else {
      rmSync(backupTmp, { force: true })
      backupTmp = ''
    }
  } catch {
    if (backupTmp) { try { rmSync(backupTmp, { force: true }) } catch {} }
    if (patchTmp) { try { rmSync(patchTmp, { force: true }) } catch {} }
  }
}
git(workspace, ['worktree', 'prune'])
git(workspace, ['worktree', 'remove', '--force', target])
git(workspace, ['worktree', 'add', '--force', '-B', 'ticket/' + ticket, target, 'HEAD'], false)
git(workspace, ['config', 'extensions.worktreeConfig', 'true'])
git(target, ['config', '--worktree', 'user.name', 'dsh-superagent'])
git(target, ['config', '--worktree', 'user.email', 'agent@localhost'])
console.error('prepare: worktree ' + target + ' · 分支 ticket/' + ticket)
`
