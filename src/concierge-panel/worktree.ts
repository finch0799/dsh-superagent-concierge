/** Per-ticket git worktree prepare scripts, integration (merge/discard/clean), PR creation, and rollback route. */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { inFlight } from '../concierge-archive.ts'
import { ticketStage } from '../core/stage.ts'
import type { PanelContext } from './context.ts'
import { guard, json, send } from './http.ts'
import { PREPARE_NODE_SCRIPT, PREPARE_SCRIPT } from './prepare-scripts.ts'
import type { VerifyApi } from './verify.ts'

export function registerWorktree(panel: PanelContext, verify: VerifyApi) {
  const {
    ctx, orchestrator, store, stateDir, bumpStateRev,
    writeTextAtomic, readStore, appendReply, candidateDirs, isRepo,
  } = panel
  const {
    inspect, readRollback, saveRollback, planOrExecuteNonGitRollback,
    readVerify, verifyTicket,
  } = verify

  /** Installs the prepare command (with this deployment's state path baked in) and returns its path. */
  const installPrepare = (): string => {
    const dir = join(stateDir, 'concierge-bin')
    mkdirSync(dir, { recursive: true })
    if (process.platform === 'win32') {
      const file = join(dir, 'prepare.mjs')
      const body = PREPARE_NODE_SCRIPT.replace('@STATE_JSON@', JSON.stringify(stateDir))
      if (!existsSync(file) || readFileSync(file, 'utf8') !== body) {
        writeFileSync(file, body, 'utf8')
      }
      return file
    }
    const file = join(dir, 'prepare.sh')
    const body = PREPARE_SCRIPT.replaceAll('@STATE@', stateDir)
    if (!existsSync(file) || readFileSync(file, 'utf8') !== body) {
      writeFileSync(file, body, { mode: 0o755 })
    }
    return file
  }

  /** Turns the worktree prepare command on or off in the Execution settings, so the panel needs nobody else to do it. */
  const togglePrepare = async (on: boolean): Promise<unknown> => {
    const settings = (ctx.orchestrator as unknown as {
      settings?: {
        block?: (name: string) => { revision: number; value: Record<string, unknown> }
        save?: (block: string, value: unknown, revision: number, origin: string) => Promise<unknown>
      }
    }).settings
    if (!settings?.block || !settings.save) throw new Error('这个版本没有暴露设置接口，无法自动启用')
    const script = installPrepare()
    const block = settings.block('executor')
    const cmd = process.platform === 'win32' ? `"${process.execPath}" "${script}"` : `sh ${script}`
    const value = { ...block.value, prepare: on ? cmd : '' }
    const saved = await settings.save('executor', value, block.revision, 'panel')
    return { enabled: on, prepare: value.prepare, saved }
  }

  /** What a follow-up needs to know about the ticket it continues: the original request, what was done, and where.
   *  The Executor is one-shot, so this prefix IS its memory of the earlier round. */
  const continuation = (ticketId: string): string => {
    const all = store.tickets.list()
    const ticket = all.find(t => t.id === ticketId)
    if (!ticket) return ''
    // 沿「追问」往上找祖先：只带最亲近的 2 轮原文，再往上的只留标题。
    // 不这么截，连续追问 5 次就会把整条链塞进一次派活里（Gemini：>3 轮或 >4000 字就冻结成摘要）。
    const parentOf = (t: typeof ticket): typeof ticket | undefined => {
      const key = /^【追问任务 (.+?)】/.exec(t.title ?? '')?.[1]
      if (!key) return undefined
      return all.find(other => other.id === key || other.title === key)
    }
    const chain: typeof all = []
    const seen = new Set<string>([ticket.id])
    let cursor = ticket
    while (chain.length < 2) {
      const parent = parentOf(cursor)
      if (!parent || seen.has(parent.id)) break
      seen.add(parent.id)
      chain.push(parent)
      cursor = parent
    }
    // 更早的祖先只报标题，用来防止"指代丢失"
    const older: string[] = []
    let walker: typeof ticket | undefined = chain.at(-1)
    while (walker && older.length < 6) {
      const parent = parentOf(walker)
      if (!parent || seen.has(parent.id)) break
      seen.add(parent.id)
      older.push(String(parent.title ?? '').replace(/^【追问任务 [^】]+】\s*/, '').slice(0, 60))
      walker = parent
    }
    const dir = candidateDirs(ticket).find(d => { try { return execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: d, encoding: 'utf8', stdio: ['ignore','pipe','ignore'], timeout: 4000, windowsHide: true }).trim() === 'true' } catch { return false } })
    const rounds = chain.map((node, index) => {
      const reports = node.assignments.map(a => a.report?.summary).filter(Boolean) as string[]
      const last = (reports.at(-1) ?? '').replace(/\s+/g, ' ')
      return [`第 ${chain.length - index} 轮的任务：${String(node.title ?? '').slice(0, 120)}`,
        ...last ? [`第 ${chain.length - index} 轮的报告：${last.slice(0, 320)}`] : []].join('\n')
    })
    const lines = [
      '这是对上一轮任务的继续，不是新任务。',
      ...rounds,
      ...(older.length ? [`更早还有 ${older.length} 轮，只记标题：${older.reverse().join(' → ')}`] : []),
      ...(dir ? ['实际改动的目录：' + dir] : []),
      '请在此基础上继续，不要重做已完成的部分。',
    ]
    // 兜底：拼起来超过 4000 字就把每一轮的原文再砍一半，宁可少给也不炸上下文
    let text = lines.join('\n')
    if (text.length > 4000) text = text.replace(/^(第 \d 轮的报告：).{0,320}$/gm, hit => hit.slice(0, 160))
    return text.slice(0, 4000)
  }

  /** Every worktree this deployment created under the ticket root, with its branch and whether it has uncommitted work. */
  const worktrees = (): unknown[] => {
    const root = join(stateDir, '..', 'work')
    const git = (cwd: string, args: string[]): string => {
      try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 6000, windowsHide: true }).trim() } catch { return '' }
    }
    const out: unknown[] = []
    const seen = new Set<string>()
    for (const ticket of store.tickets.list()) {
      for (const dir of candidateDirs(ticket)) {
        if (seen.has(dir)) continue
        if (git(dir, ['rev-parse', '--is-inside-work-tree']) !== 'true') continue
        seen.add(dir)
        const status = git(dir, ['status', '--porcelain'])
        out.push({
          ticket: ticket.id, title: ticket.title, directory: dir,
          branch: git(dir, ['branch', '--show-current']),
          commits: git(dir, ['log', '--oneline', '-1']),
          dirty: status.length > 0,
          dirtyFiles: status ? status.split('\n').filter(Boolean).length : 0,
          stage: ticketStage(ticket).stage,
        })
      }
    }
    return out
  }

  /** Merges a ticket's branch into the workspace's current branch, or discards the work. */
  const integrate = (ticketId: string, action: 'merge' | 'merge-push' | 'discard' | 'clean', force = false): unknown => {
    const ticket = store.tickets.list().find(t => t.id === ticketId)
    if (!ticket) throw new Error('任务不存在')
    const git = (cwd: string, args: string[]): string => execFileSync('git', args, {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, windowsHide: true,
    }).trim()
    const dir = candidateDirs(ticket).find(d => {
      try { return git(d, ['rev-parse', '--is-inside-work-tree']) === 'true' } catch { return false }
    })
    if (!dir) throw new Error('这个任务没有 git 工作目录')
    const branch = git(dir, ['branch', '--show-current'])
    // 合并前先看回归：没过就不许合，除非人明确要硬合。这是"改完不炸"那道闸。
    if (action === 'merge' || action === 'merge-push') {
      const record = readVerify(ticketId)
      if (record && !record.ok && !force) {
        throw new Error(`最小回归没过（${record.note}）——先修，或者确认要带着问题硬合`)
      }
    }

    if (action === 'clean') {
      // Drop the worktree but keep the branch, so nothing is lost.
      // Use --git-common-dir (worktrees), NOT --show-superproject-working-tree (submodules, which is empty for worktrees).
      const common = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
      const mainRoot = common ? dirname(common) : ''
      if (!mainRoot || resolve(mainRoot) === resolve(dir)) throw new Error('这个目录不是 worktree，无法清理')
      git(mainRoot, ['worktree', 'remove', '--force', dir])
      return { cleaned: true, directory: dir, branch }
    }
    if (action === 'discard') {
      git(dir, ['reset', '--hard', 'HEAD'])
      git(dir, ['clean', '-fd'])
      return { discarded: true, directory: dir, branch }
    }
    // Merge into the repository's base branch. Prefer origin/HEAD when a remote names one; otherwise take
    // the first of master / main / trunk that exists, and fall back to the branch itself.
    const exists = (ref: string): boolean => {
      try { execFileSync('git', ['show-ref', '--verify', '--quiet', ref], { cwd: dir, stdio: 'ignore', timeout: 5000, windowsHide: true }); return true } catch { return false }
    }
    let base = ''
    try {
      base = execFileSync('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: dir, encoding: 'utf8', stdio: ['ignore','pipe','ignore'], timeout: 5000, windowsHide: true })
        .trim().replace(/^origin\//, '')
    } catch { base = '' }
    if (!base || !exists('refs/heads/' + base)) {
      base = ['master', 'main', 'trunk'].find(name => exists('refs/heads/' + name)) ?? ''
    }
    if (!base) throw new Error('这个仓库没有 master/main/trunk 分支，无法自动合并；请手动处理')
    if (base === branch) throw new Error('这张票就干在主分支（' + base + '）上，没有单独的分支可合并')
    // 合并必须在"主仓库"里做：任务目录是它的 worktree，在里面 merge 自己的分支等于原地打转。
    const common = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    const mainRoot = common ? dirname(common) : dir
    const head = git(mainRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])
    if (head !== base) throw new Error(`主仓库现在检出的是 ${head || '未知分支'}，要合并 ${branch} 请先切回 ${base}`)
    // 合并前检查主仓库工作树是否干净：脏工作树下合并或推送失败回滚（reset --hard）会误删人工未提交的改动。
    if (git(mainRoot, ['status', '--porcelain'])) {
      throw new Error('主仓库有未提交的改动，请先提交或暂存后再合并')
    }
    const before = git(mainRoot, ['rev-parse', base])
    const branchHead = git(mainRoot, ['rev-parse', branch])
    // 面板进程没有执行器的 GIT_AUTHOR_* 环境变量，直接 merge 会报"提交者身份未知"。
    // 用这条分支上最后一个提交的作者来署名合并提交，历史才对得上。
    const identity: string[] = (() => {
      try {
        const raw = execFileSync('git', ['log', '-1', '--format=%an%x00%ae', branch],
          { cwd: mainRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true })
        const [name, email] = raw.split('\u0000')
        if (name?.trim() && email?.trim()) return ['-c', `user.name=${name.trim()}`, '-c', `user.email=${email.trim()}`]
      } catch { /* fall through to a default identity */ }
      return ['-c', 'user.name=dsh-superagent', '-c', 'user.email=agent@localhost']
    })()
    const merged = git(mainRoot, [...identity, 'merge', '--no-ff', '-m', '合并任务：' + ticket.title.slice(0, 60), branch])
    const result: Record<string, unknown> = { merged: true, into: base, branch, at: mainRoot, baseBefore: before.slice(0, 7), branchHead: branchHead.slice(0, 7), output: merged.slice(0, 400) }
    // 合并并推送：合并只在本地，推是另一件事——失败也要把"合并已经成功"说清楚，别让人以为白干。
    if (action === 'merge-push') {
      const url = (() => { try { return git(mainRoot, ['remote', 'get-url', 'origin']) } catch { return '' } })()
      if (!url) throw new Error(`已经合并到 ${base}（本地），但这个仓库没有 origin，推不出去`)
      const match = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url)
      if (!match) throw new Error(`已经合并到 ${base}（本地），但 origin 不是 https 形式，推不了：${url}`)
      const host = match[1]!
      const owner = match[2]!
      const provider = /gitee/.test(host) ? 'gitee' as const : /github/.test(host) ? 'github' as const : ''
      const token = provider ? readGitToken(provider) : ''
      if (!token) throw new Error(`已经合并到 ${base}（本地），但没有配置 ${provider || host} 的 token，推不出去`)
      try {
        gitPush(mainRoot, base, owner, token)
      } catch (pushError) {
        // 推不上去就把本地这一次合并撤销：否则后续票会从"未推送的 main"切工作树，
        // 脏提交一层层滚下去，最后变成连环冲突（Gemini 指出的反噬点）。
        let rolledBack = false
        try { git(mainRoot, ['reset', '--hard', before]); rolledBack = true } catch { /* 回滚也失败了就如实说 */ }
        const detail = pushError instanceof Error ? pushError.message : String(pushError)
        throw new Error(`推送失败（${detail.slice(0, 200)}）。` +
          (rolledBack
            ? `本地合并已回滚到 ${before.slice(0, 7)}，任务分支 ${branch} 上的提交都在，修好再点一次即可。`
            : `本地合并也回滚失败了，main 现在是"已合并但没推"的状态，需要人工处理。`))
      }
      result.pushed = base
      result.pushedTo = url
    }
    return result
  }

  // ── worktree 管理（合回 / 丢弃 / 清理）──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/worktrees',
    handler: async (req, res) => {
      if (req.method === 'GET') { if (!guard(req, res, false)) return; json(res, { worktrees: worktrees() }); return }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as { ticket?: unknown; action?: unknown; force?: unknown }
        const kind = body.action === 'merge' || body.action === 'merge-push' || body.action === 'discard' || body.action === 'clean' ? body.action : 'merge'
        const id = String(body.ticket ?? '')
        // 合并没有回归记录就先跑一次（若已有在途验证则等待它完成）：不能靠"没跑过"或并发竞态绕过那道闸。
        if ((kind === 'merge' || kind === 'merge-push') && !readVerify(id)) {
          const ticket = store.tickets.list().find(item => item.id === id)
          if (ticket) await verifyTicket(ticket)
        }
        return integrate(id, kind, body.force === true)
      })
    },
  }), 'concierge: worktrees')

  /** 推代码要用凭据，但**不能放进 argv**：git 报错会把命令行原样带出来，token 就进日志了。
   *  改用 GIT_ASKPASS + 环境变量，命令行里干干净净。 */
  const gitPush = (cwd: string, branch: string, owner: string, token: string): void => {
    const isWin = process.platform === 'win32'
    const askpass = join(stateDir, isWin ? 'concierge-askpass.cmd' : 'concierge-askpass.sh')
    try {
      if (isWin) {
        writeTextAtomic(askpass, '@echo off\r\necho %~1 | findstr /I "sername" >nul && (echo %CI_GIT_USER%) || (echo %CI_GIT_TOKEN%)\r\n')
      } else {
        writeTextAtomic(askpass, '#!/bin/sh\ncase "$1" in *sername*) echo "$CI_GIT_USER" ;; *) echo "$CI_GIT_TOKEN" ;; esac\n', 0o700)
      }
    } catch { /* 写不了就走普通 push，让它失败得明白 */ }
    execFileSync('git', ['push', 'origin', branch], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, windowsHide: true,
      env: { ...process.env, GIT_ASKPASS: askpass, GIT_TERMINAL_PROMPT: '0', CI_GIT_USER: owner, CI_GIT_TOKEN: token },
    })
  }
  /** 托管平台的 token 存这里（0600）：只给"推分支 + 提 PR"用，不进任何 git config。 */
  const gitTokenFile = (): string => join(stateDir, 'concierge-git.json')
  const readGitToken = (provider: 'gitee' | 'github'): string => {
    try {
      const raw = JSON.parse(readFileSync(gitTokenFile(), 'utf8')) as { tokens?: Record<string, string> }
      return String(raw.tokens?.[provider] ?? '')
    } catch { return '' }
  }
  // ── 票的分支清理：合并完不删分支，工作树越攒越多，最后没人敢动 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/branches',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async body => {
        const action = String((body as { action?: unknown } | undefined)?.action ?? 'list')
        const extra = String((body as { dir?: unknown } | undefined)?.dir ?? '')
        const repos = new Set<string>([extra])
        try {
          for (const name of readdirSync(join(homedir(), 'repo'))) {
            const dir = join(homedir(), 'repo', name)
            if (existsSync(join(dir, '.git'))) repos.add(dir)
          }
        } catch { /* 没有 repo 目录就算了 */ }
        try {
          for (const workspace of readStore().workspaces) {
            if (workspace.dir && existsSync(join(workspace.dir, '.git'))) repos.add(workspace.dir)
          }
        } catch { /* 读不到 store 就只清 repo 下的 */ }
        const git = (cwd: string, args: string[]): string => execFileSync('git', args, {
          cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000, windowsHide: true }).trim()
        const result: { dir: string; base: string; tickets: number; merged: number; removed?: string[] }[] = []
        for (const dir of [...repos].filter(Boolean)) {
          try {
            const base = ['master', 'main', 'trunk'].find(name => {
              try { git(dir, ['show-ref', '--verify', '--quiet', 'refs/heads/' + name]); return true } catch { return false }
            })
            if (!base) continue
            const all = git(dir, ['branch', '--format=%(refname:short)']).split('\n').filter(name => name.startsWith('ticket/'))
            let mergedList: string[] = []
            try { mergedList = git(dir, ['branch', '--merged', base, '--format=%(refname:short)']).split('\n').filter(name => name.startsWith('ticket/')) } catch { mergedList = [] }
            if (action === 'prune') {
              const removed: string[] = []
              for (const name of mergedList) {
                try { git(dir, ['branch', '-d', name]); removed.push(name) } catch { /* 有工作树占用就跳过 */ }
              }
              result.push({ dir, base, tickets: all.length, merged: mergedList.length, removed })
            } else {
              result.push({ dir, base, tickets: all.length, merged: mergedList.length })
            }
          } catch { /* 单个仓库出错不影响别的 */ }
        }
        return { repos: result }
      })
    },
  }), 'concierge: branches')
  // ── 推送分支并提 PR：默认的交付方式应该是"交给人看"，而不是直接合主分支 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/pr',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async body => {
        const { ticket: rawTicket } = (body ?? {}) as { ticket?: unknown }
        const id = String(rawTicket ?? '')
        const ticket = store.tickets.list().find(item => item.id === id)
        if (!ticket) throw new Error('任务不存在')
        const dir = candidateDirs(ticket).find(d => {
          try { return execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: d, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000, windowsHide: true }).trim() === 'true' } catch { return false }
        })
        if (!dir) throw new Error('这个任务没有 git 工作目录')
        const git = (cwd: string, args: string[]): string => execFileSync('git', args, {
          cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, windowsHide: true }).trim()
        const branch = git(dir, ['branch', '--show-current'])
        if (!branch || branch === 'HEAD') throw new Error('这个任务目录不在任何分支上')
        const url = git(dir, ['remote', 'get-url', 'origin'])
        const match = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url)
        if (!match) throw new Error(`origin 不是 https 形式，没法用 API 提 PR：${url}`)
        const host = match[1]!
        const owner = match[2]!
        const repo = match[3]!
        const provider = /gitee/.test(host) ? 'gitee' as const : /github/.test(host) ? 'github' as const : ''
        if (!provider) throw new Error(`不认识的托管平台：${host}`)
        const token = readGitToken(provider)
        if (!token) throw new Error(`没有配置 ${provider} 的 token（写进 ${gitTokenFile()} 的 tokens.${provider}）`)
        void owner
        const base = (() => {
          try { return git(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).replace(/^origin\//, '') } catch { return '' }
        })() || ['main', 'master', 'trunk'].find(name => {
          try { git(dir, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${name}`]); return true } catch { return false }
        }) || 'main'
        // 推分支：用一次性的 Authorization 头，不把 token 写进任何 config
        gitPush(dir, `${branch}:${branch}`, owner, token)
        const report = (ticket.assignments.map(item => item.report?.summary).filter(Boolean) as string[]).at(-1) ?? ''
        const record = readVerify(id)
        const verifyLine = record ? `最小回归：${record.ok ? '通过' : '未通过'}（${record.note ?? ''}）` : '最小回归：还没跑'
        const title = String(ticket.title ?? '').slice(0, 100)
        const text = [report ? report.slice(0, 3000) : '（这个任务没有写报告）', '', '---', verifyLine,
          `任务号：${id}`, '由 Concierge 自动整理，人工确认后再合并。'].join('\n')
        const endpoint = provider === 'gitee'
          ? `https://${host}/api/v5/repos/${owner}/${repo}/pulls`
          : `https://api.github.com/repos/${owner}/${repo}/pulls`
        const payload = provider === 'gitee'
          ? { access_token: token, title, head: branch, base, body: text }
          : { title, head: branch, base, body: text }
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json',
            ...provider === 'github' ? { authorization: `Bearer ${token}`, 'user-agent': 'concierge' } : {} },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(30_000),
        })
        const data = await response.json().catch(() => ({})) as { html_url?: string; url?: string; message?: string; error?: string }
        if (!response.ok) throw new Error(`提 PR 失败（HTTP ${response.status}）：${data.message ?? data.error ?? JSON.stringify(data).slice(0, 200)}`)
        const link = data.html_url ?? data.url ?? ''
        const address = (ticket.channels?.[0]?.address ?? {}) as Record<string, string>
        if (address.thread && address.conversation) {
          try {
            appendReply({
              id: `pr-${Date.now().toString(36)}`, conversation: address.conversation, thread: address.thread,
              kind: 'reply', ticket: null,
              text: `已提 PR（${branch} → ${base}）：${link}`, at: new Date().toISOString(),
            }, address.conversation)
          } catch { /* 贴不回去也不影响 PR 已经建好 */ }
        }
        return { pushed: branch, base, provider, url: link }
      })
    },
  }), 'concierge: pr')

  // ── 一键撤回任务文件改动（Git worktree 走 discard；非 Git 目录通过 dsh-workspace-changes 反向补丁安全还原）──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/rollback',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as { ticket?: unknown; dryRun?: unknown }
        const id = String(body.ticket ?? '').trim()
        const dryRun = body.dryRun === true
        const ticket = store.tickets.list().find(t => t.id === id)
        if (!ticket) throw new Error('任务不存在')
        const active = orchestrator.inFlight?.() ?? inFlight(store.tickets.list())
        if (active.some(t => t.id === ticket.id)) {
          throw new Error('任务仍在执行中，请先等待完成或停止后再撤回改动')
        }
        const prevRb = readRollback(ticket.id)
        if (prevRb) throw new Error('该任务的文件改动已撤回过，无需重复操作')
        const dir = ticket.execution?.directory ?? ''
        if (!dir || !existsSync(dir)) throw new Error('任务工作目录不存在')
        if (isRepo(dir)) {
          const info = await inspect(ticket) as { changes?: { path: string }[]; commits?: string[]; merged?: boolean; error?: string }
          if (info.error) throw new Error(info.error)
          const files = (info.changes ?? []).map(c => c.path)
          const hasCommits = Boolean((info.commits ?? []).length && !info.merged)
          if (!files.length && !hasCommits) throw new Error('该任务没有待撤回的代码改动')
          if (dryRun) {
            return {
              ok: true, dryRun: true, git: true, ticket: ticket.id,
              restored: files, deleted: [], skipped: [], commitsCount: hasCommits ? (info.commits ?? []).length : 0,
            }
          }
          const out = integrate(ticket.id, 'discard', true)
          saveRollback({ ticket: ticket.id, at: new Date().toISOString(), git: true, restored: files, deleted: [] })
          bumpStateRev()
          return { ok: true, dryRun: false, git: true, ticket: ticket.id, restored: files, deleted: [], skipped: [], integrate: out }
        }
        return await planOrExecuteNonGitRollback(ticket, dir, dryRun)
      })
    },
  }), 'concierge: rollback')

  // ── 执行器准备脚本 ──
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/concierge/prepare',
    handler: async (req, res) => {
      if (req.method === 'GET') {
        if (!guard(req, res, false)) return
        const file = join(stateDir, 'concierge-bin', process.platform === 'win32' ? 'prepare.mjs' : 'prepare.sh')
        json(res, { file, installed: existsSync(file), workspaceFile: join(stateDir, 'concierge-active-workspace') })
        return
      }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      await send(req, res, async raw => {
        const body = (raw && typeof raw === 'object' ? raw : {}) as { action?: unknown }
        const action = String(body.action ?? '')
        if (action === 'enable' || action === 'disable') return await togglePrepare(action === 'enable')
        const file = installPrepare()
        return { file, installed: existsSync(file), action: action || null }
      })
    },
  }), 'concierge: prepare')

  return { installPrepare, togglePrepare, continuation, worktrees, integrate }
}

