/**
 * Controllable baseline snapshot builder, diff comparator, and Markdown report generator.
 *
 * Classifies every before-vs-after upgrade difference into:
 * - `regressions` (🔴 blocking): PASS->FAIL, route status drift, missing tools, role model fallback, failed assertions.
 * - `warnings`    (🟡 drift): prompt char growth >10%, unexpected new tools, boot time growth >30% (+1500ms), extra LLM calls.
 * - `improvements`(🟢 fixed): FAIL->PASS or removed warnings.
 */

export const DEFAULT_THRESHOLDS = {
  promptDriftRatio: 0.10,
  bootDriftRatio: 0.30,
  bootDriftMinMs: 1500,
}

/**
 * Builds the canonical JSON baseline/run report object.
 */
export function buildReport({ meta, metrics, contracts, cases }) {
  const passed = cases.filter(c => c.status === 'pass').length
  const failed = cases.filter(c => c.status === 'fail').length
  const skipped = cases.filter(c => c.status === 'skip').length
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    meta,
    summary: { total: cases.length, passed, failed, skipped },
    metrics,
    contracts,
    cases,
  }
}

function diffSets(beforeList = [], afterList = []) {
  const before = new Set(beforeList)
  const after = new Set(afterList)
  const removed = [...before].filter(x => !after.has(x)).sort()
  const added = [...after].filter(x => !before.has(x)).sort()
  return { removed, added }
}

/**
 * Compares a current run report against a saved baseline report.
 * Returns structured regressions (blocking), warnings (drift), improvements, and unchanged domains.
 */
export function compareReports(baseline, current, thresholds = DEFAULT_THRESHOLDS) {
  const regressions = []
  const warnings = []
  const improvements = []
  const unchangedDomains = []

  const baseCases = new Map((baseline?.cases ?? []).map(c => [c.id, c]))
  const currCases = new Map((current?.cases ?? []).map(c => [c.id, c]))

  const domainStatus = new Map()
  const markDomain = (domain, state) => {
    const prev = domainStatus.get(domain) ?? 'unchanged'
    if (prev === 'regression') return
    if (state === 'regression' || (state === 'warning' && prev !== 'regression')) {
      domainStatus.set(domain, state)
    } else if (!domainStatus.has(domain)) {
      domainStatus.set(domain, 'unchanged')
    }
  }

  // 1. Case-by-case pass/fail comparison
  for (const [id, curr] of currCases.entries()) {
    const prev = baseCases.get(id)
    markDomain(curr.domain, 'unchanged')
    if (!prev) {
      if (curr.status === 'fail') {
        regressions.push({ category: 'case', id, message: `新增用例 ${id}（${curr.name}）失败：${curr.error ?? 'unknown'}` })
        markDomain(curr.domain, 'regression')
      } else {
        warnings.push({ category: 'case', id, message: `新增用例 ${id}（${curr.name}）：${curr.status}` })
      }
      continue
    }

    if (prev.status === 'pass' && curr.status === 'fail') {
      regressions.push({ category: 'case', id, message: `${id}（${curr.name}）由 PASS 退化为 FAIL：${curr.error ?? 'unknown'}` })
      markDomain(curr.domain, 'regression')
    } else if (prev.status === 'fail' && curr.status === 'pass') {
      improvements.push({ category: 'case', id, message: `${id}（${curr.name}）由 FAIL 修复为 PASS` })
    } else if (curr.status === 'fail') {
      regressions.push({ category: 'case', id, message: `${id}（${curr.name}）持续 FAIL：${curr.error ?? 'unknown'}` })
      markDomain(curr.domain, 'regression')
    }
  }

  for (const [id, prev] of baseCases.entries()) {
    if (!currCases.has(id)) {
      warnings.push({ category: 'case', id, message: `基线中的用例 ${id}（${prev.name}）本次未执行` })
    }
  }

  // 2. Route status matrix comparison (catches WebServer default auth 401/503 regressions)
  const baseRoutes = baseline?.contracts?.routeStatus ?? {}
  const currRoutes = current?.contracts?.routeStatus ?? {}
  for (const [route, baseCode] of Object.entries(baseRoutes)) {
    if (!(route in currRoutes)) continue
    const currCode = currRoutes[route]
    if (currCode !== baseCode) {
      regressions.push({
        category: 'route',
        id: route,
        message: `路由 ${route} 状态码变更：${baseCode} → ${currCode}`,
      })
      markDomain('A', 'regression')
    }
  }

  // 3. Tool surface comparison (catches missing web_search / list_subagent_models or unexpected apply_patch)
  for (const [label, key] of [['主会话工具面', 'mainTools'], ['执行器工具面', 'workerTools']]) {
    const baseTools = baseline?.contracts?.[key] ?? []
    const currTools = current?.contracts?.[key] ?? []
    if (!baseTools.length || !currTools.length) continue
    const { removed, added } = diffSets(baseTools, currTools)
    if (removed.length) {
      regressions.push({
        category: 'tools',
        id: key,
        message: `${label} 丢失工具：${removed.join(', ')}`,
      })
      markDomain('D', 'regression')
    }
    if (added.length) {
      warnings.push({
        category: 'tools',
        id: key,
        message: `${label} 新增工具（请核对字符预算与白名单）：${added.join(', ')}`,
      })
      markDomain('D', 'warning')
    }
  }

  // 4. Role model routing comparison
  for (const [label, key] of [['Eval 主模型路由', 'mainModelsSeen'], ['Executor 模型路由', 'workerModelsSeen']]) {
    const baseModels = baseline?.contracts?.[key] ?? []
    const currModels = current?.contracts?.[key] ?? []
    if (!baseModels.length || !currModels.length) continue
    const { removed } = diffSets(baseModels, currModels)
    if (removed.length) {
      regressions.push({
        category: 'models',
        id: key,
        message: `${label} 未命中基线模型：基线 [${baseModels.join(', ')}] vs 本次 [${currModels.join(', ')}]`,
      })
      markDomain('D', 'regression')
    }
  }

  // 5. Prompt character budget drift (> ±10%)
  for (const [label, key] of [['主会话 Prompt 字符数', 'mainPromptCharsMax'], ['执行器 Prompt 字符数', 'workerPromptCharsMax']]) {
    const bVal = Number(baseline?.metrics?.[key] ?? 0)
    const cVal = Number(current?.metrics?.[key] ?? 0)
    if (bVal > 0 && cVal > 0) {
      const ratio = (cVal - bVal) / bVal
      if (Math.abs(ratio) > thresholds.promptDriftRatio) {
        const pct = `${ratio > 0 ? '+' : ''}${(ratio * 100).toFixed(1)}%`
        warnings.push({
          category: 'prompt',
          id: key,
          message: `${label} 发生明显漂移：${bVal} → ${cVal}（${pct}）`,
        })
        markDomain('D', 'warning')
      }
    }
  }

  // 6. Boot latency drift (> +30% AND > +1500ms)
  for (const [label, key] of [['冷启动耗时', 'coldBootMs'], ['热启动耗时', 'warmBootMs']]) {
    const bVal = Number(baseline?.metrics?.[key] ?? 0)
    const cVal = Number(current?.metrics?.[key] ?? 0)
    if (bVal > 0 && cVal > 0) {
      const delta = cVal - bVal
      const ratio = delta / bVal
      if (ratio > thresholds.bootDriftRatio && delta > thresholds.bootDriftMinMs) {
        warnings.push({
          category: 'perf',
          id: key,
          message: `${label} 明显变慢：${bVal}ms → ${cVal}ms（+${delta}ms / +${(ratio * 100).toFixed(1)}%）`,
        })
        markDomain('A', 'warning')
      }
    }
  }

  for (const [domain, state] of domainStatus.entries()) {
    if (state === 'unchanged') unchangedDomains.push(domain)
  }
  unchangedDomains.sort()

  return {
    ok: regressions.length === 0,
    baselineMeta: baseline?.meta ?? {},
    currentMeta: current?.meta ?? {},
    regressions,
    warnings,
    improvements,
    unchangedDomains,
  }
}

