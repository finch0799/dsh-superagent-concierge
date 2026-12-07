/**
 * Programmable Fake OpenAI-Compatible HTTP Server + Request Wiretap for deterministic E2E business testing.
 *
 * Capabilities:
 * - Serves `/v1/models` and `/v1/chat/completions` (both `stream: true` SSE and `stream: false` JSON).
 * - Wiretaps every incoming LLM request: role (`main` | `worker` | `subagent`), model, reasoningEffort,
 *   tool list, system prompt char length, auth header, latency, HTTP status, and scenario tag.
 * - Deterministically drives DSH Main Session (`orchestrator_route` / `orchestrator_reply`) and Worker Session
 *   (`write` / `orchestrator_report` / subagent spawn) based on explicit `[BIZ:...]` tags in prompts, with
 *   programmable fault injection (429 transient retry, 413 context window exceeded, artificial delay).
 */
import { createServer } from 'node:http'

function flattenContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(part => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object' && typeof part.text === 'string') return part.text
      return ''
    })
    .join('\n')
}

function extractToolNames(tools) {
  if (!Array.isArray(tools)) return []
  return tools
    .map(t => t?.function?.name ?? t?.name ?? '')
    .filter(Boolean)
    .sort()
}

function classifyRole(toolNames, systemText) {
  const set = new Set(toolNames)
  if (set.has('orchestrator_route') || set.has('orchestrator_eval_decide')) return 'main'
  if (set.has('orchestrator_report') || set.has('orchestrator_ack')) return 'worker'
  if (/subagent|child agent/i.test(systemText)) return 'subagent'
  return 'subagent'
}

function extractSystemChars(messages) {
  let chars = 0
  for (const m of messages ?? []) {
    if (m?.role === 'system' || m?.role === 'developer') {
      chars += flattenContent(m.content).length
    }
  }
  return chars
}

function findTag(text) {
  const m = /\[BIZ:([A-Z0-9_]+)(?::([^\]]*))?\]/.exec(text || '')
  if (!m) return null
  return { tag: m[1], arg: m[2] ?? '' }
}

function extractJsonObjects(text) {
  const out = []
  const raw = String(text || '')
  let depth = 0
  let start = -1
  let inStr = false
  let esc = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (inStr) {
      if (esc) { esc = false; continue }
      if (ch === '\\') { esc = true; continue }
      if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0 && start >= 0) {
        const slice = raw.slice(start, i + 1)
        try {
          const obj = JSON.parse(slice)
          if (obj && typeof obj === 'object') out.push(obj)
        } catch { /* ignore non-JSON braces */ }
        start = -1
      }
    }
  }
  return out
}

function toolResultSucceeded(messages, toolName) {
  const callIds = new Set()
  for (const m of messages) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.function?.name === toolName && tc?.id) callIds.add(tc.id)
      }
    }
  }
  if (!callIds.size) return false
  for (const m of messages) {
    if (m.role === 'tool' && callIds.has(m.tool_call_id)) return true
  }
  return false
}

function lastUserMessagesSinceLastAssistant(messages) {
  const recent = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'assistant') break
    if (m.role === 'user') recent.unshift(flattenContent(m.content))
  }
  return recent
}

function allText(messages) {
  return (messages ?? []).map(m => flattenContent(m.content)).join('\n')
}

function latestToolResult(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'tool') return messages[i]
    if (messages[i]?.role === 'user') return null
  }
  return null
}

function lastAssistantToolNames(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'assistant') {
      return (m.tool_calls ?? []).map(tc => tc?.function?.name).filter(Boolean)
    }
  }
  return []
}

