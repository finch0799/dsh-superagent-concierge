/**
 * Safety net for the Concierge host plugin surface: locks the exact set of HTTP routes `apply()` registers,
 * verifies clean unregistration on fiber disposal, and guards the top-level exports imported by tests and callers.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as panel from '../src/concierge-panel.ts'

const EXPECTED_ROUTES = [
  '/concierge',
  '/concierge/',
  '/concierge/answer',
  '/concierge/archive',
  '/concierge/archive/preflight',
  '/concierge/attachment',
  '/concierge/branches',
  '/concierge/browse',
  '/concierge/cleanup',
  '/concierge/context/budget',
  '/concierge/context/files',
  '/concierge/context/pack',
  '/concierge/diff',
  '/concierge/directory-picker',
  '/concierge/events',
  '/concierge/executor/pause',
  '/concierge/executor/persistent-pwsh',
  '/concierge/executor/sandbox',
  '/concierge/feed',
  '/concierge/history-pending',
  '/concierge/kb',
  '/concierge/kb/export',
  '/concierge/kb/import',
  '/concierge/kb/organize',
  '/concierge/ledger',
  '/concierge/mcp',
  '/concierge/memory',
  '/concierge/memory-kb',
  '/concierge/messages',
  '/concierge/mkdir',
  '/concierge/model-overrides',
  '/concierge/models',
  '/concierge/onboarding',
  '/concierge/onboarding/test',
  '/concierge/open',
  '/concierge/pr',
  '/concierge/prefs',
  '/concierge/prepare',
  '/concierge/prompts',
  '/concierge/rollback',
  '/concierge/schedule',
  '/concierge/search',
  '/concierge/send',
  '/concierge/state',
  '/concierge/stop',
  '/concierge/store',
  '/concierge/studio/ask',
  '/concierge/studio/file',
  '/concierge/studio/files',
  '/concierge/system',
  '/concierge/system/restart',
  '/concierge/ticket',
  '/concierge/ticket/export',
  '/concierge/upload',
  '/concierge/verify',
  '/concierge/worktrees',
]

describe('concierge-panel route and export contract', () => {
  it('registers the exact expected set of /concierge routes once each and unregisters all of them on dispose', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-concierge-routes-'))
    const registered: string[] = []
    const active = new Set<string>()
    const ctx = new Context()
    ctx.reflect.provide('webServer', {
      port: 3082,
      register: ({ path }: { path: string }) => {
        registered.push(path)
        active.add(path)
        return () => { active.delete(path) }
      },
    })
    ctx.reflect.provide('orchestrator', {
      machine: { stateDir: dir },
      store: { tickets: { list: () => [] } },
      epoch: 1,
      archiving: false,
    })
    try {
      panel.apply(ctx, { dropDir: join(dir, 'drop'), conversation: 'ch-main', sender: 'tester' })
      expect(registered.length).toBe(new Set(registered).size)
      expect([...active].sort()).toEqual(EXPECTED_ROUTES)
      await ctx.fiber.dispose()
      expect([...active]).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps the plugin metadata and helper exports on the entry module', () => {
    expect(panel.name).toBe('dsh-superagent-concierge-panel')
    expect(panel.inject).toEqual(['orchestrator', 'webServer'])
    expect(typeof panel.apply).toBe('function')
    expect(typeof panel.applyAssistantStreamFrame).toBe('function')
    expect(typeof panel.nativeOpenSpec).toBe('function')
    expect(typeof panel.parseDailyAt).toBe('function')
    expect(typeof panel.reverseApplyUnifiedHunks).toBe('function')
    expect(typeof panel.safeColor).toBe('function')
    expect(typeof panel.sameSiteConcierge).toBe('function')
    expect(typeof panel.scheduleNextAt).toBe('function')
    expect(typeof panel.windowsExplorerTarget).toBe('function')
    expect(panel.VALID_REASONING_EFFORTS).toBeInstanceOf(Set)
  })
})
