/**
 * Safety net for the Concierge host plugin surface: locks the exact set of HTTP routes `apply()` registers,
 * verifies clean unregistration on fiber disposal, and guards the top-level exports imported by tests and callers.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import * as panel from '../src/concierge-panel.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const EXPECTED_ROUTES = [
  '/concierge',
  '/concierge/',
  '/concierge/answer',
  '/concierge/archive',
  '/concierge/archive/preflight',
  '/concierge/attachment',
  '/concierge/backup/export',
  '/concierge/backup/info',
  '/concierge/backup/restore',
  '/concierge/backup/snapshot',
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

  it('keeps the src/concierge-panel/ module graph acyclic', () => {
    const dir = join(ROOT, 'src', 'concierge-panel')
    const files = ['src/concierge-panel.ts', ...readdirSync(dir).filter(f => f.endsWith('.ts')).sort().map(f => `src/concierge-panel/${f}`)]
    const graph = new Map<string, string[]>()
    for (const rel of files) {
      const text = readFileSync(join(ROOT, rel), 'utf8')
      const deps: string[] = []
      for (const match of text.matchAll(/from\s+'(\.\/[^']+)'/g)) {
        const target = posix.normalize(posix.join(posix.dirname(rel), match[1]!))
        if (files.includes(target)) deps.push(target)
      }
      graph.set(rel, deps)
    }
    const state = new Map<string, number>()
    const cycles: string[][] = []
    const visit = (node: string, stack: string[]) => {
      state.set(node, 1)
      for (const next of graph.get(node) ?? []) {
        if (state.get(next) === 1) cycles.push([...stack.slice(stack.indexOf(next)), next])
        else if (!state.has(next)) visit(next, [...stack, next])
      }
      state.set(node, 2)
    }
    for (const rel of files) if (!state.has(rel)) visit(rel, [rel])
    expect(cycles).toEqual([])
  })
})
