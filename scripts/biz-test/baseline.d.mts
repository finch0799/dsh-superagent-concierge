export interface DiffItem {
  category: string
  id: string
  message: string
}

export interface BizCaseResult {
  id: string
  domain: string
  p0: boolean
  name: string
  status: 'pass' | 'fail' | 'skip'
  durationMs: number
  llmCalls: number
  error?: string
  detail?: Record<string, unknown>
}

export interface BizReport {
  schemaVersion: number
  generatedAt: string
  meta: Record<string, unknown>
  summary: { total: number; passed: number; failed: number; skipped: number }
  metrics: Record<string, number>
  contracts: {
    routeStatus: Record<string, number>
    mainTools: string[]
    workerTools: string[]
    mainModelsSeen: string[]
    workerModelsSeen: string[]
  }
  cases: BizCaseResult[]
}

export interface BizDiffResult {
  ok: boolean
  baselineMeta: Record<string, unknown>
  currentMeta: Record<string, unknown>
  regressions: DiffItem[]
  warnings: DiffItem[]
  improvements: DiffItem[]
  unchangedDomains: string[]
}

export declare function buildReport(input: {
  meta: Record<string, unknown>
  metrics: Record<string, number>
  contracts: BizReport['contracts']
  cases: BizCaseResult[]
}): BizReport

export declare function compareReports(
  baseline: BizReport,
  current: BizReport,
  thresholds?: { promptDriftRatio: number; bootDriftRatio: number; bootDriftMinMs: number },
): BizDiffResult

export declare function formatDiffMarkdown(diff: BizDiffResult, baselineLabel?: string): string