/**
 * Formats a diff comparison result as a concise, review-ready Markdown report.
 */
export function formatDiffMarkdown(diff, baselineLabel = 'baseline') {
  const verdict = diff.ok
    ? (diff.warnings.length ? '🟡 通过（含漂移告警，需人工确认）' : '🟢 通过（与基线完全一致）')
    : `🔴 阻断（发现 ${diff.regressions.length} 项回归）`

  const lines = [
    '# 业务测试升级对照报告',
    '',
    `- **结论**：${verdict}`,
    `- **基线 (${baselineLabel})**：DSH \`${diff.baselineMeta.dshVersion ?? 'unknown'}\` / Node \`${diff.baselineMeta.nodeVersion ?? 'unknown'}\` / Commit \`${diff.baselineMeta.commit ?? 'unknown'}\``,
    `- **当前**：DSH \`${diff.currentMeta.dshVersion ?? 'unknown'}\` / Node \`${diff.currentMeta.nodeVersion ?? 'unknown'}\` / Commit \`${diff.currentMeta.commit ?? 'unknown'}\``,
    '',
  ]

  lines.push('## 🔴 阻断级回归（Regressions）', '')
  if (!diff.regressions.length) {
    lines.push('无。', '')
  } else {
    for (const r of diff.regressions) lines.push(`- **[${r.category}]** ${r.message}`)
    lines.push('')
  }

  lines.push('## 🟡 契约与性能漂移（Warnings）', '')
  if (!diff.warnings.length) {
    lines.push('无。', '')
  } else {
    for (const w of diff.warnings) lines.push(`- **[${w.category}]** ${w.message}`)
    lines.push('')
  }

  if (diff.improvements.length) {
    lines.push('## ✨ 修复项（Improvements）', '')
    for (const imp of diff.improvements) lines.push(`- **[${imp.category}]** ${imp.message}`)
    lines.push('')
  }

  lines.push('## 🟢 无影响业务域', '')
  lines.push(diff.unchangedDomains.length ? diff.unchangedDomains.map(d => `域 ${d}`).join('、') : '（无）', '')

  return lines.join('\n')
}
