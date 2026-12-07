import { describe, expect, it } from 'vitest'
import { buildReport, compareReports, formatDiffMarkdown } from '../scripts/biz-test/baseline.mjs'
import { startFakeOpenAI } from '../scripts/biz-test/fake-openai.mjs'

describe('business test baseline comparator', () => {
  const sampleBase = () => buildReport({
    meta: { commit: 'aaa111', dshVersion: '0.2.2-rc.5', nodeVersion: 'v24.23.0', platform: 'win32' },
    metrics: { coldBootMs: 3000, warmBootMs: 1000, mainPromptCharsMax: 10_000, workerPromptCharsMax: 35_000 },
    contracts: {
      routeStatus: { 'GET /concierge': 200, 'GET /orchestrator/api/state': 200 },
      mainTools: ['orchestrator_reply', 'orchestrator_route'],
      workerTools: ['edit', 'orchestrator_report', 'read', 'web_search', 'write'],
      mainModelsSeen: ['fake-eval'],
      workerModelsSeen: ['fake-worker'],
    },
    cases: [
      { id: 'A1', domain: 'A', p0: true, name: 'boot', status: 'pass', durationMs: 3000, llmCalls: 0 },
      { id: 'B1', domain: 'B', p0: true, name: 'dispatch', status: 'pass', durationMs: 2000, llmCalls: 3 },
    ],
  })

  it('reports zero regressions and unchanged domains when baseline and current match', () => {
    const base = sampleBase()
    const diff = compareReports(base, sampleBase())
    expect(diff.ok).toBe(true)
    expect(diff.regressions).toEqual([])
    expect(diff.warnings).toEqual([])
    expect(diff.unchangedDomains).toEqual(['A', 'B'])
    expect(formatDiffMarkdown(diff, 'v0.2.2-rc.5')).toContain('与基线完全一致')
  })

  it('flags route 401 changes, missing tools, role model fallback, and PASS->FAIL as blocking regressions', () => {
    const base = sampleBase()
    const curr = sampleBase()
    curr.contracts.routeStatus['GET /concierge'] = 401
    curr.contracts.workerTools = ['edit', 'orchestrator_report', 'read', 'write']
    curr.contracts.workerModelsSeen = ['fake-default']
    curr.cases[1]!.status = 'fail'
    curr.cases[1]!.error = 'timeout'

    const diff = compareReports(base, curr)
    expect(diff.ok).toBe(false)
    expect(diff.regressions.map(r => r.category).sort()).toEqual(['case', 'models', 'route', 'tools'])
    const md = formatDiffMarkdown(diff, 'pre-upgrade')
    expect(md).toContain('阻断')
    expect(md).toContain('web_search')
    expect(md).toContain('401')
  })

  it('flags prompt char growth, unexpected new tools, and slow boot as non-blocking drift warnings', () => {
    const base = sampleBase()
    const curr = sampleBase()
    curr.metrics.workerPromptCharsMax = 41_000
    curr.metrics.coldBootMs = 5500
    curr.contracts.workerTools = [...curr.contracts.workerTools, 'apply_patch']

    const diff = compareReports(base, curr)
    expect(diff.ok).toBe(true)
    expect(diff.warnings.map(w => w.category).sort()).toEqual(['perf', 'prompt', 'tools'])
  })
})

describe('fake OpenAI wiretap server', () => {
  it('records model, tools, system chars, and routes main/worker tool calls deterministically', async () => {
    const srv = await startFakeOpenAI()
    try {
      const modelsRes = await fetch(`${srv.baseURL}/models`)
      expect(modelsRes.status).toBe(200)
      const modelsData = await modelsRes.json() as { data: { id: string }[] }
      expect(modelsData.data.map(m => m.id)).toContain('fake-eval')

      const mainRes = await fetch(`${srv.baseURL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-key-999' },
        body: JSON.stringify({
          model: 'fake-eval',
          stream: false,
          tools: [
            { type: 'function', function: { name: 'orchestrator_route' } },
            { type: 'function', function: { name: 'orchestrator_reply' } },
          ],
          messages: [
            { role: 'system', content: 'You are the orchestrator.' },
            { role: 'user', content: JSON.stringify({ trigger_id: 'trg-1', text: 'do work [BIZ:EDIT_OK]', next_action: 'Route it' }) },
          ],
        }),
      })
      expect(mainRes.status).toBe(200)
      const mainJson = await mainRes.json() as { choices: { message: { tool_calls: { function: { name: string } }[] } }[] }
      expect(mainJson.choices[0]!.message.tool_calls[0]!.function.name).toBe('orchestrator_route')

      const summary = srv.summarizeContracts()
      expect(summary.mainModelsSeen).toEqual(['fake-eval'])
      expect(summary.mainTools).toEqual(['orchestrator_reply', 'orchestrator_route'])
      expect(summary.mainPromptCharsMax).toBe('You are the orchestrator.'.length)
    } finally {
      await srv.close()
    }
  })
})
