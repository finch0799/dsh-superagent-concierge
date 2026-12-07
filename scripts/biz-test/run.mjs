#!/usr/bin/env node
/**
 * Business Test Suite Runner (L1 + L2) with Controllable Baseline Save & Upgrade Diff.
 *
 * Examples:
 *   node scripts/biz-test/run.mjs --save-baseline v0.2.2-rc.5
 *   node scripts/biz-test/run.mjs --compare v0.2.2-rc.5
 *   node scripts/biz-test/run.mjs --p0
 *   node scripts/biz-test/run.mjs --only A,B1,C2 --keep-sandbox
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { buildReport, compareReports, formatDiffMarkdown } from './baseline.mjs'
import { startFakeOpenAI } from './fake-openai.mjs'
import { startMockProbeTarget, startMockRssServer } from './mock-services.mjs'
import { createSandbox, REPO_ROOT } from './sandbox.mjs'
import { buildScenarios } from './scenarios.mjs'

function parseArgs(argv) {
  const args = {
    p0: false,
    portable: false,
    keepSandbox: false,
    only: null,
    saveBaseline: null,
    compare: null,
    outDir: join(REPO_ROOT, 'tests', 'biz-baselines', 'latest'),
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--p0') args.p0 = true
    else if (a === '--portable') args.portable = true
    else if (a === '--keep-sandbox') args.keepSandbox = true
    else if (a === '--only' && argv[i + 1]) args.only = argv[++i].split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    else if (a === '--save-baseline' && argv[i + 1]) args.saveBaseline = argv[++i].trim()
    else if (a === '--compare' && argv[i + 1]) args.compare = argv[++i].trim()
    else if (a === '--out' && argv[i + 1]) args.outDir = resolve(argv[++i])
  }
  return args
}

function currentGitCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 3000 }).trim()
  } catch {
    return 'unknown'
  }
}

function resolveBaselineFile(nameOrPath) {
  if (existsSync(nameOrPath)) return resolve(nameOrPath)
  const clean = nameOrPath.endsWith('.json') ? nameOrPath : `${nameOrPath}.json`
  const candidate = join(REPO_ROOT, 'tests', 'biz-baselines', clean)
  if (existsSync(candidate)) return candidate
  throw new Error(`找不到基线文件：${nameOrPath}（已检查 ${candidate}）`)
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const fakeOpenAI = await startFakeOpenAI()
  const mockRss = await startMockRssServer()
  const mockProbe = await startMockProbeTarget()
  const sandbox = await createSandbox({ fakeBaseURL: fakeOpenAI.baseURL, portable: opts.portable })

  console.log('=== Superagent 业务回归测试 (L1 + L2) ===')
  console.log(`Runtime: Node ${sandbox.runtime.nodeVersion} | DSH ${sandbox.runtime.dshVersion} | Portable=${opts.portable}`)
  console.log(`Sandbox: ${sandbox.rootDir}`)
  console.log(`FakeLLM: ${fakeOpenAI.baseURL}`)

  let scenarios = buildScenarios()
  if (opts.p0) {
    scenarios = scenarios.filter(s => s.p0)
  } else if (opts.only?.length) {
    // Always include A1 first so the host is booted and workspace is bound
    const wanted = new Set(opts.only)
    scenarios = scenarios.filter(s => s.id === 'A1' || wanted.has(s.id) || wanted.has(s.domain))
  }

  const results = []
  let shared = scenarios[0]?.shared ?? {}

  try {
    for (const sc of scenarios) {
      const startedAt = Date.now()
      const llmBefore = fakeOpenAI.records.length
      process.stdout.write(`  [RUN ] ${sc.id} ${sc.name} ... `)
      try {
        const detail = await sc.run({ sandbox, fakeOpenAI, mockRss, mockProbe })
        const durationMs = Date.now() - startedAt
        const llmCalls = fakeOpenAI.records.length - llmBefore
        if (detail?.skipped) {
          console.log(`SKIP (${durationMs}ms) - ${detail.reason}`)
          results.push({ id: sc.id, domain: sc.domain, p0: sc.p0, name: sc.name, status: 'skip', durationMs, llmCalls, detail })
        } else {
          console.log(`PASS (${durationMs}ms, llm=${llmCalls})`)
          results.push({ id: sc.id, domain: sc.domain, p0: sc.p0, name: sc.name, status: 'pass', durationMs, llmCalls, detail })
        }
      } catch (err) {
        const durationMs = Date.now() - startedAt
        const llmCalls = fakeOpenAI.records.length - llmBefore
        const msg = err instanceof Error ? err.message : String(err)
        console.log(`FAIL (${durationMs}ms)\n         -> ${msg}`)
        results.push({ id: sc.id, domain: sc.domain, p0: sc.p0, name: sc.name, status: 'fail', durationMs, llmCalls, error: msg })
        // If A1 fails (host didn't boot), abort remaining scenarios early
        if (sc.id === 'A1') break
      }
    }
  } finally {
    await sandbox.stop()
    await mockProbe.close()
    await mockRss.close()
    await fakeOpenAI.close()
    sandbox.cleanup(opts.keepSandbox)
  }

  const wiretap = fakeOpenAI.summarizeContracts()
  const report = buildReport({
    meta: {
      commit: currentGitCommit(),
      dshVersion: sandbox.runtime.dshVersion,
      nodeVersion: sandbox.runtime.nodeVersion,
      platform: process.platform,
      arch: process.arch,
      mode: opts.p0 ? 'p0' : (opts.only ? `only:${opts.only.join(',')}` : 'full'),
      portable: opts.portable,
    },
    metrics: {
      coldBootMs: shared.coldBootMs ?? 0,
      warmBootMs: shared.warmBootMs ?? 0,
      mainPromptCharsMax: wiretap.mainPromptCharsMax,
      workerPromptCharsMax: wiretap.workerPromptCharsMax,
      totalLlmRequests: wiretap.totalRequests,
    },
    contracts: {
      routeStatus: shared.routeMatrix ?? {},
      mainTools: wiretap.mainTools,
      workerTools: wiretap.workerTools,
      mainModelsSeen: wiretap.mainModelsSeen,
      workerModelsSeen: wiretap.workerModelsSeen,
    },
    cases: results,
  })

  mkdirSync(opts.outDir, { recursive: true })
  const latestReportPath = join(opts.outDir, 'report.json')
  writeFileSync(latestReportPath, JSON.stringify(report, null, 2) + '\n', 'utf8')

  console.log('\n=== 汇总 ===')
  console.log(`Passed: ${report.summary.passed} | Failed: ${report.summary.failed} | Skipped: ${report.summary.skipped}`)
  console.log(`Report: ${latestReportPath}`)

  if (opts.saveBaseline) {
    const baseDir = join(REPO_ROOT, 'tests', 'biz-baselines')
    mkdirSync(baseDir, { recursive: true })
    const cleanName = opts.saveBaseline.endsWith('.json') ? opts.saveBaseline : `${opts.saveBaseline}.json`
    const target = join(baseDir, cleanName)
    writeFileSync(target, JSON.stringify(report, null, 2) + '\n', 'utf8')
    console.log(`Baseline saved: ${target}`)
  }

  let exitCode = report.summary.failed > 0 ? 1 : 0

  if (opts.compare) {
    const baseFile = resolveBaselineFile(opts.compare)
    const baseline = JSON.parse(readFileSync(baseFile, 'utf8'))
    const diff = compareReports(baseline, report)
    const md = formatDiffMarkdown(diff, opts.compare)
    const diffPath = join(opts.outDir, 'diff-report.md')
    writeFileSync(diffPath, md, 'utf8')
    console.log('\n' + md)
    console.log(`Diff saved: ${diffPath}`)
    if (!diff.ok) exitCode = 1
  }

  process.exit(exitCode)
}

main().catch(err => {
  console.error('Biz-test runner crashed:', err)
  process.exit(1)
})
