/** Host half of the Concierge page: composes the panel modules and re-exports pure helpers for tests and callers.
 *
 *  A workspace binds one directory; a channel is either a group of roles or a direct message with one role. The roles are
 *  templates, not resident processes: a request becomes a Ticket whose Execution carries the role's prompt, and the reply
 *  comes back under that role's name.
 */
import type { Context } from '@deepseek-ai/cordis'
import { registerArchive } from './concierge-panel/archive.ts'
import { registerBackup } from './concierge-panel/backup.ts'
import { registerCleanup } from './concierge-panel/cleanup.ts'
import { createPanelContext } from './concierge-panel/context.ts'
import { registerEnv } from './concierge-panel/env.ts'
import { registerFeeds } from './concierge-panel/feeds.ts'
import { registerFiles } from './concierge-panel/files.ts'
import { registerPageRoutes, sameSiteConcierge } from './concierge-panel/http.ts'
import { registerKb } from './concierge-panel/kb.ts'
import { registerLive } from './concierge-panel/live.ts'
import { registerMcp } from './concierge-panel/mcp.ts'
import {
  VALID_REASONING_EFFORTS,
  applyAssistantStreamFrame,
  nativeOpenSpec,
  parseDailyAt,
  parsePorcelainStatus,
  reverseApplyUnifiedHunks,
  safeColor,
  scheduleNextAt,
  windowsExplorerTarget,
} from './concierge-panel/pure.ts'
import { registerRoundtables } from './concierge-panel/roundtables.ts'
import { registerSchedules } from './concierge-panel/schedules.ts'
import { registerSend } from './concierge-panel/send.ts'
import { registerStudio } from './concierge-panel/studio.ts'
import { registerSystem } from './concierge-panel/system.ts'
import type {
  Channel,
  CompletedLiveTrace,
  ConciergeHostConfig,
  EpochRecord,
  LivePulse,
  LiveToolStep,
  Role,
  UnifiedHunk,
  Workspace,
} from './concierge-panel/types.ts'
import { registerVerify } from './concierge-panel/verify.ts'
import { registerWorktree } from './concierge-panel/worktree.ts'

export {
  VALID_REASONING_EFFORTS,
  applyAssistantStreamFrame,
  nativeOpenSpec,
  parseDailyAt,
  parsePorcelainStatus,
  reverseApplyUnifiedHunks,
  safeColor,
  sameSiteConcierge,
  scheduleNextAt,
  windowsExplorerTarget,
}

export type {
  Channel,
  CompletedLiveTrace,
  ConciergeHostConfig,
  EpochRecord,
  LivePulse,
  LiveToolStep,
  Role,
  UnifiedHunk,
  Workspace,
}

export const name = 'dsh-superagent-concierge-panel'
export const inject = ['orchestrator', 'webServer']

export function apply(ctx: Context, config: ConciergeHostConfig): void {
  const panel = createPanelContext(ctx, config)
  registerPageRoutes(ctx)

  const env = registerEnv(panel)
  registerBackup(panel)
  const cleanup = registerCleanup(panel)
  const files = registerFiles(panel)
  registerMcp(panel)
  registerStudio(panel)
  const roundtables = registerRoundtables(panel)

  const verify = registerVerify(panel)
  const worktree = registerWorktree(panel, verify)
  panel.registerBootstrap(worktree.installPrepare)

  const schedules = registerSchedules(panel)
  const feeds = registerFeeds(panel, schedules)
  registerKb(panel, {
    env,
    syncWorkLedger: cleanup.syncWorkLedger,
    roundtables,
  })
  registerArchive(panel, { syncWorkLedger: cleanup.syncWorkLedger, memoryFile: roundtables.memoryFile })
  registerLive(panel, {
    readOnboardingSummary: env.readOnboardingSummary,
    verify,
    schedules,
    feeds,
  })
  registerSystem(panel, { env, schedules, feeds })
  registerSend(panel, {
    continuation: worktree.continuation,
    roundtables,
    resolveAttachmentPath: files.resolveAttachmentPath,
  })

  // Register SQLite teardown LAST so all web routes unregister before `memoryKb.close()` runs.
  ctx.effect(() => () => { panel.memoryKb.close() }, 'concierge: memory-kb lifecycle')
}