function writeSseResponse(res, { id, model, content, toolCalls }) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  const created = Math.floor(Date.now() / 1000)
  const send = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`)

  if (toolCalls?.length) {
    send({
      id, object: 'chat.completion.chunk', created, model,
      choices: [{
        index: 0,
        delta: {
          role: 'assistant',
          content: content || null,
          tool_calls: toolCalls.map((tc, index) => ({
            index,
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          })),
        },
        finish_reason: null,
      }],
    })
    send({
      id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
    })
  } else {
    send({
      id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta: { role: 'assistant', content: content || 'Done.' }, finish_reason: null }],
    })
    send({
      id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    })
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

function writeJsonResponse(res, { id, model, content, toolCalls }) {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
  const created = Math.floor(Date.now() / 1000)
  const message = toolCalls?.length
    ? {
        role: 'assistant',
        content: content || null,
        tool_calls: toolCalls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        })),
      }
    : { role: 'assistant', content: content || 'Done.' }

  res.end(JSON.stringify({
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{
      index: 0,
      message,
      finish_reason: toolCalls?.length ? 'tool_calls' : 'stop',
    }],
    usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
  }))
}

/**
 * Starts the local Fake OpenAI-Compatible server with wiretap capture.
 */
export async function startFakeOpenAI(options = {}) {
  const models = options.models ?? ['fake-default', 'fake-eval', 'fake-worker']
  const records = []
  const faultState = new Map()
  const activeHolds = new Set()
  let seq = 0
  let callCounter = 0

  const nextCallId = prefix => `call_${prefix}_${++callCounter}`

  function decideMainTurn(messages, toolNames) {
    // If we just received a tool result, finish cleanly unless we rejected and still need to ignore.
    const recentTool = latestToolResult(messages)
    const lastTools = lastAssistantToolNames(messages)

    if (recentTool) {
      // If we just sent an answer for [BIZ:REJECT], now ignore the trigger.
      if (lastTools.includes('orchestrator_reply') && !lastTools.includes('orchestrator_route')) {
        // Find the most recent user message with trigger_id and [BIZ:REJECT]
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i].role === 'user') {
            const objs = extractJsonObjects(flattenContent(messages[i].content))
            const cand = objs.find(o => o.trigger_id && String(o.text ?? '').includes('[BIZ:REJECT]'))
            if (cand) {
              return {
                scenarioTag: 'REJECT',
                toolCalls: [{
                  id: nextCallId('route_ign'),
                  name: 'orchestrator_route',
                  arguments: {
                    decisions: [{
                      kind: 'ignore',
                      trigger_id: cand.trigger_id,
                      reason: '范围不明确，已先向用户回复说明',
                    }],
                  },
                }],
              }
            }
          }
        }
      }
      return { scenarioTag: 'MAIN_ACK', content: 'Handled.' }
    }

    const recentUsers = lastUserMessagesSinceLastAssistant(messages)
    const combinedRecent = recentUsers.join('\n')
    const objs = extractJsonObjects(combinedRecent)

    // 1. Worker attention relay -> forward question to human channel
    const attentionObj = objs.find(o => o.kind === 'worker_attention' && o.ticket?.id)
    if (attentionObj) {
      const ticketId = attentionObj.ticket.id
      const question = attentionObj.ticket?.attention?.question || '请选择实现方式？'
      return {
        scenarioTag: 'MAIN_ATTENTION',
        toolCalls: [{
          id: nextCallId('reply_att'),
          name: 'orchestrator_reply',
          arguments: {
            purpose: 'attention',
            ticket_id: ticketId,
            human_action: question,
            text: `需要你确认：${question}`,
          },
        }],
      }
    }

    // 2. Worker report relay (ready / failed / blocked / dropped) -> send result reply when ready
    const reportObj = objs.find(o => o.kind === 'worker_report' && o.ticket?.id)
    if (reportObj) {
      if (reportObj.state === 'ready') {
        const ticketId = reportObj.ticket.id
        const summary = String(reportObj.summary || '任务已完成').slice(0, 300)
        return {
          scenarioTag: 'MAIN_RESULT',
          toolCalls: [{
            id: nextCallId('reply_res'),
            name: 'orchestrator_reply',
            arguments: {
              purpose: 'result',
              ticket_id: ticketId,
              text: `已完成：${summary}`,
            },
          }],
        }
      }
      return { scenarioTag: `MAIN_REPORT_${String(reportObj.state || 'other').toUpperCase()}`, content: 'Noted worker report.' }
    }

    // 3. Follow-up notice -> worker handles it, main session stays quiet
    if (objs.some(o => o.kind === 'follow_up')) {
      return { scenarioTag: 'MAIN_FOLLOWUP', content: 'Worker handles follow-up.' }
    }

    // 4. Candidate triggers -> accept or reject
    const candidates = objs.filter(o => typeof o.trigger_id === 'string' && typeof o.next_action === 'string')
    if (candidates.length > 0) {
      // Check if any candidate is [BIZ:REJECT]: reply(answer) first, then ignore on next step
      const rejectCand = candidates.find(c => String(c.text ?? '').includes('[BIZ:REJECT]'))
      if (rejectCand) {
        return {
          scenarioTag: 'REJECT',
          toolCalls: [{
            id: nextCallId('reply_ans'),
            name: 'orchestrator_reply',
            arguments: {
              purpose: 'answer',
              trigger_id: rejectCand.trigger_id,
              text: '这条请求超出当前范围，请补充明确目标后再派发。',
            },
          }],
        }
      }

      const decisions = candidates.map((cand, idx) => {
        const rawText = String(cand.text ?? '')
        const parsedTag = findTag(rawText)
        const slugWords = (parsedTag?.tag || 'task').toLowerCase().replace(/[^a-z0-9]+/g, '-').split('-').filter(Boolean).slice(0, 2)
        const slug = slugWords.join('-') || 'task'
        const suffix = String(cand.trigger_id).replace(/[^a-z0-9]/gi, '').slice(-6).toLowerCase() || String(idx)
        return {
          kind: 'accept',
          trigger_id: cand.trigger_id,
          title: (parsedTag ? `Biz ${parsedTag.tag}` : rawText.replace(/\s+/g, ' ').trim().slice(0, 60)) || 'Biz Task',
          worktree_name: `biz-${slug}-${suffix}`.slice(0, 32).replace(/-+$/, ''),
          acknowledgement: `已接单，开始处理 ${parsedTag?.tag || '任务'}。`,
        }
      })
      const firstTag = findTag(String(candidates[0]?.text ?? ''))?.tag ?? 'GENERIC'
      return {
        scenarioTag: `MAIN_ACCEPT_${firstTag}`,
        toolCalls: [{
          id: nextCallId('route_acc'),
          name: 'orchestrator_route',
          arguments: { decisions },
        }],
      }
    }

    // Fallback for notices/handoffs
    void toolNames
    return { scenarioTag: 'MAIN_IDLE', content: 'Acknowledged.' }
  }

  function decideWorkerTurn(messages, toolNames, reqSignal) {
    const full = allText(messages)
    const tagInfo = findTag(full)
    const tag = tagInfo?.tag ?? 'FAST_OK'
    const recentTool = latestToolResult(messages)
    const recentUsers = lastUserMessagesSinceLastAssistant(messages).join('\n')

    // If worker already called orchestrator_report and got its tool result, finish turn
    if (recentTool && lastAssistantToolNames(messages).includes('orchestrator_report')) {
      return { scenarioTag: tag, content: 'Reported.' }
    }

    // Check fault injection tags
    if (tag === 'RETRY_429') {
      const key = `429:${tagInfo?.arg || 'default'}`
      const count = faultState.get(key) ?? 0
      if (count === 0) {
        faultState.set(key, 1)
        return {
          scenarioTag: tag,
          httpError: {
            status: 429,
            headers: { 'retry-after': '1' },
            body: { error: { message: 'Rate limit exceeded (simulated 429)', type: 'rate_limit_error', code: 'rate_limit_exceeded' } },
          },
        }
      }
    }

    if (tag === 'ERR_413') {
      return {
        scenarioTag: tag,
        httpError: {
          status: 413,
          body: { error: { message: 'Request too large: maximum context length exceeded', type: 'invalid_request_error', code: 'context_length_exceeded' } },
        },
      }
    }

    // [BIZ:OFFICE_SKILL] -> load office-docx skill, verify conditional office_* tools appear, then report ready
    if (tag === 'OFFICE_SKILL') {
      const loaded = toolResultSucceeded(messages, 'skill')
      if (!loaded && toolNames.includes('skill')) {
        return {
          scenarioTag: tag,
          toolCalls: [{
            id: nextCallId('skill_off'),
            name: 'skill',
            arguments: { name: 'office-docx' },
          }],
        }
      }
      const admitted = toolNames.filter(n => n.startsWith('office_'))
      return {
        scenarioTag: tag,
        toolCalls: [{
          id: nextCallId('rep_off'),
          name: 'orchestrator_report',
          arguments: {
            state: 'ready',
            summary: `Office skill loaded; admitted tools: ${admitted.join(', ') || 'none'}`,
          },
        }],
      }
    }

    // [BIZ:MCP_CALL] -> call dynamically admitted MCP tool `mcp__bizstdio__ping`, then report its output
    if (tag === 'MCP_CALL') {
      const mcpTool = toolNames.find(n => n.startsWith('mcp__bizstdio__'))
      const called = mcpTool && toolResultSucceeded(messages, mcpTool)
      if (mcpTool && !called) {
        return {
          scenarioTag: tag,
          toolCalls: [{
            id: nextCallId('mcp_ping'),
            name: mcpTool,
            arguments: { message: 'hello-superagent' },
          }],
        }
      }
      const lastResult = recentTool ? flattenContent(recentTool.content) : ''
      return {
        scenarioTag: tag,
        toolCalls: [{
          id: nextCallId('rep_mcp'),
          name: 'orchestrator_report',
          arguments: {
            state: 'ready',
            summary: `MCP tool ${mcpTool || 'missing'} returned: ${lastResult.slice(0, 200)}`,
          },
        }],
      }
    }

    // [BIZ:PERSISTENT_PWSH] -> run two sequential persistent pwsh calls proving env var + Set-Location persist across calls
    if (tag === 'PERSISTENT_PWSH') {
      let pwshDone = 0
      for (const m of messages) {
        if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue
        for (const tc of m.tool_calls) {
          if (tc.function?.name === 'pwsh' && messages.some(r => r.role === 'tool' && r.tool_call_id === tc.id)) {
            pwshDone++
          }
        }
      }
      if (pwshDone === 0 && toolNames.includes('pwsh')) {
        return {
          scenarioTag: tag,
          toolCalls: [{
            id: nextCallId('pwsh_p1'),
            name: 'pwsh',
            arguments: {
              command: '$env:BIZ_PERSIST_TOKEN = "sticky-42"; New-Item -ItemType Directory -Force -Path persist_sub | Out-Null; Set-Location persist_sub; Write-Output "STEP1_OK"',
            },
          }],
        }
      }
      if (pwshDone === 1 && toolNames.includes('pwsh')) {
        return {
          scenarioTag: tag,
          toolCalls: [{
            id: nextCallId('pwsh_p2'),
            name: 'pwsh',
            arguments: {
              command: 'Write-Output ("TOKEN=" + $env:BIZ_PERSIST_TOKEN + "|DIR=" + (Split-Path -Leaf (Get-Location)))',
            },
          }],
        }
      }
      const lastOut = recentTool ? flattenContent(recentTool.content) : ''
      const persisted = lastOut.includes('TOKEN=sticky-42|DIR=persist_sub')
      return {
        scenarioTag: tag,
        toolCalls: [{
          id: nextCallId('rep_ppwsh'),
          name: 'orchestrator_report',
          arguments: {
            state: persisted ? 'ready' : 'failed',
            summary: persisted
              ? 'PERSISTENT_PWSH_OK: TOKEN=sticky-42|DIR=persist_sub'
              : `PERSISTENT_PWSH_FAIL: ${lastOut.slice(0, 220)}`,
          },
        }],
      }
    }

    // [BIZ:EDIT_NON_GIT] -> write a file inside a non-git ticket workspace without git commit (tests workspaceChanges diff)
    if (tag === 'EDIT_NON_GIT') {
      const wrote = toolResultSucceeded(messages, 'write')
      if (!wrote && toolNames.includes('write')) {
        return {
          scenarioTag: tag,
          toolCalls: [{
            id: nextCallId('write_ng'),
            name: 'write',
            arguments: {
              file_path: 'notes/report.md',
              content: '# Non-Git Workspace Report\n\nLine 1: verified via workspaceChanges.\n',
            },
          }],
        }
      }
      return {
        scenarioTag: tag,
        toolCalls: [{
          id: nextCallId('rep_ng'),
          name: 'orchestrator_report',
          arguments: {
            state: 'ready',
            summary: '已在非 Git 工作目录写入 notes/report.md。',
          },
        }],
      }
    }

    // [BIZ:EDIT_OK] -> write clean JS file in cwd/worktree, commit on worktree branch, then report ready
    if (tag === 'EDIT_OK') {
      const wrote = toolResultSucceeded(messages, 'write')
      const shellTool = toolNames.find(n => n === 'pwsh' || n === 'bash')
      const committed = shellTool ? toolResultSucceeded(messages, shellTool) : true
      if (!wrote && toolNames.includes('write')) {
        const marker = tagInfo?.arg || 'ok'
        return {
          scenarioTag: tag,
          toolCalls: [{
            id: nextCallId('write_ok'),
            name: 'write',
            arguments: {
              file_path: 'src/app.mjs',
              content: `export const version = '1.0.1-${marker}'\nexport function greet(name) { return \`Hello, \${name}!\` }\n`,
            },
          }],
        }
      }
      if (!committed && shellTool) {
        return {
          scenarioTag: tag,
          toolCalls: [{
            id: nextCallId('commit_ok'),
            name: shellTool,
            arguments: {
              description: 'Stage and commit src/app.mjs in worktree',
              command: 'git add src/app.mjs; git commit -m "feat: biz edit ok"',
            },
          }],
        }
      }
      return {
        scenarioTag: tag,
        toolCalls: [{
          id: nextCallId('rep_ok'),
          name: 'orchestrator_report',
          arguments: {
            state: 'ready',
            summary: `已更新 src/app.mjs（marker=${tagInfo?.arg || 'ok'}）并通过检查。`,
          },
        }],
      }
    }

    // [BIZ:EDIT_BAD] -> write intentionally broken JS syntax, commit on worktree branch, so /concierge/verify fails red
    if (tag === 'EDIT_BAD') {
      const wrote = toolResultSucceeded(messages, 'write')
      const shellTool = toolNames.find(n => n === 'pwsh' || n === 'bash')
      const committed = shellTool ? toolResultSucceeded(messages, shellTool) : true
      if (!wrote && toolNames.includes('write')) {
        return {
          scenarioTag: tag,
          toolCalls: [{
            id: nextCallId('write_bad'),
            name: 'write',
            arguments: {
              file_path: 'src/app.mjs',
              content: 'export function broken( { return 123\n',
            },
          }],
        }
      }
      if (!committed && shellTool) {
        return {
          scenarioTag: tag,
          toolCalls: [{
            id: nextCallId('commit_bad'),
            name: shellTool,
            arguments: {
              description: 'Stage and commit intentionally broken src/app.mjs',
              command: 'git add src/app.mjs; git commit -m "chore: biz edit bad"',
            },
          }],
        }
      }
      return {
        scenarioTag: tag,
        toolCalls: [{
          id: nextCallId('rep_bad'),
          name: 'orchestrator_report',
          arguments: {
            state: 'ready',
            summary: '已写入 src/app.mjs（含故意语法错误用于最小回归闸测试）。',
          },
        }],
      }
    }

    // [BIZ:ASK_QUESTION] -> first turn asks with options; second turn (after answer) completes
    if (tag === 'ASK_QUESTION') {
      const alreadyBlocked = toolResultSucceeded(messages, 'orchestrator_report')
      if (!alreadyBlocked) {
        const objs = extractJsonObjects(full)
        const triggerObj = objs.find(o => typeof o.trigger_id === 'string')
        return {
          scenarioTag: tag,
          toolCalls: [{
            id: nextCallId('rep_blk'),
            name: 'orchestrator_report',
            arguments: {
              state: 'blocked',
              summary: '等待确认实现方案',
              human_action: '请选择实现方式？',
              ...(triggerObj?.trigger_id ? { question_for_trigger_id: triggerObj.trigger_id } : {}),
              answer_options: [
                { label: '方案A', detail: '快速路径', recommended: true },
                { label: '方案B', detail: '保守路径' },
              ],
            },
          }],
        }
      }
      const chosen = recentUsers.includes('方案A') ? '方案A' : (recentUsers.includes('方案B') ? '方案B' : '确认方案')
      return {
        scenarioTag: tag,
        toolCalls: [{
          id: nextCallId('rep_qa_done'),
          name: 'orchestrator_report',
          arguments: {
            state: 'ready',
            summary: `已按用户选择（${chosen}）完成任务。`,
          },
        }],
      }
    }

    // [BIZ:SUBAGENT_HOLD] -> spawn a subagent (if tool exists) and hold until cancelled by /concierge/stop
    if (tag === 'SUBAGENT_HOLD') {
      const subagentTool = toolNames.find(n => n === 'subagent' || n === 'spawn_subagent' || n === 'delegate')
      const alreadySpawned = subagentTool && toolResultSucceeded(messages, subagentTool)
      if (subagentTool && !alreadySpawned && !lastAssistantToolNames(messages).includes(subagentTool)) {
        return {
          scenarioTag: tag,
          toolCalls: [{
            id: nextCallId('sub_spawn'),
            name: subagentTool,
            arguments: {
              prompt: '[BIZ:HOLD_UNTIL_ABORT] Keep holding so parent stop tests subagent drain.',
              description: 'biz-test hold subagent',
            },
          }],
        }
      }
      return {
        scenarioTag: tag,
        holdMs: 30_000,
        reqSignal,
        toolCalls: [{
          id: nextCallId('rep_hold'),
          name: 'orchestrator_report',
          arguments: { state: 'ready', summary: 'Hold elapsed.' },
        }],
      }
    }

    // [BIZ:CONCURRENT] -> delay 1200ms so multiple @mentions queue against maxWorkers=3
    if (tag === 'CONCURRENT') {
      return {
        scenarioTag: tag,
        delayMs: 1200,
        toolCalls: [{
          id: nextCallId('rep_conc'),
          name: 'orchestrator_report',
          arguments: {
            state: 'ready',
            summary: `并发任务 ${tagInfo?.arg || ''} 已完成。`,
          },
        }],
      }
    }

    // Default FAST_OK (also used for schedule, RSS, CVE, probe, archive, etc.)
    return {
      scenarioTag: tag,
      toolCalls: [{
        id: nextCallId('rep_fast'),
        name: 'orchestrator_report',
        arguments: {
          state: 'ready',
          summary: `任务已完成（${tag}）。`,
        },
      }],
    }
  }

  function decideSubagentTurn(messages, reqSignal) {
    const full = allText(messages)
    if (full.includes('[BIZ:HOLD_UNTIL_ABORT]')) {
      return {
        scenarioTag: 'SUBAGENT_HOLD_CHILD',
        holdMs: 30_000,
        reqSignal,
        content: 'Subagent hold finished.',
      }
    }
    return { scenarioTag: 'SUBAGENT_FAST', content: 'Subagent completed.' }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')

    if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({
        object: 'list',
        data: models.map(id => ({ id, object: 'model', created: 1700000000, owned_by: 'biz-test' })),
      }))
      return
    }

    if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const rawBody = Buffer.concat(chunks).toString('utf8')
      let body
      try {
        body = JSON.parse(rawBody)
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Invalid JSON' } }))
        return
      }

      const startedAt = Date.now()
      const currentSeq = ++seq
      const messages = Array.isArray(body.messages) ? body.messages : []
      const toolNames = extractToolNames(body.tools)
      const systemChars = extractSystemChars(messages)
      const systemText = messages
        .filter(m => m.role === 'system' || m.role === 'developer')
        .map(m => flattenContent(m.content))
        .join('\n')
      const role = classifyRole(toolNames, systemText)
      const model = String(body.model ?? '')
      const reasoningEffort = body.reasoning_effort ?? body.reasoning?.effort ?? null
      const authHeader = String(req.headers.authorization ?? '')
      const stream = body.stream !== false

      const ac = new AbortController()
      const onClose = () => ac.abort()
      req.on('close', onClose)

      let plan
      if (role === 'main') plan = decideMainTurn(messages, toolNames)
      else if (role === 'worker') plan = decideWorkerTurn(messages, toolNames, ac.signal)
      else plan = decideSubagentTurn(messages, ac.signal)

      const pwshToolDef = Array.isArray(body.tools)
        ? body.tools.find(t => (t?.function?.name ?? t?.name) === 'pwsh')
        : null
      const pwshPersistent = /persistent PowerShell/i.test(String(pwshToolDef?.function?.description ?? pwshToolDef?.description ?? ''))

      const record = {
        seq: currentSeq,
        at: new Date().toISOString(),
        role,
        model,
        reasoningEffort,
        toolNames,
        toolCount: toolNames.length,
        pwshPersistent,
        systemChars,
        messageCount: messages.length,
        authKeyTail: authHeader.startsWith('Bearer ') ? authHeader.slice(-8) : '',
        authRaw: authHeader,
        scenarioTag: plan.scenarioTag ?? 'UNKNOWN',
        statusCode: plan.httpError ? plan.httpError.status : 200,
        aborted: false,
        durationMs: 0,
      }
      records.push(record)

      const waitMs = plan.holdMs ?? plan.delayMs ?? 0
      if (waitMs > 0) {
        const entry = { ac }
        activeHolds.add(entry)
        await new Promise(resolveWait => {
          const timer = setTimeout(resolveWait, waitMs)
          ac.signal.addEventListener('abort', () => {
            clearTimeout(timer)
            record.aborted = true
            resolveWait()
          }, { once: true })
        })
        activeHolds.delete(entry)
      }

      req.off('close', onClose)
      record.durationMs = Date.now() - startedAt

      if (ac.signal.aborted || res.destroyed || res.writableEnded) {
        record.aborted = true
        return
      }

      if (plan.httpError) {
        res.writeHead(plan.httpError.status, {
          'content-type': 'application/json; charset=utf-8',
          ...(plan.httpError.headers ?? {}),
        })
        res.end(JSON.stringify(plan.httpError.body))
        return
      }

      const payload = {
        id: `chatcmpl-biz-${currentSeq}`,
        model: model || models[0],
        content: plan.content ?? '',
        toolCalls: plan.toolCalls ?? null,
      }
      if (stream) writeSseResponse(res, payload)
      else writeJsonResponse(res, payload)
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: `Not found: ${req.method} ${url.pathname}` }))
  })

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  const baseURL = `http://127.0.0.1:${port}/v1`

  return {
    port,
    baseURL,
    records,
    resetFaults() { faultState.clear() },
    abortHolds() {
      for (const h of activeHolds) h.ac.abort()
      activeHolds.clear()
    },
    summarizeContracts() {
      const mainReqs = records.filter(r => r.role === 'main')
      const workerReqs = records.filter(r => r.role === 'worker')
      const latestMain = mainReqs.at(-1)
      const latestWorker = workerReqs.at(-1)
      return {
        totalRequests: records.length,
        mainRequests: mainReqs.length,
        workerRequests: workerReqs.length,
        subagentRequests: records.filter(r => r.role === 'subagent').length,
        mainModelsSeen: [...new Set(mainReqs.map(r => r.model).filter(Boolean))].sort(),
        workerModelsSeen: [...new Set(workerReqs.map(r => r.model).filter(Boolean))].sort(),
        mainTools: latestMain?.toolNames ?? [],
        workerTools: latestWorker?.toolNames ?? [],
        mainPromptCharsMax: mainReqs.reduce((m, r) => Math.max(m, r.systemChars), 0),
        workerPromptCharsMax: workerReqs.reduce((m, r) => Math.max(m, r.systemChars), 0),
      }
    },
    async close() {
      for (const h of activeHolds) h.ac.abort()
      activeHolds.clear()
      await new Promise(resolveClose => server.close(() => resolveClose()))
    },
  }
}
