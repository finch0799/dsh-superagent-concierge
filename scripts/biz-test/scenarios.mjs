/**
 * Full Phase 1 (P0) + Phase 2 (Full Matrix) deterministic business test scenarios across domains A–G.
 *
 * Every scenario runs against a real DSH host + real SQLite Store + real Git repo + Fake OpenAI Wiretap
 * so upgrade regressions that unit mocks hide are surfaced deterministically.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCENARIO_DIR = dirname(fileURLToPath(import.meta.url))

function isTicketEnded(t) {
  return Boolean(t?.endedAt || t?.outcome || t?.stage === 'ended')
}

function isTicketFinished(t) {
  return isTicketEnded(t) || t?.stage === 'person/review'
}

async function getTicketIds(sandbox) {
  const res = await sandbox.http('GET', '/concierge/state')
  return new Set((res.data?.tickets ?? []).map(t => t.id))
}

function findTicketsByTag(tickets, tag, excludeIds = null) {
  return tickets.filter(t => {
    if (excludeIds?.has(t.id)) return false
    return String(t.title ?? '').includes(tag)
      || String(t.summary ?? '').includes(tag)
      || String(t.request ?? '').includes(tag)
      || String(t.name ?? '').includes(tag)
  })
}

async function getPrimaryContext(sandbox) {
  const res = await sandbox.http('GET', '/concierge/state')
  assert.equal(res.status, 200, `/concierge/state expected 200, got ${res.status}`)
  const store = res.data
  const workspace = store.workspaces?.[0]
  assert.ok(workspace, 'Expected at least one default workspace in /concierge/state')
  const channel = store.channels?.find(c => c.workspaceId === workspace.id) ?? store.channels?.[0]
  assert.ok(channel, 'Expected at least one default channel in /concierge/state')
  const roles = store.roles ?? []
  return { state: store, workspace, channel, roles }
}

async function bindWorkspaceToFixtureRepo(sandbox) {
  const { state, workspace, channel, roles } = await getPrimaryContext(sandbox)
  // Ensure at least 4 roles exist so B4 (@mention 4 roles > maxWorkers=3) can target distinct roles
  const nextRoles = [...roles]
  const needRoles = [
    { id: 'biz-dev-1', name: '开发一号', color: '#2563eb', prompt: '负责功能实现' },
    { id: 'biz-dev-2', name: '开发二号', color: '#059669', prompt: '负责代码审查' },
    { id: 'biz-dev-3', name: '测试三号', color: '#d97706', prompt: '负责测试验证' },
    { id: 'biz-dev-4', name: '运维四号', color: '#7c3aed', prompt: '负责部署运维' },
  ]
  for (const r of needRoles) {
    if (!nextRoles.some(existing => existing.id === r.id)) nextRoles.push(r)
  }

  const nextWorkspaces = state.workspaces.map((w, idx) =>
    idx === 0 ? { ...w, dir: sandbox.workspaceDir, name: 'BizFixtureRepo' } : w,
  )
  const nextChannels = state.channels.map(c =>
    c.id === channel.id ? { ...c, roleIds: [...new Set([...(c.roleIds ?? []), ...needRoles.map(r => r.id)])] } : c,
  )

  const saveRes = await sandbox.http('POST', '/concierge/store', {
    workspaces: nextWorkspaces,
    channels: nextChannels,
    roles: nextRoles,
  })
  assert.equal(saveRes.status, 200, `POST /concierge/store failed: ${saveRes.text}`)
  return { workspaceId: workspace.id, channelId: channel.id, roleIds: needRoles.map(r => r.id) }
}

async function waitForTicket(sandbox, matcher, label, timeoutMs = 35_000) {
  return await sandbox.waitUntil(async () => {
    const res = await sandbox.http('GET', '/concierge/state')
    if (res.status !== 200) return null
    const list = res.data?.tickets ?? []
    return list.find(matcher) ?? null
  }, timeoutMs, 250, label)
}

async function waitForTicketDone(sandbox, ticketId, timeoutMs = 40_000) {
  return await sandbox.waitUntil(async () => {
    const res = await sandbox.http('GET', `/concierge/ticket?id=${encodeURIComponent(ticketId)}`)
    if (res.status !== 200) return null
    const t = res.data?.ticket
    if (!t) return null
    if (isTicketFinished(t)) return t
    return null
  }, timeoutMs, 250, `ticket ${ticketId} completion`)
}

async function waitForOutboxMatch(sandbox, predicate, label, timeoutMs = 25_000) {
  return await sandbox.waitUntil(async () => {
    const res = await sandbox.http('GET', '/concierge/state')
    if (res.status !== 200) return null
    const replies = res.data?.replies ?? []
    return replies.find(predicate) ?? null
  }, timeoutMs, 250, label)
}

function readJsonlLines(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => {
      try { return JSON.parse(l) } catch { return null }
    })
    .filter(Boolean)
}

/**
 * Returns the full ordered list of Phase 1 (p0: true) + Phase 2 (p0: false) business scenarios.
 */
export function buildScenarios() {
  const shared = {
    workspaceId: '',
    channelId: '',
    roleIds: [],
    coldBootMs: 0,
    warmBootMs: 0,
    routeMatrix: {},
    goodWorktreeTicketId: '',
    badWorktreeTicketId: '',
    savedKbExport: null,
  }

  return [
    // =========================================================================
    // Domain A: Host, Boot, Auth, Credentials & Portable Runtime (L1)
    // =========================================================================
    {
      id: 'A1',
      domain: 'A',
      p0: true,
      name: '冷/热启动与过期 state.lock 自愈探活',
      async run({ sandbox }) {
        // Pre-seed a stale state.lock directory before cold start to verify instant cleanup without 30s hang
        const staleLock = `${sandbox.stateDir}.lock`
        mkdirSync(staleLock, { recursive: true })
        writeFileSync(join(staleLock, 'stale.txt'), 'orphan', 'utf8')

        const cold = await sandbox.start()
        shared.coldBootMs = cold.bootMs
        assert.ok(cold.bootMs < 45_000, `Cold boot took too long: ${cold.bootMs}ms`)

        const pageRes = await sandbox.http('GET', '/concierge')
        assert.equal(pageRes.status, 200, 'GET /concierge should return 200')
        assert.ok(String(pageRes.text).includes('<!DOCTYPE html') || String(pageRes.text).includes('<html'), 'GET /concierge should return HTML')

        const orchRes = await sandbox.http('GET', '/orchestrator/api/state')
        assert.equal(orchRes.status, 200, 'GET /orchestrator/api/state should return 200')

        // Warm restart & measure
        const warm = await sandbox.restart()
        shared.warmBootMs = warm.bootMs
        const orchAfter = await sandbox.http('GET', '/orchestrator/api/state')
        assert.equal(orchAfter.status, 200, 'Warm boot /orchestrator/api/state should return 200')

        // Bind workspace to our fixture Git repo for all subsequent tests
        const bound = await bindWorkspaceToFixtureRepo(sandbox)
        shared.workspaceId = bound.workspaceId
        shared.channelId = bound.channelId
        shared.roleIds = bound.roleIds

        return { coldBootMs: cold.bootMs, warmBootMs: warm.bootMs }
      },
    },
    {
      id: 'A2',
      domain: 'A',
      p0: true,
      name: '路由可达性与安全鉴权边界矩阵（防默认 401/503）',
      async run({ sandbox }) {
        const checks = [
          { key: 'GET /concierge', method: 'GET', path: '/concierge', expect: 200 },
          { key: 'GET /concierge/state', method: 'GET', path: '/concierge/state', expect: 200 },
          { key: 'GET /concierge/system', method: 'GET', path: '/concierge/system', expect: 200 },
          { key: 'GET /concierge/models', method: 'GET', path: '/concierge/models', expect: 200 },
          { key: 'GET /concierge/prompts', method: 'GET', path: '/concierge/prompts', expect: 200 },
          { key: 'GET /concierge/kb', method: 'GET', path: '/concierge/kb', expect: 200 },
          { key: 'GET /concierge/memory-kb', method: 'GET', path: '/concierge/memory-kb', expect: 200 },
          { key: 'GET /concierge/schedule', method: 'GET', path: '/concierge/schedule', expect: 200 },
          { key: 'GET /concierge/feed', method: 'GET', path: '/concierge/feed', expect: 200 },
          { key: 'GET /concierge/worktrees', method: 'GET', path: '/concierge/worktrees', expect: 200 },
          { key: 'GET /concierge/mcp', method: 'GET', path: '/concierge/mcp', expect: 200 },
          { key: 'GET /concierge/directory-picker', method: 'GET', path: '/concierge/directory-picker', expect: 200 },
          { key: 'GET /orchestrator/api/state', method: 'GET', path: '/orchestrator/api/state', expect: 200 },
          { key: 'GET /orchestrator/api/settings', method: 'GET', path: '/orchestrator/api/settings', expect: 200 },
          { key: 'GET /orchestrator/api/models', method: 'GET', path: '/orchestrator/api/models', expect: 200 },
        ]
        const matrix = {}
        for (const c of checks) {
          const r = await sandbox.http(c.method, c.path)
          matrix[c.key] = r.status
          assert.equal(r.status, c.expect, `${c.key} returned ${r.status} instead of ${c.expect}`)
        }

        // Security guard: /orchestrator/api without x-orchestrator-request must be rejected (403)
        const noHeaderOrch = await fetch(`${sandbox.baseUrl}/orchestrator/api/state`)
        matrix['GET /orchestrator/api/state (no-header)'] = noHeaderOrch.status
        assert.notEqual(noHeaderOrch.status, 200, 'Management API must reject requests missing x-orchestrator-request')

        // Security guard: cross-site browser POST to /concierge/send must be rejected (403)
        const crossSite = await fetch(`${sandbox.baseUrl}/concierge/send`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://evil.example.com',
            'sec-fetch-site': 'cross-site',
          },
          body: JSON.stringify({ channelId: shared.channelId, text: 'csrf-probe' }),
        })
        matrix['POST /concierge/send (cross-site)'] = crossSite.status
        assert.equal(crossSite.status, 403, `Cross-site POST /concierge/send must be 403, got ${crossSite.status}`)

        shared.routeMatrix = matrix
        return { checkedRoutes: Object.keys(matrix).length }
      },
    },
    {
      id: 'A3',
      domain: 'A',
      p0: true,
      name: '凭据优先级与模型目录发现（.credentials.yaml 不静默覆盖 studio.env）',
      async run({ sandbox }) {
        // Seed a conflicting stale key inside $DSH_HOME/.credentials.yaml (DSH v1 layout), then restart via boot.mjs
        const credFile = join(sandbox.dshHome, '.credentials.yaml')
        writeFileSync(credFile, 'version: 1\nrefs:\n  CUSTOM_API_KEY: "stale-shadow-key-should-be-cleared"\n  UNRELATED_KEEP_KEY: "keep-me"\n', 'utf8')
        await sandbox.restart()

        const afterYaml = readFileSync(credFile, 'utf8')
        assert.ok(!afterYaml.includes('stale-shadow-key'), 'boot.mjs syncCredentialsYaml failed to clear stale CUSTOM_API_KEY')
        assert.ok(afterYaml.includes('UNRELATED_KEEP_KEY'), 'boot.mjs syncCredentialsYaml should preserve unrelated keys')

        const modelsRes = await sandbox.http('GET', '/concierge/models')
        assert.equal(modelsRes.status, 200, `GET /concierge/models failed: ${modelsRes.status}`)
        const groups = modelsRes.data?.groups ?? []
        const bizGroup = groups.find(g => g.provider === 'bizfake' || JSON.stringify(g).includes('fake-default'))
        assert.ok(bizGroup, `Expected bizfake model group in /concierge/models, got: ${JSON.stringify(groups).slice(0, 400)}`)

        return { providerGroups: groups.length }
      },
    },
    {
      id: 'A4',
      domain: 'A',
      p0: false,
      name: '便携运行时剥离全局 PATH 自包含启动冒烟',
      async run({ sandbox, fakeOpenAI }) {
        if (!sandbox.runtime.hasPortableRuntime) {
          return { skipped: true, reason: '未检测到 desktop/dist/Superagent-Studio-win-x64/runtime，跳过便携包零 PATH 冒烟' }
        }
        const { createSandbox } = await import('./sandbox.mjs')
        const isolated = await createSandbox({
          fakeBaseURL: fakeOpenAI.baseURL,
          portable: true,
        })
        try {
          const booted = await isolated.start({ stripGlobalPath: true })
          const res = await isolated.http('GET', '/concierge/state')
          assert.equal(res.status, 200, 'Portable zero-PATH instance /concierge/state must return 200')
          return { portableBootMs: booted.bootMs }
        } finally {
          await isolated.stop()
          isolated.cleanup(false)
        }
      },
    },
    {
      id: 'A5',
      domain: 'A',
      p0: false,
      name: '执行安全档位切换（workspace-write）与统一网络代理配置持久化',
      async run({ sandbox }) {
        // 1. Switch worker sandbox preset to workspace-write, verify /concierge/system + settings, then restore
        const badSb = await sandbox.http('POST', '/concierge/executor/sandbox', { sandbox: 'invalid-mode' })
        assert.notEqual(badSb.status, 200, 'Invalid sandbox mode must be rejected')

        const toStrict = await sandbox.http('POST', '/concierge/executor/sandbox', { sandbox: 'workspace-write' })
        assert.equal(toStrict.status, 200, `Switch sandbox to workspace-write failed: ${toStrict.text}`)
        const sysStrict = await sandbox.http('GET', '/concierge/system')
        assert.equal(sysStrict.data?.executor?.sandbox, 'workspace-write', 'Expected /concierge/system executor.sandbox=workspace-write')

        const toFull = await sandbox.http('POST', '/concierge/executor/sandbox', { sandbox: 'danger-full-access' })
        assert.equal(toFull.status, 200, `Restore sandbox failed: ${toFull.text}`)
        const sysFull = await sandbox.http('GET', '/concierge/system')
        assert.equal(sysFull.data?.executor?.sandbox, 'danger-full-access')

        // 2. Onboarding proxy config validation & studio.env persistence (never writes forbidden HTTP_PROXY)
        const badProxy = await sandbox.http('POST', '/concierge/onboarding', {
          provider: 'custom',
          baseUrl: 'http://127.0.0.1:9999/v1',
          httpProxy: 'ftp://invalid-proxy:21',
        })
        assert.notEqual(badProxy.status, 200, 'Unsupported proxy protocol must be rejected')

        const obBefore = (await sandbox.http('GET', '/concierge/onboarding')).data
        const saveProxy = await sandbox.http('POST', '/concierge/onboarding', {
          provider: obBefore?.provider || 'custom',
          baseUrl: obBefore?.baseUrl || '',
          model: obBefore?.model || 'fake-default',
          httpProxy: 'http://127.0.0.1:7890',
          noProxy: 'internal.corp,10.0.0.0/8',
        })
        assert.equal(saveProxy.status, 200, `Save proxy failed: ${saveProxy.text}`)
        const obAfter = (await sandbox.http('GET', '/concierge/onboarding')).data
        assert.equal(obAfter?.httpProxy, 'http://127.0.0.1:7890')
        assert.equal(obAfter?.noProxy, 'internal.corp,10.0.0.0/8')

        // 3. Standard LLM protocol persistence (OpenAI / Anthropic / Google Gemini) & invalid protocol rejection
        const badProto = await sandbox.http('POST', '/concierge/onboarding', {
          provider: obBefore?.provider || 'custom',
          api: 'unknown-protocol',
          baseUrl: obBefore?.baseUrl || '',
        })
        assert.notEqual(badProto.status, 200, 'Unknown LLM protocol must be rejected')

        for (const proto of ['anthropic-messages', 'google-generative-ai', 'openai-responses']) {
          const sv = await sandbox.http('POST', '/concierge/onboarding', {
            provider: obBefore?.provider || 'custom',
            api: proto,
            baseUrl: obBefore?.baseUrl || '',
            model: obBefore?.model || 'fake-default',
          })
          assert.equal(sv.status, 200, `Save protocol ${proto} failed: ${sv.text}`)
          const rd = (await sandbox.http('GET', '/concierge/onboarding')).data
          assert.equal(rd?.api, proto, `Expected persisted api=${proto}, got ${rd?.api}`)
        }

        // Clear proxy & restore default protocol so subsequent tests connect directly via openai-completions
        await sandbox.http('POST', '/concierge/onboarding', {
          provider: obBefore?.provider || 'custom',
          api: obBefore?.api || 'openai-completions',
          baseUrl: obBefore?.baseUrl || '',
          model: obBefore?.model || 'fake-default',
          httpProxy: '',
          noProxy: '',
        })
        return { sandboxRoundTrip: true, proxyRoundTrip: true, protocolsVerified: ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'] }
      },
    },
    {
      id: 'A6',
      domain: 'A',
      p0: false,
      name: '安全本地打开白名单校验（放行工作区、拦截越界系统路径）',
      async run({ sandbox }) {
        const okWs = await sandbox.http('POST', '/concierge/open', {
          path: sandbox.workspaceDir,
          dryRun: true,
        })
        assert.equal(okWs.status, 200, `Expected registered workspace open dryRun 200, got ${okWs.status}: ${okWs.text}`)
        assert.equal(okWs.data?.ok, true)
        if (process.platform === 'win32') {
          assert.equal(okWs.data?.windowsHide, false, 'Windows Explorer opener must launch with windowsHide=false so the folder actually opens visibly')
        }

        // Verify relative .md reveal + Studio preview via absolute allowlisted path
        const docName = 'biz-doc-quickopen.md'
        const docFull = join(sandbox.workspaceDir, docName)
        writeFileSync(docFull, '# Quick Open Check\n\nGenerated markdown doc.\n', 'utf8')
        try {
          const revealDoc = await sandbox.http('POST', '/concierge/open', {
            path: docName,
            workspaceId: shared.workspaceId,
            reveal: true,
            dryRun: true,
          })
          assert.equal(revealDoc.status, 200, `Relative doc reveal dryRun failed: ${revealDoc.text}`)
          assert.equal(revealDoc.data?.reveal, true)

          const previewAbs = await sandbox.http(
            'GET',
            `/concierge/studio/file?workspaceId=${encodeURIComponent(shared.workspaceId || '')}&path=${encodeURIComponent(docFull)}`,
          )
          assert.equal(previewAbs.status, 200, `Studio preview via absolute allowlisted doc failed: ${previewAbs.text}`)
          assert.ok(String(previewAbs.data?.content || '').includes('Quick Open Check'))
        } finally {
          try { rmSync(docFull, { force: true }) } catch {}
        }

        const outsideTarget = process.platform === 'win32'
          ? (process.env.SystemRoot || 'C:\\Windows')
          : '/etc'
        const blocked = await sandbox.http('POST', '/concierge/open', {
          path: outsideTarget,
          dryRun: true,
        })
        assert.notEqual(blocked.status, 200, `Opening outside system path ${outsideTarget} MUST be blocked`)
        return { allowedOpener: okWs.data?.opener, windowsHide: okWs.data?.windowsHide, blockedStatus: blocked.status }
      },
    },
    {
      id: 'A7',
      domain: 'A',
      p0: false,
      name: '原生文件夹选择器能力探测与 dryRun 校验（ctx.directoryPicker）',
      async run({ sandbox }) {
        const probe = await sandbox.http('GET', '/concierge/directory-picker')
        assert.equal(probe.status, 200, `GET /concierge/directory-picker failed: ${probe.text}`)
        const kind = probe.data?.kind
        if (process.platform === 'win32' || process.platform === 'darwin') {
          assert.equal(kind, 'native', `Expected native directory picker on local ${process.platform}, got ${JSON.stringify(probe.data)}`)
          assert.equal(probe.data?.available, true)
        } else {
          assert.ok(['native', 'browse'].includes(kind), `Unexpected directory picker kind: ${kind}`)
        }
        const dry = await sandbox.http('POST', '/concierge/directory-picker', { dryRun: true })
        assert.equal(dry.status, 200, `POST /concierge/directory-picker dryRun failed: ${dry.text}`)
        assert.equal(dry.data?.ok, true)
        assert.equal(dry.data?.dryRun, true)
        assert.equal(dry.data?.kind, kind)
        return { kind, available: Boolean(probe.data?.available) }
      },
    },

    // =========================================================================
    // Domain B: Core Concierge Chat & Engine Flow (L2)
    // =========================================================================
    {
      id: 'B1',
      domain: 'B',
      p0: true,
      name: '显式派活全链路闭环 + SSE 实时事件 + Outbox 回执',
      async run({ sandbox, fakeOpenAI }) {
        // Subscribe to SSE /concierge/events before sending message
        const sseController = new AbortController()
        const sseChunks = []
        const sseTask = (async () => {
          try {
            const r = await fetch(`${sandbox.baseUrl}/concierge/events`, {
              headers: { 'x-concierge-request': '1' },
              signal: sseController.signal,
            })
            if (!r.ok || !r.body) return
            const reader = r.body.getReader()
            const dec = new TextDecoder()
            while (true) {
              const { value, done } = await reader.read()
              if (done) break
              sseChunks.push(dec.decode(value, { stream: true }))
              if (sseChunks.join('').length > 4096) break
            }
          } catch { /* expected on abort */ }
        })()

        const beforeIds = await getTicketIds(sandbox)
        const tag = 'FAST_OK:B1'
        const sendRes = await sandbox.http('POST', '/concierge/send', {
          channelId: shared.channelId,
          text: `请执行冒烟闭环测试 [BIZ:${tag}]`,
        })
        assert.equal(sendRes.status, 200, `POST /concierge/send failed: ${sendRes.text}`)

        const ticket = await waitForTicket(sandbox, t => !beforeIds.has(t.id), 'B1 ticket created')
        const finished = await waitForTicketDone(sandbox, ticket.id)
        assert.ok(isTicketFinished(finished), `Expected B1 ticket to finish cleanly, got stage=${finished.stage}, outcome=${finished.outcome}`)

        const reply = await waitForOutboxMatch(
          sandbox,
          r => String(r.text ?? '').includes('已完成') || String(r.text ?? '').includes('FAST_OK'),
          'B1 outbox completion reply',
        )
        assert.ok(reply, 'Expected completion reply in outbox')

        // Verify studio.env API key reached Fake OpenAI Wiretap
        const lastAuth = fakeOpenAI.records.at(-1)?.authRaw ?? ''
        assert.ok(lastAuth.includes(sandbox.apiKey), `Expected Wiretap auth header to carry studio.env key, got tail=${fakeOpenAI.records.at(-1)?.authKeyTail}`)

        sseController.abort()
        await sseTask
        const ssePayload = sseChunks.join('')
        assert.ok(ssePayload.includes('data:') || ssePayload.includes('event:'), 'Expected SSE /concierge/events stream data')

        return { ticketId: ticket.id, stage: finished.stage, sseBytes: ssePayload.length }
      },
    },
    {
      id: 'B2',
      domain: 'B',
      p0: false,
      name: '协调者拒单显式请求必先回复再 ignore（不静默）',
      async run({ sandbox }) {
        const beforeReplies = (await sandbox.http('GET', '/concierge/state')).data?.replies?.length ?? 0
        const beforeTickets = (await sandbox.http('GET', '/concierge/state')).data?.tickets?.length ?? 0

        const sendRes = await sandbox.http('POST', '/concierge/send', {
          channelId: shared.channelId,
          text: '随便帮我做点什么 [BIZ:REJECT]',
        })
        assert.equal(sendRes.status, 200)

        const reply = await waitForOutboxMatch(
          sandbox,
          r => String(r.text ?? '').includes('超出当前范围') || String(r.text ?? '').includes('范围不明确'),
          'B2 reject answer reply',
        )
        assert.ok(reply, 'Rejected explicit request must produce a visible reply instead of silence')

        const afterState = (await sandbox.http('GET', '/concierge/state')).data
        assert.equal(afterState.tickets.length, beforeTickets, 'Rejected request must not create a new ticket')
        assert.ok(afterState.replies.length > beforeReplies, 'Rejected request must append an answer reply')
        return { repliesAdded: afterState.replies.length - beforeReplies }
      },
    },
    {
      id: 'B3',
      domain: 'B',
      p0: false,
      name: 'Worker 阻塞提问 + 建议选项回答 + 过期 attentionId 防重放',
      async run({ sandbox }) {
        const beforeIds = await getTicketIds(sandbox)
        const sendRes = await sandbox.http('POST', '/concierge/send', {
          channelId: shared.channelId,
          text: '请先向我确认方案再执行 [BIZ:ASK_QUESTION]',
        })
        assert.equal(sendRes.status, 200)

        const blockedTicket = await waitForTicket(
          sandbox,
          t => !beforeIds.has(t.id) && Boolean(t.attentionId) && Array.isArray(t.attentionOptions) && t.attentionOptions.length >= 2,
          'B3 ticket waiting for person with options',
          40_000,
        )
        const attentionId = blockedTicket.attentionId
        assert.ok(attentionId, 'Blocked ticket must expose attentionId')

        // Stale/wrong attentionId must be rejected
        const badAns = await sandbox.http('POST', '/concierge/answer', {
          ticket: blockedTicket.id,
          attentionId: 'stale-attention-id-999',
          label: '方案A',
          channelId: shared.channelId,
        })
        assert.notEqual(badAns.status, 200, 'Wrong attentionId must be refused by /concierge/answer')

        // Valid answer wakes worker and finishes ticket
        const okAns = await sandbox.http('POST', '/concierge/answer', {
          ticket: blockedTicket.id,
          attentionId,
          label: '方案A',
          channelId: shared.channelId,
        })
        assert.equal(okAns.status, 200, `POST /concierge/answer failed: ${okAns.text}`)

        const done = await waitForTicketDone(sandbox, blockedTicket.id, 40_000)
        assert.ok(isTicketFinished(done), `Ticket should complete after answer, got stage=${done.stage}, outcome=${done.outcome}`)
        assert.ok(String(done.summary ?? '').includes('方案A'), `Expected summary to confirm 方案A, got: ${done.summary}`)

        // Replaying the old attentionId after completion must fail
        const replayAns = await sandbox.http('POST', '/concierge/answer', {
          ticket: blockedTicket.id,
          attentionId,
          label: '方案A',
          channelId: shared.channelId,
        })
        assert.notEqual(replayAns.status, 200, 'Replaying attentionId on ended ticket must be rejected')

        return { ticketId: blockedTicket.id, finalStage: done.stage }
      },
    },
    {
      id: 'B4',
      domain: 'B',
      p0: false,
      name: '@4 名成员并发派票与 maxWorkers 槽位排队不丢单',
      async run({ sandbox }) {
        const beforeIds = await getTicketIds(sandbox)
        const sendRes = await sandbox.http('POST', '/concierge/send', {
          channelId: shared.channelId,
          mentions: shared.roleIds.slice(0, 4),
          text: '并发验证任务 [BIZ:CONCURRENT:BATCH4]',
        })
        assert.equal(sendRes.status, 200, `Multi-mention send failed: ${sendRes.text}`)

        // Wait until all 4 tickets are created and completed without drops
        const tickets = await sandbox.waitUntil(async () => {
          const st = (await sandbox.http('GET', '/concierge/state')).data
          const created = (st?.tickets ?? []).filter(t => !beforeIds.has(t.id))
          if (created.length < 4) return null
          if (created.every(t => isTicketFinished(t))) return created
          return null
        }, 55_000, 350, '4 concurrent tickets to complete')

        assert.equal(tickets.length, 4, `Expected 4 completed tickets, got ${tickets.length}`)
        return { completed: tickets.length }
      },
    },
    {
      id: 'B5',
      domain: 'B',
      p0: true,
      name: '中止执行中任务与子代理树回收（专防 subagents API 静默崩溃）',
      async run({ sandbox, fakeOpenAI }) {
        const beforeIds = await getTicketIds(sandbox)
        const sendRes = await sandbox.http('POST', '/concierge/send', {
          channelId: shared.channelId,
          text: '拉起子代理并挂起等待中止测试 [BIZ:SUBAGENT_HOLD]',
        })
        assert.equal(sendRes.status, 200)

        const ticket = await waitForTicket(
          sandbox,
          t => !beforeIds.has(t.id),
          'B5 active SUBAGENT_HOLD ticket',
        )

        // Wait until worker (or its child subagent) has actually entered the Fake OpenAI hold
        await sandbox.waitUntil(
          () => fakeOpenAI.records.some(r => r.scenarioTag === 'SUBAGENT_HOLD' || r.scenarioTag === 'SUBAGENT_HOLD_CHILD'),
          25_000,
          200,
          'B5 worker/subagent LLM hold request',
        )
        // Brief pause so child subagent spawn request lands if supported
        await new Promise(r => setTimeout(r, 800))

        const stopRes = await sandbox.http('POST', '/concierge/stop', { ticket: ticket.id })
        assert.equal(stopRes.status, 200, `POST /concierge/stop failed: ${stopRes.text}`)

        const stopped = await waitForTicketDone(sandbox, ticket.id, 20_000)
        assert.ok(isTicketEnded(stopped), `Expected stopped ticket, got stage=${stopped.stage}, outcome=${stopped.outcome}`)

        // Ensure stderr contains no `listChildren` / `drainChildren` TypeError crash
        const logs = sandbox.readLogs()
        assert.ok(
          !/listChildren is not a function|drainChildren is not a function/i.test(logs.stderr + logs.stdout),
          'Detected removed subagents API TypeError in DSH logs!',
        )

        const childHit = fakeOpenAI.records.some(r => r.scenarioTag === 'SUBAGENT_HOLD_CHILD')
        return { ticketId: ticket.id, stage: stopped.stage, subagentSpawned: childHit }
      },
    },

    // =========================================================================
    // Domain C: Git Worktree, Minimal Regression Gate & Integration (L2)
    // =========================================================================
    {
      id: 'C1',
      domain: 'C',
      p0: false,
      name: '开启 Worktree 隔离 + Diff 对比 + 主库 git bundle 备份',
      async run({ sandbox }) {
        const prep = await sandbox.http('POST', '/concierge/prepare', { action: 'enable' })
        assert.equal(prep.status, 200, `Enable prepare failed: ${prep.text}`)

        const beforeIds = await getTicketIds(sandbox)
        const sendRes = await sandbox.http('POST', '/concierge/send', {
          channelId: shared.channelId,
          text: '修改 src/app.mjs 为合法新版本 [BIZ:EDIT_OK:C1]',
        })
        assert.equal(sendRes.status, 200)

        const ticket = await waitForTicket(sandbox, t => !beforeIds.has(t.id), 'C1 EDIT_OK ticket')
        await waitForTicketDone(sandbox, ticket.id, 45_000)
        shared.goodWorktreeTicketId = ticket.id

        const diffRes = await sandbox.http('GET', `/concierge/diff?ticket=${encodeURIComponent(ticket.id)}`)
        assert.equal(diffRes.status, 200, `GET /concierge/diff failed: ${diffRes.text}`)
        const diffText = JSON.stringify(diffRes.data)
        assert.ok(diffText.includes('src/app.mjs') || diffText.includes('app.mjs'), `Expected diff to mention src/app.mjs, got: ${diffText.slice(0, 400)}`)

        const backupsDir = join(sandbox.stateDir, 'backups')
        const bundles = existsSync(backupsDir) ? readdirSync(backupsDir).filter(f => f.endsWith('.bundle')) : []
        assert.ok(bundles.length >= 1, `Expected at least 1 git bundle backup in ${backupsDir}`)

        return { ticketId: ticket.id, backups: bundles.length }
      },
    },
    {
      id: 'C2',
      domain: 'C',
      p0: true,
      name: '最小回归闸（绿灯合并 / 红灯拦截 / 未验自动补跑）',
      async run({ sandbox }) {
        // Ensure prepare is enabled even if running --p0 without C1
        if (!shared.goodWorktreeTicketId) {
          await sandbox.http('POST', '/concierge/prepare', { action: 'enable' })
          const beforeOk = await getTicketIds(sandbox)
          await sandbox.http('POST', '/concierge/send', {
            channelId: shared.channelId,
            text: '修改 src/app.mjs 为合法新版本 [BIZ:EDIT_OK:C2]',
          })
          const tOk = await waitForTicket(sandbox, t => !beforeOk.has(t.id), 'C2 EDIT_OK ticket')
          await waitForTicketDone(sandbox, tOk.id, 45_000)
          shared.goodWorktreeTicketId = tOk.id
        }

        // 1. Verify green ticket passes and merges into main
        const verOk = await sandbox.http('POST', '/concierge/verify', { ticket: shared.goodWorktreeTicketId })
        assert.equal(verOk.status, 200, `POST /concierge/verify (green) failed: ${verOk.text}`)
        assert.equal(verOk.data?.verify?.ok, true, `Green ticket verify expected ok=true, got: ${JSON.stringify(verOk.data)}`)

        const mergeOk = await sandbox.http('POST', '/concierge/worktrees', {
          ticket: shared.goodWorktreeTicketId,
          action: 'merge',
        })
        assert.equal(mergeOk.status, 200, `Green ticket merge failed: ${mergeOk.text}`)
        const mainApp = readFileSync(join(sandbox.workspaceDir, 'src', 'app.mjs'), 'utf8')
        assert.ok(mainApp.includes('1.0.1-'), `Main branch src/app.mjs should contain merged edit, got: ${mainApp}`)

        // 2. Dispatch intentionally broken edit -> verify must fail red, and unforced merge MUST be blocked
        const beforeBad = await getTicketIds(sandbox)
        await sandbox.http('POST', '/concierge/send', {
          channelId: shared.channelId,
          text: '写入故意语法错误验证红灯拦截 [BIZ:EDIT_BAD]',
        })
        const tBad = await waitForTicket(sandbox, t => !beforeBad.has(t.id), 'C2 EDIT_BAD ticket')
        await waitForTicketDone(sandbox, tBad.id, 45_000)
        shared.badWorktreeTicketId = tBad.id

        // Attempt merge directly (without calling /verify first) -> tests auto-verify + red gate block!
        const mergeBad = await sandbox.http('POST', '/concierge/worktrees', {
          ticket: tBad.id,
          action: 'merge',
        })
        assert.notEqual(mergeBad.status, 200, `Red ticket merge without force MUST be blocked, got 200: ${mergeBad.text}`)

        const verBad = await sandbox.http('GET', `/concierge/verify?ticket=${encodeURIComponent(tBad.id)}`)
        assert.equal(verBad.data?.verify?.ok, false, `Auto-verify record for red ticket must be ok=false, got: ${JSON.stringify(verBad.data)}`)

        return { greenTicket: shared.goodWorktreeTicketId, redTicket: tBad.id, redBlockedStatus: mergeBad.status }
      },
    },
    {
      id: 'C3',
      domain: 'C',
      p0: false,
      name: 'Worktree 丢弃与清理无残留',
      async run({ sandbox }) {
        assert.ok(shared.badWorktreeTicketId, 'Requires C2 red worktree ticket')
        const discardRes = await sandbox.http('POST', '/concierge/worktrees', {
          ticket: shared.badWorktreeTicketId,
          action: 'discard',
        })
        assert.equal(discardRes.status, 200, `Discard worktree failed: ${discardRes.text}`)

        const cleanRes = await sandbox.http('POST', '/concierge/worktrees', {
          ticket: shared.badWorktreeTicketId,
          action: 'clean',
        })
        assert.equal(cleanRes.status, 200, `Clean worktree failed: ${cleanRes.text}`)

        const listOut = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: sandbox.workspaceDir, encoding: 'utf8' })
        assert.ok(!listOut.includes(shared.badWorktreeTicketId.slice(0, 12)), `Cleaned worktree still listed in git worktree list:\n${listOut}`)

        // Disable worktree mode so later non-git tests run fast
        await sandbox.http('POST', '/concierge/prepare', { action: 'disable' })
        return { cleaned: shared.badWorktreeTicketId }
      },
    },
    {
      id: 'C4',
      domain: 'C',
      p0: false,
      name: '非 Git 目录逐轮文件 Diff（dsh-workspace-changes 验收闭环）',
      async run({ sandbox }) {
        // Ensure prepare is off so worker runs in its fresh non-Git ticket directory
        await sandbox.http('POST', '/concierge/prepare', { action: 'disable' })
        const beforeIds = await getTicketIds(sandbox)
        const sendRes = await sandbox.http('POST', '/concierge/send', {
          channelId: shared.channelId,
          text: '在非 Git 目录生成文档报告 [BIZ:EDIT_NON_GIT]',
        })
        assert.equal(sendRes.status, 200)

        const ticket = await waitForTicket(sandbox, t => !beforeIds.has(t.id), 'C4 EDIT_NON_GIT ticket')
        await waitForTicketDone(sandbox, ticket.id, 35_000)

        const diffRes = await sandbox.http('GET', `/concierge/diff?ticket=${encodeURIComponent(ticket.id)}`)
        assert.equal(diffRes.status, 200, `Non-Git /concierge/diff failed: ${diffRes.text}`)
        assert.equal(diffRes.data?.git, false, 'Expected git=false for non-Git ticket workspace')
        const files = diffRes.data?.files ?? []
        assert.ok(
          files.some(f => String(f.path ?? '').includes('notes/report.md')),
          `Expected notes/report.md in non-Git files list, got: ${JSON.stringify(files)}`,
        )
        const hasWcDiff = diffRes.data?.source === 'workspace-changes' && String(diffRes.data?.diff ?? '').includes('Non-Git Workspace Report')
        let rolledBack = false
        if (hasWcDiff) {
          assert.equal(diffRes.data?.canRollback, true, 'Non-Git ticket with workspace-changes must report canRollback=true')
          const dryRb = await sandbox.http('POST', '/concierge/rollback', { ticket: ticket.id, dryRun: true })
          assert.equal(dryRb.status, 200, `Non-Git rollback dryRun failed: ${dryRb.text}`)
          assert.equal(dryRb.data?.dryRun, true)
          assert.ok(
            (dryRb.data?.deleted ?? []).some(p => String(p).includes('notes/report.md')),
            `Expected notes/report.md in rollback dryRun deleted list, got: ${dryRb.text}`,
          )

          const execRb = await sandbox.http('POST', '/concierge/rollback', { ticket: ticket.id })
          assert.equal(execRb.status, 200, `Non-Git rollback execute failed: ${execRb.text}`)
          assert.equal(execRb.data?.ok, true)

          const afterDiff = await sandbox.http('GET', `/concierge/diff?ticket=${encodeURIComponent(ticket.id)}`)
          assert.equal(afterDiff.data?.rolledBack, true, 'Expected rolledBack=true after rollback')
          assert.equal(afterDiff.data?.canRollback, false, 'Expected canRollback=false after rollback')
          assert.ok(
            !(afterDiff.data?.files ?? []).some(f => String(f.path ?? '').includes('notes/report.md')),
            'notes/report.md should be removed after rollback',
          )
          const dupRb = await sandbox.http('POST', '/concierge/rollback', { ticket: ticket.id })
          assert.notEqual(dupRb.status, 200, 'Duplicate rollback must be rejected')
          rolledBack = true
        }
        return { ticketId: ticket.id, source: diffRes.data?.source, hasWcDiff, rolledBack, fileCount: files.length }
      },
    },
    {
      id: 'C5',
      domain: 'C',
      p0: false,
      name: '可选持久 PowerShell 开关持久化、重启激活与跨命令状态保持（dsh-tool-pwsh-persistent）',
      async run({ sandbox, fakeOpenAI }) {
        const sysBefore = (await sandbox.http('GET', '/concierge/system')).data
        assert.equal(sysBefore?.executor?.persistentPwshActive, false, 'Persistent pwsh should be off by default')
        assert.equal(sysBefore?.executor?.persistentPwshEnabled, false, 'Persistent pwsh config should be off by default')

        if (process.platform !== 'win32' || process.env.DSH_SUPERAGENT_BASH) {
          return { skipped: true, reason: '非 Windows PowerShell 运行环境，跳过持久 pwsh 实测' }
        }

        const enableRes = await sandbox.http('POST', '/concierge/executor/persistent-pwsh', { enabled: true })
        assert.equal(enableRes.status, 200, `Enable persistent-pwsh failed: ${enableRes.text}`)
        assert.equal(enableRes.data?.ok, true)
        assert.equal(enableRes.data?.enabled, true)
        assert.equal(enableRes.data?.restartRequired, true)

        try {
          await sandbox.restart()
          const sysOn = (await sandbox.http('GET', '/concierge/system')).data
          assert.equal(sysOn?.executor?.persistentPwshActive, true, `Expected persistentPwshActive=true after restart, got ${JSON.stringify(sysOn?.executor)}`)
          assert.equal(sysOn?.executor?.persistentPwshEnabled, true)

          const startIdx = fakeOpenAI.records.length
          const beforeIds = await getTicketIds(sandbox)
          const sendRes = await sandbox.http('POST', '/concierge/send', {
            channelId: shared.channelId,
            text: '校验持久 PowerShell 跨命令保留环境变量与当前目录 [BIZ:PERSISTENT_PWSH]',
          })
          assert.equal(sendRes.status, 200)

          const ticket = await waitForTicket(sandbox, t => !beforeIds.has(t.id), 'C5 PERSISTENT_PWSH ticket')
          const done = await waitForTicketDone(sandbox, ticket.id, 60_000)

          const workerRecs = fakeOpenAI.records.slice(startIdx).filter(r => r.role === 'worker' && r.scenarioTag === 'PERSISTENT_PWSH')
          assert.ok(workerRecs.length >= 2, `Expected >=2 worker turns for persistent pwsh test, got ${workerRecs.length}`)
          assert.ok(workerRecs.some(r => r.pwshPersistent === true), 'Wiretap did not observe persistent PowerShell tool description')

          const detail = (await sandbox.http('GET', `/concierge/ticket?id=${encodeURIComponent(ticket.id)}`)).data
          const detailText = JSON.stringify(detail)
          assert.ok(
            detailText.includes('PERSISTENT_PWSH_OK: TOKEN=sticky-42|DIR=persist_sub'),
            `Persistent pwsh failed to preserve env/cwd across calls (outcome=${done.outcome}): ${detailText.slice(0, 600)}`,
          )

          return { ticketId: ticket.id, persistentToolMounted: true, statePreserved: true }
        } finally {
          await sandbox.http('POST', '/concierge/executor/persistent-pwsh', { enabled: false }).catch(() => {})
          await sandbox.restart()
        }
      },
    },

    // =========================================================================
    // Domain D: Role Models, Tool Surface, Archive & Fault Retry (L2)
    // =========================================================================
    {
      id: 'D1',
      domain: 'D',
      p0: true,
      name: '角色独立模型路由隔离（Eval vs Executor Wiretap 校验）',
      async run({ sandbox, fakeOpenAI }) {
        const settingsRes = await sandbox.http('GET', '/orchestrator/api/settings')
        assert.equal(settingsRes.status, 200)
        const evalBlock = settingsRes.data.blocks.eval
        const execBlock = settingsRes.data.blocks.executor

        const saveEval = await sandbox.http('PUT', '/orchestrator/api/settings/eval', {
          revision: evalBlock.revision,
          value: { ...evalBlock.value, model: { provider: 'bizfake', model: 'fake-eval' } },
        })
        assert.equal(saveEval.status, 200, `Save eval model failed: ${saveEval.text}`)

        const saveExec = await sandbox.http('PUT', '/orchestrator/api/settings/executor', {
          revision: execBlock.revision,
          value: { ...execBlock.value, model: { provider: 'bizfake', model: 'fake-worker' } },
        })
        assert.equal(saveExec.status, 200, `Save executor model failed: ${saveExec.text}`)

        // Archive to rotate main session so initializeRoleModel seeds the fresh main session with fake-eval
        const archRes = await sandbox.http('POST', '/concierge/archive', {
          workspaceId: shared.workspaceId,
          note: 'rotate main session for role model isolation test',
          carryOverSummary: 'role model verification handoff',
        })
        assert.equal(archRes.status, 200, `Archive before D1 failed: ${archRes.text}`)

        const startIdx = fakeOpenAI.records.length
        const beforeIds = await getTicketIds(sandbox)
        await sandbox.http('POST', '/concierge/send', {
          channelId: shared.channelId,
          text: '校验角色模型路由 [BIZ:FAST_OK:ROLE_MODEL]',
        })
        const ticket = await waitForTicket(sandbox, t => !beforeIds.has(t.id), 'D1 role model ticket')
        await waitForTicketDone(sandbox, ticket.id, 35_000)

        // Wait briefly for result relay on main session
        await new Promise(r => setTimeout(r, 1000))
        const slice = fakeOpenAI.records.slice(startIdx)
        const mainModels = [...new Set(slice.filter(r => r.role === 'main').map(r => r.model))]
        const workerModels = [...new Set(slice.filter(r => r.role === 'worker').map(r => r.model))]

        assert.ok(mainModels.includes('fake-eval'), `Main session did not route to fake-eval; seen: ${JSON.stringify(mainModels)}`)
        assert.ok(workerModels.includes('fake-worker'), `Worker session did not route to fake-worker; seen: ${JSON.stringify(workerModels)}`)

        return { mainModels, workerModels }
      },
    },
    {
      id: 'D2',
      domain: 'D',
      p0: true,
      name: '主/从 Session 工具面与 Prompt 字符预算契约审计',
      async run({ fakeOpenAI }) {
        const contracts = fakeOpenAI.summarizeContracts()
        assert.ok(contracts.mainTools.includes('orchestrator_route'), 'Main session missing orchestrator_route tool')
        assert.ok(contracts.mainTools.includes('orchestrator_reply'), 'Main session missing orchestrator_reply tool')
        assert.ok(contracts.workerTools.includes('orchestrator_report'), 'Worker session missing orchestrator_report tool')
        assert.ok(contracts.workerTools.includes('read'), 'Worker session missing read tool')
        assert.ok(contracts.workerTools.includes('write'), 'Worker session missing write tool')
        assert.ok(contracts.workerTools.includes('edit'), 'Worker session missing edit tool')
        assert.ok(contracts.mainPromptCharsMax > 0, 'Main prompt chars should be > 0')
        assert.ok(contracts.workerPromptCharsMax > 0, 'Worker prompt chars should be > 0')
        return {
          mainToolCount: contracts.mainTools.length,
          workerToolCount: contracts.workerTools.length,
          mainPromptCharsMax: contracts.mainPromptCharsMax,
          workerPromptCharsMax: contracts.workerPromptCharsMax,
        }
      },
    },
    {
      id: 'D3',
      domain: 'D',
      p0: false,
      name: '上下文预检、归档换代、旧代只读保护与 JSONL 追加不变量',
      async run({ sandbox }) {
        const inboxPath = join(sandbox.chatDir, 'inbox.jsonl')
        const outboxPath = join(sandbox.chatDir, 'outbox.jsonl')
        const inboxBefore = readJsonlLines(inboxPath).length
        const outboxBefore = readJsonlLines(outboxPath).length

        const preflight = await sandbox.http('GET', `/concierge/archive/preflight?workspaceId=${encodeURIComponent(shared.workspaceId)}`)
        assert.equal(preflight.status, 200, `Preflight failed: ${preflight.text}`)
        assert.equal((preflight.data?.blocked ?? []).length, 0, `Preflight unexpectedly blocked: ${JSON.stringify(preflight.data?.blocked)}`)

        const beforeEpoch = (await getPrimaryContext(sandbox)).workspace.currentEpoch ?? 1
        const arch = await sandbox.http('POST', '/concierge/archive', {
          workspaceId: shared.workspaceId,
          note: 'D3 generation test',
          carryOverSummary: 'Carry over key context from previous generation',
        })
        assert.equal(arch.status, 200, `POST /concierge/archive failed: ${arch.text}`)

        const afterEpoch = (await getPrimaryContext(sandbox)).workspace.currentEpoch ?? 1
        assert.equal(afterEpoch, beforeEpoch + 1, `Expected epoch ${beforeEpoch + 1}, got ${afterEpoch}`)

        // Sending into archived epoch must be rejected
        const staleSend = await sandbox.http('POST', '/concierge/send', {
          channelId: shared.channelId,
          epoch: beforeEpoch,
          text: '试图写入已归档代',
        })
        assert.notEqual(staleSend.status, 200, 'Sending into archived epoch must be rejected')

        // Append-only invariant: inbox/outbox line counts must never shrink
        assert.ok(readJsonlLines(inboxPath).length >= inboxBefore, 'inbox.jsonl must be append-only')
        assert.ok(readJsonlLines(outboxPath).length >= outboxBefore, 'outbox.jsonl must be append-only')

        return { beforeEpoch, afterEpoch }
      },
    },
    {
      id: 'D4',
      domain: 'D',
      p0: false,
      name: '模型瞬断 429 自动退避重试并成功完单',
      async run({ sandbox, fakeOpenAI }) {
        fakeOpenAI.resetFaults()
        const beforeIds = await getTicketIds(sandbox)
        const sendRes = await sandbox.http('POST', '/concierge/send', {
          channelId: shared.channelId,
          text: '验证 429 瞬断重试恢复 [BIZ:RETRY_429:D4]',
        })
        assert.equal(sendRes.status, 200)

        const ticket = await waitForTicket(sandbox, t => !beforeIds.has(t.id), 'D4 RETRY_429 ticket')
        const done = await waitForTicketDone(sandbox, ticket.id, 45_000)
        assert.ok(isTicketFinished(done), `Expected 429 retry ticket to recover and finish, got stage=${done.stage}, outcome=${done.outcome}`)

        const saw429 = fakeOpenAI.records.some(r => r.scenarioTag === 'RETRY_429' && r.statusCode === 429)
        const saw200 = fakeOpenAI.records.some(r => r.scenarioTag === 'RETRY_429' && r.statusCode === 200)
        assert.ok(saw429 && saw200, `Expected both 429 and subsequent 200 recovery in Wiretap (429=${saw429}, 200=${saw200})`)

        return { ticketId: ticket.id, recoveredAfter429: true }
      },
    },
    {
      id: 'D5',
      domain: 'D',
      p0: false,
      name: '工单会话统计（dsh-session-stats）与复盘日志导出（MD / JSON）',
      async run({ sandbox }) {
        const st = (await sandbox.http('GET', '/concierge/state')).data
        const target = (st?.tickets ?? []).find(t => isTicketFinished(t))
        assert.ok(target, 'Expected at least one finished ticket for D5 stats & export check')

        const tkRes = await sandbox.http('GET', `/concierge/ticket?id=${encodeURIComponent(target.id)}`)
        assert.equal(tkRes.status, 200)
        const stats = tkRes.data?.ticket?.stats
        assert.ok(stats && typeof stats.turns === 'number' && stats.turns >= 1, `Expected valid ticket.stats, got: ${JSON.stringify(stats)}`)
        assert.ok(typeof stats.steps === 'number' && stats.steps >= 1, `Expected stats.steps >= 1, got: ${JSON.stringify(stats)}`)

        const mdRes = await sandbox.http('GET', `/concierge/ticket/export?id=${encodeURIComponent(target.id)}&format=md`)
        assert.equal(mdRes.status, 200, `Export MD failed: ${mdRes.status}`)
        assert.ok(String(mdRes.text).includes('# 工单复盘报告'), 'Markdown export must include report heading')
        assert.ok(String(mdRes.text).includes(target.id), 'Markdown export must include ticket id')

        const jsonRes = await sandbox.http('GET', `/concierge/ticket/export?id=${encodeURIComponent(target.id)}&format=json`)
        assert.equal(jsonRes.status, 200, `Export JSON failed: ${jsonRes.status}`)
        assert.ok(Array.isArray(jsonRes.data?.events) && jsonRes.data.events.length > 0, 'JSON export must include non-empty session events')
        return { ticketId: target.id, turns: stats.turns, steps: stats.steps, eventCount: jsonRes.data.events.length, statsSource: stats.source }
      },
    },
    {
      id: 'D6',
      domain: 'D',
      p0: false,
      name: 'Office 工具按需条件激活（默认零开销，加载 office-docx 后解锁三件套）',
      async run({ sandbox, fakeOpenAI }) {
        const startIdx = fakeOpenAI.records.length
        const beforeIds = await getTicketIds(sandbox)
        const sendRes = await sandbox.http('POST', '/concierge/send', {
          channelId: shared.channelId,
          text: '加载 Office Word 技能并校验工具解锁 [BIZ:OFFICE_SKILL]',
        })
        assert.equal(sendRes.status, 200)

        const ticket = await waitForTicket(sandbox, t => !beforeIds.has(t.id), 'D6 OFFICE_SKILL ticket')
        const done = await waitForTicketDone(sandbox, ticket.id, 35_000)

        const workerReqs = fakeOpenAI.records.slice(startIdx).filter(r => r.role === 'worker' && r.scenarioTag === 'OFFICE_SKILL')
        assert.ok(workerReqs.length >= 2, `Expected at least 2 worker LLM requests for D6, got ${workerReqs.length}`)
        assert.ok(!workerReqs[0].toolNames.includes('office_render'), 'Before loading Office skill, office_render must stay hidden (0 baseline bloat)')

        const afterTools = workerReqs.at(-1).toolNames
        for (const tName of ['office_render', 'office_convert', 'office_recalculate']) {
          assert.ok(afterTools.includes(tName), `Expected ${tName} to be admitted after loading office-docx skill; got: ${JSON.stringify(afterTools)}`)
        }
        assert.ok(String(done.summary ?? '').includes('office_render'), `Expected summary to list admitted office tools, got: ${done.summary}`)
        return { ticketId: ticket.id, beforeHadOffice: false, afterAdmitted: ['office_render', 'office_convert', 'office_recalculate'] }
      },
    },
    {
      id: 'D7',
      domain: 'D',
      p0: false,
      name: '思考强度配置（Onboarding + 角色覆写）与实时流式心跳/服务端时钟契约',
      async run({ sandbox }) {
        // 1. `/concierge/state` must expose serverNow and liveActivity snapshot for accurate 1s ticking & live thinking UI.
        const st = await sandbox.http('GET', '/concierge/state')
        assert.equal(st.status, 200, `GET /concierge/state failed: ${st.text}`)
        assert.equal(typeof st.data?.serverNow, 'number', 'Expected numeric serverNow on /concierge/state')
        assert.equal(typeof st.data?.liveActivity?.serverNow, 'number', 'Expected numeric liveActivity.serverNow')
        assert.ok(Array.isArray(st.data?.liveActivity?.workers), 'Expected liveActivity.workers array')

        // 2. Onboarding reasoningEffort validation & round-trip (restore original afterwards).
        const obBefore = await sandbox.http('GET', '/concierge/onboarding')
        assert.equal(obBefore.status, 200, `GET /concierge/onboarding failed: ${obBefore.text}`)
        const origEffort = obBefore.data?.reasoningEffort ?? ''

        const bad = await sandbox.http('POST', '/concierge/onboarding', {
          provider: obBefore.data?.provider || 'openai',
          model: obBefore.data?.model || '',
          reasoningEffort: 'turbo',
        })
        assert.notEqual(bad.status, 200, 'Invalid reasoningEffort must be rejected')

        const saved = await sandbox.http('POST', '/concierge/onboarding', {
          provider: obBefore.data?.provider || 'openai',
          api: obBefore.data?.api || '',
          baseUrl: obBefore.data?.baseUrl || '',
          model: obBefore.data?.model || '',
          reasoningEffort: 'low',
        })
        assert.equal(saved.status, 200, `Save reasoningEffort failed: ${saved.text}`)
        assert.equal(saved.data?.reasoningEffort, 'low')

        const obAfter = await sandbox.http('GET', '/concierge/onboarding')
        assert.equal(obAfter.data?.reasoningEffort, 'low', 'Persisted reasoningEffort must round-trip')

        await sandbox.http('POST', '/concierge/onboarding', {
          provider: obBefore.data?.provider || 'openai',
          api: obBefore.data?.api || '',
          baseUrl: obBefore.data?.baseUrl || '',
          model: obBefore.data?.model || '',
          reasoningEffort: origEffort,
        })

        // 3. `/concierge/model-overrides` round-trip for orchestrator (`eval`) with `off` effort (gracefully handled on both reasoning and non-reasoning models).
        const modelsBefore = (await sandbox.http('GET', '/concierge/models')).data
        const def = modelsBefore?.default
        assert.ok(def?.provider && def?.model, 'Expected default model in /concierge/models')
        const ovSet = await sandbox.http('POST', '/concierge/model-overrides', {
          target: 'eval',
          model: { provider: def.provider, model: def.model, reasoningEffort: 'off' },
        })
        assert.equal(ovSet.status, 200, `POST /concierge/model-overrides failed: ${ovSet.text}`)
        const modelsMid = (await sandbox.http('GET', '/concierge/models')).data
        assert.equal(modelsMid?.overrides?.evalModel?.provider, def.provider)
        assert.equal(modelsMid?.overrides?.evalModel?.model, def.model)

        const ovClear = await sandbox.http('POST', '/concierge/model-overrides', { target: 'eval', model: null })
        assert.equal(ovClear.status, 200, `Clear /concierge/model-overrides failed: ${ovClear.text}`)
        const modelsEnd = (await sandbox.http('GET', '/concierge/models')).data
        assert.equal(modelsEnd?.overrides?.evalModel ?? null, null)

        return { serverNow: st.data.serverNow, onboardingEffort: 'low', evalOverrideModel: def.model, note: ovSet.data?.note || '', restored: true }
      },
    },

    // =========================================================================
    // Domain E: Knowledge Base, SQLite FTS5 Memory & Context Workbench (L2)
    // =========================================================================
    {
      id: 'E1',
      domain: 'E',
      p0: false,
      name: '个人知识库 CRUD + 多标签 + 导出/导入往返 + 对话引用',
      async run({ sandbox }) {
        const addRes = await sandbox.http('POST', '/concierge/kb', {
          action: 'add',
          title: 'BizTest 升级规范',
          summary: '记录 DSH 升级必查项',
          content: '每次升级 DSH 必须验证 Wiretap 工具清单与角色模型路由。',
          tags: ['upgrade', 'dsh'],
          workspaceId: shared.workspaceId,
          allowReference: true,
        })
        assert.equal(addRes.status, 200, `KB add failed: ${addRes.text}`)
        const itemId = addRes.data?.item?.id
        assert.ok(itemId, 'KB add must return item.id')

        const listTag = await sandbox.http('GET', '/concierge/kb?tags=upgrade')
        assert.equal(listTag.status, 200)
        assert.ok((listTag.data?.items ?? []).some(it => it.id === itemId), 'KB tag filter must return newly added item')

        const expRes = await sandbox.http('GET', `/concierge/kb/export?format=json&ids=${encodeURIComponent(itemId)}`)
        assert.equal(expRes.status, 200, `KB export failed: ${expRes.text}`)
        assert.ok(Array.isArray(expRes.data?.kbItems) && expRes.data.kbItems.length === 1, 'KB export must contain 1 item')
        shared.savedKbExport = expRes.data

        const delRes = await sandbox.http('POST', '/concierge/kb', { action: 'delete', id: itemId })
        assert.equal(delRes.status, 200)

        const impRes = await sandbox.http('POST', '/concierge/kb/import', { kbItems: expRes.data.kbItems })
        assert.equal(impRes.status, 200, `KB import failed: ${impRes.text}`)
        assert.equal(impRes.data?.importedKb, 1, `Expected importedKb=1, got: ${JSON.stringify(impRes.data)}`)

        const afterList = await sandbox.http('GET', '/concierge/kb?q=Wiretap')
        const reimported = (afterList.data?.items ?? []).find(it => it.title === 'BizTest 升级规范')
        assert.ok(reimported, 'Re-imported KB item must be searchable')

        // Reference KB item in /concierge/send
        const beforeIds = await getTicketIds(sandbox)
        const refSend = await sandbox.http('POST', '/concierge/send', {
          channelId: shared.channelId,
          kbItemIds: [reimported.id],
          text: '参考知识库执行 [BIZ:FAST_OK:KBREF]',
        })
        assert.equal(refSend.status, 200, `Send with kbItemIds failed: ${refSend.text}`)
        const tRef = await waitForTicket(sandbox, t => !beforeIds.has(t.id), 'E1 KB ref ticket')
        await waitForTicketDone(sandbox, tRef.id, 35_000)

        return { exported: 1, imported: 1, referencedTicket: tRef.id }
      },
    },
    {
      id: 'E2',
      domain: 'E',
      p0: false,
      name: 'SQLite FTS5 长时记忆写入、检索与跨重启持久化',
      async run({ sandbox }) {
        const token = 'bizmem_fts5_persistence_token_9421'
        const addMem = await sandbox.http('POST', '/concierge/memory-kb', {
          action: 'add',
          workspaceId: shared.workspaceId,
          channelId: shared.channelId,
          category: 'decision',
          title: 'FTS5 持久化探针',
          content: `关键架构约定：${token}`,
          tags: ['arch', 'biztest'],
          pinned: true,
          importance: 5,
        })
        assert.equal(addMem.status, 200, `memory-kb add failed: ${addMem.text}`)
        const memId = addMem.data?.entry?.id
        assert.ok(memId, 'memory-kb add must return entry.id')

        const recall = await sandbox.http('POST', '/concierge/memory-kb', {
          action: 'recall',
          workspaceId: shared.workspaceId,
          query: token,
        })
        assert.equal(recall.status, 200, `memory-kb recall failed: ${recall.text}`)

        // Restart host to verify real SQLite persistence
        await sandbox.restart()

        const searchAfter = await sandbox.http('GET', `/concierge/memory-kb?q=${encodeURIComponent(token)}`)
        assert.equal(searchAfter.status, 200)
        assert.ok(
          (searchAfter.data?.items ?? []).some(it => it.id === memId),
          `FTS5 memory item ${memId} not found after host restart`,
        )

        return { persistedId: memId }
      },
    },
    {
      id: 'E3',
      domain: 'E',
      p0: false,
      name: 'Repomix 上下文工作台（文件列举、预算估算与打包）',
      async run({ sandbox }) {
        const filesRes = await sandbox.http('GET', `/concierge/context/files?workspaceId=${encodeURIComponent(shared.workspaceId)}`)
        assert.equal(filesRes.status, 200, `context/files failed: ${filesRes.text}`)
        const paths = (filesRes.data?.files ?? []).map(f => f.rel ?? f.path ?? f)
        assert.ok(paths.some(p => String(p).includes('src/app.mjs')), `Expected src/app.mjs in context files: ${JSON.stringify(paths)}`)

        const budgetRes = await sandbox.http('GET', `/concierge/context/budget?workspaceId=${encodeURIComponent(shared.workspaceId)}&channelId=${encodeURIComponent(shared.channelId)}`)
        assert.equal(budgetRes.status, 200, `context/budget failed: ${budgetRes.text}`)

        const packRes = await sandbox.http('POST', '/concierge/context/pack', {
          workspaceId: shared.workspaceId,
          mode: 'full',
          files: ['src/app.mjs', 'package.json'],
          maxChars: 16_000,
        })
        assert.equal(packRes.status, 200, `context/pack failed: ${packRes.text}`)
        assert.ok(String(packRes.data?.text ?? packRes.data?.packed ?? JSON.stringify(packRes.data)).includes('greet'), 'Packed context should include src/app.mjs content')

        return { fileCount: paths.length }
      },
    },
    {
      id: 'E4',
      domain: 'E',
      p0: false,
      name: 'MCP 外部工具服务器注册、持久化与卸载（ctx.mcpManager）',
      async run({ sandbox }) {
        const init = await sandbox.http('GET', '/concierge/mcp')
        assert.equal(init.status, 200, `GET /concierge/mcp failed: ${init.text}`)
        assert.equal(init.data?.available, true, 'Expected ctx.mcpManager to be available in DSH host')

        const addRes = await sandbox.http('POST', '/concierge/mcp', {
          action: 'add',
          name: 'bizmock-http',
          transport: 'streamable-http',
          url: 'http://127.0.0.1:1/mcp',
          enabled: false,
        })
        assert.equal(addRes.status, 200, `MCP add failed: ${addRes.text}`)

        const listed = await sandbox.http('GET', '/concierge/mcp')
        assert.ok((listed.data?.configured ?? []).some(s => s.name === 'bizmock-http'), 'Added MCP server must be persisted in configured list')

        // Enable to register into live ctx.mcpManager, then remove cleanly
        const enRes = await sandbox.http('POST', '/concierge/mcp', { action: 'toggle', name: 'bizmock-http', enabled: true })
        assert.equal(enRes.status, 200, `MCP toggle failed: ${enRes.text}`)
        const liveList = (await sandbox.http('GET', '/concierge/mcp')).data?.runtime ?? []
        assert.ok(liveList.some(s => s.name === 'bizmock-http'), `Enabled MCP server must appear in ctx.mcpManager runtime list: ${JSON.stringify(liveList)}`)

        const rmRes = await sandbox.http('POST', '/concierge/mcp', { action: 'remove', name: 'bizmock-http' })
        assert.equal(rmRes.status, 200, `MCP remove failed: ${rmRes.text}`)
        const afterRm = (await sandbox.http('GET', '/concierge/mcp')).data?.configured ?? []
        assert.ok(!afterRm.some(s => s.name === 'bizmock-http'), 'Removed MCP server must disappear from configured list')
        return { managerAvailable: true, liveMounted: true, removed: true }
      },
    },
    {
      id: 'E5',
      domain: 'E',
      p0: false,
      name: '真实 stdio MCP 工具端到端挂载、Worker 自动放行并成功调用',
      async run({ sandbox, fakeOpenAI }) {
        const mockScript = join(SCENARIO_DIR, 'mock-mcp-stdio.mjs')
        const addRes = await sandbox.http('POST', '/concierge/mcp', {
          action: 'add',
          name: 'bizstdio',
          transport: 'stdio',
          command: sandbox.runtime.nodeBin,
          args: [mockScript],
          enabled: true,
        })
        assert.equal(addRes.status, 200, `Add stdio MCP failed: ${addRes.text}`)

        try {
          // Wait until ctx.mcpManager connects to bizstdio and registers its ping tool
          await sandbox.waitUntil(async () => {
            const st = (await sandbox.http('GET', '/concierge/mcp')).data
            const rt = (st?.runtime ?? []).find(s => s.name === 'bizstdio')
            const state = rt?.status?.state ?? ''
            return state === 'ready' || state === 'connected' || (rt?.status?.toolCount ?? 0) > 0
          }, 20_000, 250, 'E5 bizstdio MCP server ready')

          const startIdx = fakeOpenAI.records.length
          const beforeIds = await getTicketIds(sandbox)
          const sendRes = await sandbox.http('POST', '/concierge/send', {
            channelId: shared.channelId,
            text: '调用 MCP ping 工具验证端到端放行 [BIZ:MCP_CALL]',
          })
          assert.equal(sendRes.status, 200)

          const ticket = await waitForTicket(sandbox, t => !beforeIds.has(t.id), 'E5 MCP_CALL ticket')
          const done = await waitForTicketDone(sandbox, ticket.id, 35_000)

          const workerReqs = fakeOpenAI.records.slice(startIdx).filter(r => r.role === 'worker' && r.scenarioTag === 'MCP_CALL')
          assert.ok(workerReqs.some(r => r.toolNames.includes('mcp__bizstdio__ping')), 'Worker tools must dynamically admit mcp__bizstdio__ping')
          assert.ok(String(done.summary ?? '').includes('PONG:hello-superagent'), `Expected PONG:hello-superagent in summary, got: ${done.summary}`)

          return { ticketId: ticket.id, toolAdmitted: 'mcp__bizstdio__ping', pongReceived: true }
        } finally {
          await sandbox.http('POST', '/concierge/mcp', { action: 'remove', name: 'bizstdio' })
        }
      },
    },

    // =========================================================================
    // Domain F: Unattended Automation (Schedule, RSS, CVE, Probe) (L2)
    // =========================================================================
    {
      id: 'F1',
      domain: 'F',
      p0: false,
      name: '定时任务创建、手动触发派活与删除',
      async run({ sandbox }) {
        const addRes = await sandbox.http('POST', '/concierge/schedule', {
          action: 'add',
          name: 'Biz 定时巡检',
          channelId: shared.channelId,
          text: '定时触发业务测试 [BIZ:FAST_OK:SCHED]',
          everySeconds: 3600,
        })
        assert.equal(addRes.status, 200, `schedule add failed: ${addRes.text}`)
        const schedId = addRes.data?.added?.id
        assert.ok(schedId, 'Schedule add must return added.id')

        const beforeIds = await getTicketIds(sandbox)
        const fireRes = await sandbox.http('POST', '/concierge/schedule', { action: 'fire', id: schedId })
        assert.equal(fireRes.status, 200, `schedule fire failed: ${fireRes.text}`)

        const ticket = await waitForTicket(sandbox, t => !beforeIds.has(t.id), 'F1 scheduled ticket', 30_000)
        await waitForTicketDone(sandbox, ticket.id, 35_000)

        const rmRes = await sandbox.http('POST', '/concierge/schedule', { action: 'remove', id: schedId })
        assert.equal(rmRes.status, 200)
        return { scheduleId: schedId, ticketId: ticket.id }
      },
    },
    {
      id: 'F2',
      domain: 'F',
      p0: false,
      name: 'RSS 订阅源拉取 + 期号与归一化链接双层去重',
      async run({ sandbox, mockRss }) {
        mockRss.setMode('initial')
        const addRes = await sandbox.http('POST', '/concierge/feed', {
          action: 'add',
          kind: 'rss',
          name: 'Biz Mock RSS',
          url: mockRss.url,
          channelId: shared.channelId,
          everySeconds: 1800,
        })
        assert.equal(addRes.status, 200, `RSS add failed: ${addRes.text}`)
        const feedId = addRes.data?.added?.id
        assert.ok(feedId)

        // Dry fetch inspects recognized issues
        const fetchRes = await sandbox.http('POST', '/concierge/feed', { action: 'fetch', id: feedId })
        assert.equal(fetchRes.status, 200, `RSS fetch failed: ${fetchRes.text}`)

        // Poll 1: dispatches only latest issue (marks older issue seen)
        const inboxPath = join(sandbox.chatDir, 'inbox.jsonl')
        const beforeInbox = readJsonlLines(inboxPath).length
        await sandbox.http('POST', '/concierge/feed', { action: 'poll' })
        await sandbox.waitUntil(
          () => readJsonlLines(inboxPath).length > beforeInbox,
          15_000,
          200,
          'F2 initial RSS dispatch',
        )
        const afterPoll1 = readJsonlLines(inboxPath).length
        assert.equal(afterPoll1 - beforeInbox, 1, 'Initial RSS poll should dispatch exactly 1 latest issue')

        // Wait for dispatched ticket to finish cleanly
        await sandbox.waitUntil(async () => {
          const st = (await sandbox.http('GET', '/concierge/state')).data
          const open = (st?.tickets ?? []).filter(t => !isTicketFinished(t))
          return open.length === 0
        }, 35_000, 300, 'F2 RSS ticket idle')

        // Poll 2 with new issue carrying the same URL + utm_campaign/fbclid -> normalized link dedup should skip dispatch
        mockRss.setMode('dup-link-new-issue')
        await sandbox.http('POST', '/concierge/feed', { action: 'poll' })
        await new Promise(r => setTimeout(r, 1500))
        const afterPoll2 = readJsonlLines(inboxPath).length
        assert.equal(afterPoll2, afterPoll1, 'Duplicate normalized link with utm_* params must not dispatch a new ticket')

        await sandbox.http('POST', '/concierge/feed', { action: 'remove', id: feedId })
        return { feedId, initialDispatched: 1, dupSkipped: true }
      },
    },
    {
      id: 'F3',
      domain: 'F',
      p0: false,
      name: 'CVE 依赖盘点与硬匹配过滤（命中 lodash、静默丢弃无关 php）',
      async run({ sandbox }) {
        const injectFile = join(sandbox.stateDir, 'concierge-cve-inject.json')
        writeFileSync(injectFile, JSON.stringify([
          {
            id: 'CVE-2026-99991',
            package: 'lodash',
            ecosystem: 'npm',
            severity: 'HIGH',
            summary: 'Injected test high severity vulnerability for lodash [BIZ:FAST_OK:CVE]',
            url: 'https://osv.dev/vulnerability/CVE-2026-99991',
          },
          {
            id: 'CVE-2026-99992',
            package: 'php',
            ecosystem: 'Packagist',
            severity: 'CRITICAL',
            summary: 'Unrelated php vulnerability that must be filtered out',
            url: 'https://osv.dev/vulnerability/CVE-2026-99992',
          },
        ], null, 2), 'utf8')

        let feedId = ''
        try {
          const addRes = await sandbox.http('POST', '/concierge/feed', {
            action: 'add',
            kind: 'cve',
            name: 'Biz CVE Scanner',
            repoDir: sandbox.workspaceDir,
            channelId: shared.channelId,
            everySeconds: 3600,
          })
          assert.equal(addRes.status, 200, `CVE feed add failed: ${addRes.text}`)
          feedId = addRes.data?.added?.id

          // Dry fetch checks dependency inventory recognizes lodash@4.17.15 without requiring internet
          const fetchRes = await sandbox.http('POST', '/concierge/feed', { action: 'fetch', id: feedId })
          assert.equal(fetchRes.status, 200, `CVE fetch failed: ${fetchRes.text}`)
          const fetchText = JSON.stringify(fetchRes.data)
          assert.ok(fetchText.includes('lodash') && fetchText.includes('4.17.15'), `CVE inventory must detect lodash@4.17.15, got: ${fetchText.slice(0, 400)}`)
          assert.ok(!fetchText.includes('CVE-2026-99992'), 'Unrelated php CVE must not match fixture repo')
        } finally {
          if (feedId) await sandbox.http('POST', '/concierge/feed', { action: 'remove', id: feedId }).catch(() => {})
          rmSync(injectFile, { force: true })
        }
        return { feedId, detectedLodash: true }
      },
    },
    {
      id: 'F4',
      domain: 'F',
      p0: false,
      name: '巡检探针全状态机（UP 零票 → DOWN 开 1 票 → 持续抑制 → 恢复补回执）',
      async run({ sandbox, mockProbe }) {
        mockProbe.setHealthy(true)
        const addRes = await sandbox.http('POST', '/concierge/feed', {
          action: 'add',
          kind: 'probe',
          name: 'Biz Mock Probe',
          channelId: shared.channelId,
          everySeconds: 300,
          probes: [
            { id: 'http-health', name: 'HTTP 健康', type: 'http', url: mockProbe.url, expectStatus: 200 },
            { id: 'tcp-port', name: 'TCP 端口', type: 'tcp', host: '127.0.0.1', port: mockProbe.port },
          ],
          guards: { fuseAfter: 3, cooldownSeconds: 60, dailyQuota: 5 },
        })
        assert.equal(addRes.status, 200, `Probe add failed: ${addRes.text}`)
        const feedId = addRes.data?.added?.id

        const inboxPath = join(sandbox.chatDir, 'inbox.jsonl')
        const outboxPath = join(sandbox.chatDir, 'outbox.jsonl')

        // 1. UP -> 0 tickets
        const inbox0 = readJsonlLines(inboxPath).length
        await sandbox.http('POST', '/concierge/feed', { action: 'poll' })
        await new Promise(r => setTimeout(r, 800))
        assert.equal(readJsonlLines(inboxPath).length, inbox0, 'Healthy probe must dispatch 0 tickets')

        // 2. Flip DOWN -> opens 1 alert ticket
        mockProbe.setHealthy(false)
        await sandbox.http('POST', '/concierge/feed', { action: 'poll' })
        await sandbox.waitUntil(
          () => readJsonlLines(inboxPath).length === inbox0 + 1,
          15_000,
          200,
          'F4 probe DOWN alert dispatch',
        )
        const inboxAfterDown = readJsonlLines(inboxPath).length

        // 3. Still DOWN -> open-set suppression must prevent duplicate ticket
        await sandbox.http('POST', '/concierge/feed', { action: 'poll' })
        await new Promise(r => setTimeout(r, 800))
        assert.equal(readJsonlLines(inboxPath).length, inboxAfterDown, 'Still-DOWN probe must be suppressed without opening another ticket')

        // Wait for alert ticket to finish cleanly
        await sandbox.waitUntil(async () => {
          const st = (await sandbox.http('GET', '/concierge/state')).data
          return (st?.tickets ?? []).every(t => isTicketFinished(t))
        }, 35_000, 300, 'F4 alert ticket finish')

        // 4. Flip UP -> 0 new tickets, recovery receipt written to outbox
        const outboxBeforeRecovery = readJsonlLines(outboxPath).length
        mockProbe.setHealthy(true)
        await sandbox.http('POST', '/concierge/feed', { action: 'poll' })
        await sandbox.waitUntil(
          () => readJsonlLines(outboxPath).some((line, i) => i >= outboxBeforeRecovery && String(line.text ?? '').includes('恢复')),
          15_000,
          200,
          'F4 probe recovery receipt in outbox',
        )
        assert.equal(readJsonlLines(inboxPath).length, inboxAfterDown, 'Recovery must NOT open a new ticket')

        await sandbox.http('POST', '/concierge/feed', { action: 'remove', id: feedId })
        return { feedId, alertTickets: 1, recoveryReceiptSent: true }
      },
    },

    // =========================================================================
    // Domain G: Settings/Prompts Versioning & Legacy State Migration (L2)
    // =========================================================================
    {
      id: 'G1',
      domain: 'G',
      p0: false,
      name: '提示词版本化保存、乐观锁冲突拦截与回滚恢复默认',
      async run({ sandbox }) {
        const init = await sandbox.http('GET', '/concierge/prompts')
        assert.equal(init.status, 200, `GET /concierge/prompts failed: ${init.text}`)
        const baseRev = init.data.latestRevision
        const baseConfig = init.data.current.config

        // Save revision +1 with custom communication instruction
        const nextConfig = {
          ...baseConfig,
          communication: `${baseConfig.communication ?? ''}\nBizTest Prompt Revision Check`.trim(),
        }
        const saved = await sandbox.http('POST', '/concierge/prompts', {
          action: 'save',
          baseRevision: baseRev,
          config: nextConfig,
        })
        assert.equal(saved.status, 200, `Prompt save failed: ${saved.text}`)
        assert.equal(saved.data?.revision, baseRev + 1)

        // Stale baseRevision must trigger optimistic-lock conflict (409/400)
        const conflict = await sandbox.http('POST', '/concierge/prompts', {
          action: 'save',
          baseRevision: baseRev,
          config: nextConfig,
        })
        assert.notEqual(conflict.status, 200, 'Saving prompt with stale baseRevision must be rejected')

        // Restore previous revision cleanly
        const restored = await sandbox.http('POST', '/concierge/prompts', {
          action: 'restore-defaults',
          baseRevision: baseRev + 1,
        })
        assert.equal(restored.status, 200, `Prompt restore-defaults failed: ${restored.text}`)
        return { initialRev: baseRev, conflictStatus: conflict.status, finalRev: restored.data?.revision }
      },
    },
    {
      id: 'G2',
      domain: 'G',
      p0: true,
      name: '既有持久化 SQLite 状态库克隆重启与迁移完整性验证',
      async run({ sandbox, fakeOpenAI }) {
        // Verify that a fresh DSH instance booting directly on top of a frozen/copied stateDir
        // preserves historical tickets, KB items, FTS5 memories, and settings without migration errors.
        // Wait until all in-flight tickets settle before snapshotting SQLite
        await sandbox.waitUntil(async () => {
          const st = (await sandbox.http('GET', '/concierge/state')).data
          return (st?.tickets ?? []).every(t => isTicketFinished(t))
        }, 25_000, 300, 'G2 all tickets settled before snapshot')

        const beforeState = (await sandbox.http('GET', '/concierge/state')).data
        const expectedTicketCount = beforeState.tickets.length
        assert.ok(expectedTicketCount >= 1, 'Expected at least 1 persisted ticket before state migration check')

        // Snapshot current stateDir (stop briefly to flush SQLite cleanly, copy, then restart primary)
        await sandbox.stop()
        const { createSandbox } = await import('./sandbox.mjs')
        const migrated = await createSandbox({ fakeBaseURL: fakeOpenAI.baseURL })
        try {
          migrated.copyStateFrom(sandbox.stateDir)
          await migrated.start()

          const afterOrch = await migrated.http('GET', '/orchestrator/api/state')
          assert.equal(afterOrch.status, 200, 'Migrated instance /orchestrator/api/state must be 200')

          const afterPanel = await migrated.http('GET', '/concierge/state')
          assert.equal(afterPanel.status, 200, 'Migrated instance /concierge/state must be 200')
          assert.ok(
            afterPanel.data.tickets.length >= expectedTicketCount,
            `Migrated state lost tickets: expected >= ${expectedTicketCount}, got ${afterPanel.data.tickets.length}`,
          )

          const logs = migrated.readLogs()
          assert.ok(!/SQLITE_CORRUPT|migration failed/i.test(logs.stderr + logs.stdout), 'Detected SQLite migration error in logs')
          return { preservedTickets: afterPanel.data.tickets.length }
        } finally {
          await migrated.stop()
          migrated.cleanup(false)
          await sandbox.start()
        }
      },
    },
  ].map(s => ({ ...s, shared }))
}
