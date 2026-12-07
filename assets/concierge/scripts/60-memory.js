// ── 记忆中心与知识库（长期记忆库 / 全局约束 / 频道流水记忆 / 工作履历与归档）──
let memSeq = 0
let memKbSeq = 0
let memTab = 'kb'
let memChSel = ''
let memLedgerFilter = ''
let memLedgerPage = 1
const LEDGER_PAGE_SIZE = 10
let lastMemData = null
let memKbData = null
let memKbQuery = ''
let memKbCat = 'all'
let memKbShowSuperseded = false
let memKbRecall = null
let memKbSearchTimer = null
let memImeComposing = false
const MEM_CAT_LABELS = {
  preference: '偏好', fact: '事实', decision: '决策', lesson: '教训', entity: '实体',
}

function wsNameOf(id) {
  if (!id) return '全局'
  const hit = (state.workspaces || []).find(w => w.id === id)
  return hit ? hit.name : id
}

async function loadMemoryKb() {
  const seq = ++memKbSeq
  const qs = new URLSearchParams()
  if (memKbQuery.trim()) qs.set('q', memKbQuery.trim())
  if (memKbCat === 'pinned') qs.set('pinned', '1')
  else if (memKbCat !== 'all') qs.set('category', memKbCat)
  if (memKbShowSuperseded) qs.set('includeSuperseded', '1')
  if (wsId) qs.set('workspaceId', wsId)
  const res = await fetch('/concierge/memory-kb?' + qs.toString())
  if (!res.ok) throw new Error('HTTP ' + res.status)
  const data = await res.json()
  if (seq !== memKbSeq) return memKbData
  memKbData = data
  return memKbData
}

function renderMemoryKbListHtml() {
  const kb = memKbData || { items: [], stats: { total: 0, pinned: 0, superseded: 0, coreChars: 0, coreTokens: 0, byCategory: {} } }
  const items = kb.items || []
  const recallHtml = memKbRecall ? `<div class="sys-card" style="background:var(--bg);padding:12px 14px;margin-bottom:9px">
    <div class="sys-card-head">
      <h3 style="font-size:13px">召回预览（查询：「${esc(memKbRecall.query)}」 · 实际注入核心 ${(memKbRecall.core || []).length} 条 + 召回 ${(memKbRecall.recalled || []).length} 条）</h3>
      <button class="mini" data-mem="kb-recall-close">收起</button>
    </div>
    <pre class="prompt-pre" style="max-height:200px">${esc(memKbRecall.block || '（未命中高相关长期记忆）')}</pre>
  </div>` : ''
  const cards = items.length ? items.map(it => {
    const retired = Boolean(it.supersededBy)
    return `<div class="kb-card ${it.pinned ? 'pinned' : ''}" style="${retired ? 'opacity:.62' : ''}">
      <div class="kb-card-top">
        ${retired ? '<span class="sys-pill warn">已迭代失效</span>' : it.pinned ? '<span class="sys-pill ok">📌 核心</span>' : ''}
        <span class="sys-pill">${esc(MEM_CAT_LABELS[it.category] || it.category)}</span>
        <b>${esc(it.title)}</b>
        <span class="sys-key" style="margin-left:auto">${'★'.repeat(Math.max(1, Math.min(5, it.importance || 3)))} · ${esc(wsNameOf(it.workspaceId))}${it.accessCount ? ` · 召回 ${it.accessCount} 次` : ''}</span>
      </div>
      <div class="kb-card-body">${esc(it.content)}</div>
      <div class="kb-card-foot">
        <div class="kb-tags">
          ${(it.tags || []).map(tg => `<span class="kb-tag">#${esc(tg)}</span>`).join('')}
          ${it.expiresAt ? `<span class="kb-tag">到期 ${esc(String(it.expiresAt).slice(0, 10))}</span>` : ''}
          <span>更新于 ${esc(String(it.updatedAt || it.createdAt || '').slice(0, 16).replace('T', ' '))}</span>
        </div>
        <div class="sys-actions">
          ${retired ? '' : `<button class="mini" data-mem="kb-pin" data-id="${esc(it.id)}" data-pinned="${it.pinned ? '1' : '0'}">${it.pinned ? '取消置顶' : '📌 置顶核心'}</button>
          <button class="mini" data-mem="kb-edit" data-id="${esc(it.id)}">编辑</button>
          <button class="mini" data-mem="kb-supersede" data-id="${esc(it.id)}">🔄 迭代</button>`}
          <button class="mini danger" data-mem="kb-delete" data-id="${esc(it.id)}">删除</button>
        </div>
      </div>
    </div>`
  }).join('') : `<div class="auto-empty" style="padding:18px 4px">${memKbQuery.trim() ? '没有检索到匹配的长期记忆。' : '记忆库还是空的。你可以在聊天输入框直接发 <code>/remember 规则内容</code>，或在消息气泡上点「📌 存为记忆」，也可以点右上角「+ 记一条」。'}</div>`
  return recallHtml + `<div class="sys-stack" style="gap:9px">${cards}</div>`
}

function updateMemoryKbPartial() {
  const listHost = $('memKbListHost')
  if (!listHost) { paintMemoryTab(); return }
  listHost.innerHTML = renderMemoryKbListHtml()
  const st = memKbData?.stats || { total: 0, pinned: 0, superseded: 0, coreChars: 0, coreTokens: 0, byCategory: {} }
  const kpiHost = $('memKbKpis')
  if (kpiHost) {
    kpiHost.innerHTML = `
      <div class="sys-kpi">
        <div class="sys-kpi-label"><span>可用记忆</span><span class="sys-pill ok">自动匹配</span></div>
        <div class="sys-kpi-val">${st.total || 0}</div>
        <div class="sys-kpi-sub">已沉淀的长期偏好与经验（历史版本 ${st.superseded || 0} 条）</div>
      </div>
      <div class="sys-kpi">
        <div class="sys-kpi-label"><span>置顶记忆</span><span class="sys-pill">每次生效</span></div>
        <div class="sys-kpi-val">${st.pinned || 0}</div>
        <div class="sys-kpi-sub">约 ${st.coreChars || 0} 字 · 每次对话自动带上</div>
      </div>
      <div class="sys-kpi">
        <div class="sys-kpi-label"><span>自动关联</span><span class="sys-pill ok">已开启</span></div>
        <div class="sys-kpi-val">≤ 1000 字</div>
        <div class="sys-kpi-sub">发送消息时自动带入最相关的记忆</div>
      </div>
      <div class="sys-kpi">
        <div class="sys-kpi-label"><span>快速记录</span><span class="sys-pill">聊天直达</span></div>
        <div class="sys-kpi-val">/remember</div>
        <div class="sys-kpi-sub">在聊天框直接输入或划词收藏</div>
      </div>`
  }
  const pillsHost = $('memKbPills')
  if (pillsHost) {
    const cats = [
      ['all', `全部 (${st.total || 0})`],
      ['pinned', `📌 核心置顶 (${st.pinned || 0})`],
      ['preference', `偏好 (${st.byCategory?.preference || 0})`],
      ['fact', `事实 (${st.byCategory?.fact || 0})`],
      ['decision', `决策 (${st.byCategory?.decision || 0})`],
      ['lesson', `教训 (${st.byCategory?.lesson || 0})`],
      ['entity', `实体 (${st.byCategory?.entity || 0})`],
    ]
    pillsHost.innerHTML = cats.map(([k, label]) => `<button class="kb-pill ${memKbCat === k ? 'on' : ''}" data-mem="kb-cat" data-cat="${k}">${label}</button>`).join('') +
      `<label style="margin-left:auto;display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--text-2);cursor:pointer"><input type="checkbox" id="memKbSupToggle" ${memKbShowSuperseded ? 'checked' : ''} /> 显示已替代历史 (${st.superseded || 0})</label>`
  }
}

function renderLedgerListHtml(ledger) {
  const q = memLedgerFilter.trim().toLowerCase()
  const filtered = q ? ledger.filter(x =>
    (x.title || '').toLowerCase().includes(q)
    || (x.summary || '').toLowerCase().includes(q)
    || (x.workspace || '').toLowerCase().includes(q)) : ledger
  const totalPages = Math.max(1, Math.ceil(filtered.length / LEDGER_PAGE_SIZE))
  if (memLedgerPage > totalPages) memLedgerPage = totalPages
  if (memLedgerPage < 1) memLedgerPage = 1
  const slice = filtered.slice((memLedgerPage - 1) * LEDGER_PAGE_SIZE, memLedgerPage * LEDGER_PAGE_SIZE)
  const cnt = $('memLedgerCount')
  if (cnt) cnt.textContent = `${filtered.length} 条记录`
  return `<div class="sys-stack" style="gap:8px">
    ${slice.length ? slice.map(item => `<div class="ledger-row">
      <div class="ledger-top">
        <span class="sys-pill ${item.outcome === 'completed' ? 'ok' : item.outcome === 'failed' ? 'bad' : 'warn'}">${esc(item.outcome === 'completed' ? '已完成' : item.outcome === 'failed' ? '失败' : item.outcome)}</span>
        <b>${esc(item.title)}</b>
        <span class="sys-key" style="margin-left:auto">${esc(item.workspace)} · ${esc(String(item.endedAt || item.createdAt || '').slice(0, 16).replace('T', ' '))}</span>
      </div>
      ${item.summary ? `<div class="ledger-sum">${esc(item.summary)}</div>` : ''}
    </div>`).join('') : '<div class="auto-empty" style="padding:14px 4px">' + (q ? '没有匹配的工作履历。' : '还没有已结束工单录入履历；工单完结或执行清理时会自动记录。') + '</div>'}
  </div>
  ${filtered.length > LEDGER_PAGE_SIZE ? `<div class="pager">
    <span>显示第 ${(memLedgerPage - 1) * LEDGER_PAGE_SIZE + 1}–${Math.min(filtered.length, memLedgerPage * LEDGER_PAGE_SIZE)} 条，共 ${filtered.length} 条 · 第 ${memLedgerPage} / ${totalPages} 页</span>
    <div class="pager-acts">
      <button class="mini" data-mem="ledger-page" data-page="1" ${memLedgerPage <= 1 ? 'disabled' : ''}>首页</button>
      <button class="mini" data-mem="ledger-page" data-page="${memLedgerPage - 1}" ${memLedgerPage <= 1 ? 'disabled' : ''}>← 上一页</button>
      <button class="mini" data-mem="ledger-page" data-page="${memLedgerPage + 1}" ${memLedgerPage >= totalPages ? 'disabled' : ''}>下一页 →</button>
      <button class="mini" data-mem="ledger-page" data-page="${totalPages}" ${memLedgerPage >= totalPages ? 'disabled' : ''}>末页</button>
    </div>
  </div>` : ''}`
}

function paintMemoryTab() {
  const body = $('memBody')
  if (!body) return
  if (!lastMemData && memTab !== 'kb') return
  const d = lastMemData || {}
  const ctx = d.context || state.context
  const ctxPct = ctx && typeof ctx.ratio === 'number' ? Math.round(ctx.ratio * 100) : null
  const chans = d.channels || []
  const epochs = d.epochs || []
  const ledger = d.ledger || []
  document.querySelectorAll('#memTabs .auto-tab').forEach(b => b.classList.toggle('on', b.dataset.memtab === memTab))

  if (memTab === 'kb') {
    body.innerHTML = `<div class="sys-stack">
      <div class="sys-kpis" id="memKbKpis"></div>
      <div class="sys-card">
        <div class="sys-card-head">
          <h3>长期记忆</h3>
          <div class="sys-actions">
            <button class="mini" data-mem="kb-recall">🔍 匹配测试</button>
            <button class="mini" data-mem="kb-sync-ledger">⚡ 从任务履历提炼</button>
            <button class="mini brand" data-mem="kb-add">+ 记一条</button>
          </div>
        </div>
        <div class="kb-toolbar">
          <input id="memKbSearch" placeholder="搜索记忆关键词…" value="${esc(memKbQuery)}" />
        </div>
        <div class="kb-pills" id="memKbPills"></div>
        <div id="memKbListHost"></div>
      </div>
    </div>`
    updateMemoryKbPartial()
    return
  }

  if (memTab === 'channels') {
    if (!memChSel || !chans.some(c => c.channelId === memChSel)) {
      memChSel = (chans.find(c => c.text.trim()) || chans[0])?.channelId || ''
    }
    const cur = chans.find(c => c.channelId === memChSel)
    body.innerHTML = `<div class="mem-split view-anim">
      <div class="mem-ch-list">
        <div class="dnote" style="padding:4px 8px 6px">频道列表（${chans.filter(c => c.text.trim()).length}/${chans.length} 有记忆）</div>
        ${chans.map(c => `<button class="mem-ch-btn ${c.channelId === memChSel ? 'on' : ''}" data-mem="pick-ch" data-ch="${esc(c.channelId)}">
          <span># ${esc(c.name)}</span>
          <small>${c.text.trim() ? fmtBytes(c.bytes) : '空'}</small>
        </button>`).join('')}
      </div>
      <div class="sys-card">
        ${cur ? `<div class="sys-card-head">
          <div>
            <h3># ${esc(cur.name)}</h3>
            <div class="dnote">${esc(cur.workspaceName)} · 每项任务完成后自动记录要点，最多保留 40 条</div>
          </div>
          <div class="sys-actions">
            <button class="mini brand" data-mem="save-ch-inline" data-ch="${esc(cur.channelId)}">保存修改</button>
            <button class="mini danger" data-mem="clear-ch" data-ch="${esc(cur.channelId)}" data-name="${esc(cur.name)}" ${cur.text.trim() ? '' : 'disabled'}>清空</button>
          </div>
        </div>
        <textarea class="mem-ta mem-ch-editor" id="memChEditor" placeholder="这个频道还没有沉淀任务记忆；也可以手动补充长期背景。">${esc(cur.text || '')}</textarea>` : '<div class="auto-empty">暂无频道</div>'}
      </div>
    </div>`
    return
  }

  if (memTab === 'ledger') {
    body.innerHTML = `<div class="sys-stack">
      <div class="sys-card">
        <div class="sys-card-head">
          <h3>永久工作履历（清理历史后仍保留）</h3>
          <div class="sys-actions">
            <span class="sys-pill" id="memLedgerCount">${ledger.length} 条记录</span>
            <button class="mini" data-mem="export-ledger" ${ledger.length ? '' : 'disabled'}>复制 Markdown 履历</button>
          </div>
        </div>
        <div class="dnote">即使在「系统 → 清理与环境」清理了冗余工作区、旧会话和临时目录，这里依然永久保留每项历史工单的标题、时间与完成摘要。</div>
        <div class="rhythm-row">
          <input id="memLedgerSearch" placeholder="按关键词、工作区或结果筛选历史做过的工作…" value="${esc(memLedgerFilter)}" />
        </div>
        <div id="memLedgerListHost">${renderLedgerListHtml(ledger)}</div>
      </div>

      <div class="sys-card">
        <div class="sys-card-head">
          <h3>跨代归档交接摘要</h3>
          <span class="sys-pill">${epochs.length} 轮历史</span>
        </div>
        ${epochs.length ? `<div class="sys-stack" style="gap:8px">${epochs.slice(0, 10).map(ep => `<div class="hist-item" style="border-color:var(--line)">
          <div class="hist-item-main">
            <b>${esc(ep.workspaceName)} · 第 ${ep.epoch} 轮归档（${esc(String(ep.archivedAt || '').slice(0, 10))}）</b>
            <small>${esc(ep.carryOverSummary || ep.note || '无交接摘要')}</small>
          </div>
          <button class="mini" data-mem="view-epoch" data-epoch="${ep.epoch}" data-ws="${esc(ep.workspaceId)}">只读回看</button>
        </div>`).join('')}</div>` : '<div class="dnote">当前仍是第 1 轮，尚无归档记录。上下文偏高时可点右上角「归档当前代并交接」。</div>'}
      </div>
    </div>`
    return
  }

  // Default tab: intent (全局约束与上下文)
  body.innerHTML = `<div class="sys-stack view-anim">
    <div class="sys-kpis">
      <div class="sys-kpi">
        <div class="sys-kpi-label"><span>主会话轮次</span><span class="sys-pill">活跃</span></div>
        <div class="sys-kpi-val">第 ${d.currentEpoch ?? currentEpoch()} 轮</div>
        <div class="sys-kpi-sub">归档时自动携带摘要交接</div>
      </div>
      <div class="sys-kpi">
        <div class="sys-kpi-label"><span>上下文占用</span></div>
        <div class="sys-kpi-val">${ctxPct !== null ? ctxPct + '%' : '—'}</div>
        <div class="sys-kpi-sub">${ctx?.compactions ? '已自动压缩 ' + ctx.compactions + ' 次' : '窗口健康充足'}</div>
      </div>
      <div class="sys-kpi">
        <div class="sys-kpi-label"><span>频道记忆</span></div>
        <div class="sys-kpi-val">${chans.filter(c => c.text.trim()).length} / ${chans.length}</div>
        <div class="sys-kpi-sub">已沉淀记忆的频道数</div>
      </div>
      <div class="sys-kpi">
        <div class="sys-kpi-label"><span>永久工作履历</span></div>
        <div class="sys-kpi-val">${ledger.length}</div>
        <div class="sys-kpi-sub">清理历史后依然可查</div>
      </div>
    </div>

    <div class="sys-card">
      <div class="sys-card-head">
        <h3>全局规则</h3>
        <button class="mini brand" data-mem="save-intent">保存规则</button>
      </div>
      <div class="dnote">写在这里的偏好、目标和禁区会在每次对话与协作中自动生效（建议 800 字以内）。</div>
      <textarea class="mem-ta" id="memIntentInput" rows="8" placeholder="例如：优先用中文回复；涉及代码改动前先给方案；不要修改无关文件。">${esc(d.intent || '')}</textarea>
    </div>
  </div>`
}

async function renderMemory() {
  const seq = ++memSeq
  const body = $('memBody')
  if (!body) return
  if (!lastMemData && !memKbData) body.innerHTML = '<div class="auto-empty">读取记忆数据…</div>'
  try {
    const [memRes, kbOut] = await Promise.all([
      fetch('/concierge/memory').then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json() }),
      loadMemoryKb().catch(() => null),
    ])
    if (seq !== memSeq) return
    lastMemData = memRes
    if (kbOut) memKbData = kbOut
    paintMemoryTab()
  } catch (e) {
    if (seq === memSeq) body.innerHTML = '<div class="auto-empty" style="color:var(--err)">读取记忆失败：' + esc(e.message) + '</div>'
  }
}
$('memTabs')?.addEventListener('click', e => {
  const b = e.target.closest('[data-memtab]')
  if (!b) return
  memTab = b.dataset.memtab || 'kb'
  if (memTab === 'kb' && !memKbData) void renderMemory()
  else if (lastMemData || memKbData) paintMemoryTab()
  else void renderMemory()
})
$('memRefresh')?.addEventListener('click', () => { void renderMemory(); })
$('memArchiveBtn')?.addEventListener('click', () => { void archiveGeneration(); })
$('memBody')?.addEventListener('compositionstart', () => { memImeComposing = true })
$('memBody')?.addEventListener('compositionend', e => {
  memImeComposing = false
  if (e.target) e.target.dispatchEvent(new Event('input', { bubbles: true }))
})
$('memBody')?.addEventListener('change', async e => {
  if (e.target && e.target.id === 'memKbSupToggle') {
    memKbShowSuperseded = Boolean(e.target.checked)
    try { await loadMemoryKb(); updateMemoryKbPartial() } catch (err) { showToast(err.message, 'err') }
  }
})
$('memBody')?.addEventListener('input', e => {
  if (memImeComposing) return
  if (e.target && e.target.id === 'memLedgerSearch') {
    memLedgerFilter = e.target.value
    memLedgerPage = 1
    const host = $('memLedgerListHost')
    if (host) host.innerHTML = renderLedgerListHtml(lastMemData?.ledger || [])
    return
  }
  if (e.target && e.target.id === 'memKbSearch') {
    memKbQuery = e.target.value
    clearTimeout(memKbSearchTimer)
    memKbSearchTimer = setTimeout(async () => {
      try {
        await loadMemoryKb()
        if (memTab === 'kb') updateMemoryKbPartial()
      } catch {}
    }, 180)
  }
})
$('memBody')?.addEventListener('click', async e => {
  const btn = e.target.closest('[data-mem]')
  if (!btn) return
  const act = btn.dataset.mem
  if (act === 'kb-cat') {
    memKbCat = btn.dataset.cat || 'all'
    try { await loadMemoryKb(); updateMemoryKbPartial() } catch (err) { showToast(err.message, 'err') }
    return
  }
  if (act === 'kb-recall-close') { memKbRecall = null; updateMemoryKbPartial(); return }
  if (act === 'kb-recall') {
    const r = await openModal({
      title: '测试长期记忆自动召回',
      message: '输入一段模拟用户提问，预览发消息时实际注入给 AI 的记忆块（测试不会影响召回次数统计）：',
      okText: '执行召回',
      fields: [{ label: '测试问题', placeholder: '例如：帮我部署这个项目到生产环境，应该用什么工具链？', value: memKbQuery }],
    })
    if (!r || !r.f0) return
    const out = await withBusy(btn, () => autoCall('/concierge/memory-kb', { action: 'recall', query: r.f0, workspaceId: wsId || '', channelId: chId || '' }))
    if (out?.error) showToast(out.error, 'err')
    else { memKbRecall = { query: r.f0, ...out }; updateMemoryKbPartial() }
    return
  }
  if (act === 'kb-sync-ledger') {
    const out = await withBusy(btn, () => autoCall('/concierge/memory-kb', { action: 'sync-ledger', workspaceId: wsId || '' }))
    if (out === undefined) return
    if (out?.error) showToast(out.error, 'err')
    else {
      await loadMemoryKb()
      updateMemoryKbPartial()
      showToast(out.imported > 0 ? `已从工作履历提炼 ${out.imported} 条新记忆（按工作区自动归属）` : '工作履历已全部同步，无新增条目', 'ok')
    }
    return
  }
  if (act === 'kb-add') {
    const r = await openModal({
      title: '新增长期记忆',
      message: '置顶的核心记忆每次发消息自动携带；普通记忆按关键词与时效自动召回。',
      okText: '写入记忆库',
      fields: [
        { label: '标题（简短概括）', placeholder: '例如：部署规范与工具链偏好' },
        { label: '分类', type: 'select', value: 'preference', options: [
          { value: 'preference', label: '偏好 (Preference)' },
          { value: 'fact', label: '事实 (Fact)' },
          { value: 'decision', label: '架构决策 (Decision)' },
          { value: 'lesson', label: '踩坑教训 (Lesson)' },
          { value: 'entity', label: '项目/人/实体 (Entity)' },
        ] },
        { label: '记忆正文', multiline: true, rows: 4, placeholder: '写清楚具体规则、事实或背景，建议 300 字以内' },
        { label: '标签（逗号分隔，可选）', placeholder: 'windows, rust, deploy' },
        { label: '重要度', type: 'select', value: '3', options: [
          { value: '5', label: '★★★★★ 极高' },
          { value: '4', label: '★★★★ 高' },
          { value: '3', label: '★★★ 中等' },
          { value: '2', label: '★★ 较低' },
          { value: '1', label: '★ 仅备忘' },
        ] },
        { label: '是否置顶为核心记忆', type: 'select', value: '0', options: [
          { value: '0', label: '否（按相关性自动召回）' },
          { value: '1', label: '是（每次必带，高优先级）' },
        ] },
        { label: '作用域', type: 'select', value: wsId || '', options: [
          { value: '', label: '全局（所有工作区共享）' },
          ...(wsId ? [{ value: wsId, label: '仅当前工作区（' + (ws()?.name || wsId) + '）' }] : []),
        ] },
      ],
    })
    if (!r || !r.f2) return
    const out = await autoCall('/concierge/memory-kb', {
      action: 'add', title: r.f0, category: r.f1, content: r.f2, tags: r.f3,
      importance: Number(r.f4) || 3, pinned: r.f5 === '1', workspaceId: r.f6,
    })
    if (out?.error) showToast(out.error, 'err')
    else { await loadMemoryKb(); updateMemoryKbPartial(); showToast('已写入长期记忆库', 'ok') }
    return
  }
  if (act === 'kb-edit') {
    const cur = (memKbData?.items || []).find(x => x.id === btn.dataset.id)
    if (!cur) return
    const r = await openModal({
      title: '编辑长期记忆',
      message: '直接修正错别字、分类、重要度或标签（如需保留旧版本演化史请使用「迭代」）：',
      okText: '保存修改',
      fields: [
        { label: '标题', value: cur.title },
        { label: '分类', type: 'select', value: cur.category, options: [
          { value: 'preference', label: '偏好 (Preference)' },
          { value: 'fact', label: '事实 (Fact)' },
          { value: 'decision', label: '架构决策 (Decision)' },
          { value: 'lesson', label: '踩坑教训 (Lesson)' },
          { value: 'entity', label: '项目/人/实体 (Entity)' },
        ] },
        { label: '记忆正文', multiline: true, rows: 5, value: cur.content },
        { label: '标签（逗号分隔）', value: (cur.tags || []).join(', ') },
        { label: '重要度', type: 'select', value: String(cur.importance || 3), options: [
          { value: '5', label: '★★★★★ 极高' },
          { value: '4', label: '★★★★ 高' },
          { value: '3', label: '★★★ 中等' },
          { value: '2', label: '★★ 较低' },
          { value: '1', label: '★ 仅备忘' },
        ] },
      ],
    })
    if (!r || !r.f2) return
    const out = await autoCall('/concierge/memory-kb', {
      action: 'update', id: cur.id, title: r.f0, category: r.f1, content: r.f2, tags: r.f3, importance: Number(r.f4) || 3,
    })
    if (out?.error) showToast(out.error, 'err')
    else { await loadMemoryKb(); updateMemoryKbPartial(); showToast('记忆已更新', 'ok') }
    return
  }
  if (act === 'kb-pin') {
    const nextPinned = btn.dataset.pinned !== '1'
    const out = await withBusy(btn, () => autoCall('/concierge/memory-kb', { action: 'pin', id: btn.dataset.id, pinned: nextPinned }))
    if (out?.error) showToast(out.error, 'err')
    else { await loadMemoryKb(); updateMemoryKbPartial(); showToast(nextPinned ? '已置顶为核心记忆' : '已取消置顶', 'ok') }
    return
  }
  if (act === 'kb-supersede') {
    const cur = (memKbData?.items || []).find(x => x.id === btn.dataset.id)
    if (!cur) return
    const r = await openModal({
      title: '迭代更新记忆（保留旧版本历史）',
      message: '将创建一条新版本记忆并自动使旧版本失效（不再被召回），勾上「显示已替代历史」可随时回看旧版：',
      okText: '提交新版本',
      fields: [
        { label: '新标题', value: cur.title },
        { label: '更新后的内容', multiline: true, rows: 5, value: cur.content },
        { label: '标签（逗号分隔）', value: (cur.tags || []).join(', ') },
      ],
    })
    if (!r || !r.f1) return
    const out = await autoCall('/concierge/memory-kb', { action: 'supersede', id: cur.id, title: r.f0, content: r.f1, tags: r.f2 })
    if (out?.error) showToast(out.error, 'err')
    else { await loadMemoryKb(); updateMemoryKbPartial(); showToast('已迭代更新，旧版本已归档失效', 'ok') }
    return
  }
  if (act === 'kb-delete') {
    const ok = await openModal({ title: '删除长期记忆', message: '确定从长期记忆库中永久删除这条记录吗？', okText: '删除', danger: true })
    if (!ok) return
    const out = await withBusy(btn, () => autoCall('/concierge/memory-kb', { action: 'delete', id: btn.dataset.id }))
    if (out?.error) showToast(out.error, 'err')
    else { await loadMemoryKb(); updateMemoryKbPartial(); showToast('已删除记忆', 'ok') }
    return
  }
  if (act === 'ledger-page') {
    memLedgerPage = Number(btn.dataset.page) || 1
    const host = $('memLedgerListHost')
    if (host) host.innerHTML = renderLedgerListHtml(lastMemData?.ledger || [])
    else paintMemoryTab()
    return
  }
  if (act === 'pick-ch') { memChSel = btn.dataset.ch || ''; paintMemoryTab(); return }
  if (act === 'view-epoch') {
    const targetWs = btn.dataset.ws
    if (targetWs && targetWs !== wsId && state.workspaces.some(w => w.id === targetWs)) {
      wsId = targetWs
      const nextCh = chansOf(wsId)[0]
      if (nextCh) chId = nextCh.id
      onWorkspaceChanged()
      renderNav()
    }
    switchView('chat')
    void viewGeneration(Number(btn.dataset.epoch))
    return
  }
  if (act === 'save-intent') {
    const text = $('memIntentInput')?.value ?? ''
    const out = await withBusy(btn, async () => autoCall('/concierge/memory', { action: 'save-intent', text }))
    if (out?.error) showToast(out.error, 'err')
    else { if (lastMemData) lastMemData.intent = text; showToast('全局既定约束已保存', 'ok') }
    return
  }
  if (act === 'save-ch-inline') {
    const text = $('memChEditor')?.value ?? ''
    const chIdTarget = btn.dataset.ch
    const out = await withBusy(btn, async () => autoCall('/concierge/memory', { action: 'save-channel', channelId: chIdTarget, text }))
    if (out?.error) showToast(out.error, 'err')
    else { showToast('频道记忆已保存', 'ok'); await renderMemory() }
    return
  }
  if (act === 'export-ledger') {
    const entries = lastMemData?.ledger || []
    const md = '# 历史工作履历\n\n' + entries.map(x => `- [${String(x.endedAt || x.createdAt || '').slice(0, 10)}] (${x.workspace}) **${x.title}** — ${x.summary || x.outcome}`).join('\n')
    try { await navigator.clipboard.writeText(md); showToast('已复制 ' + entries.length + ' 条工作履历到剪贴板', 'ok') }
    catch { showToast('复制失败', 'err') }
    return
  }
  if (act === 'clear-ch') {
    const ok = await openModal({ title: '清空频道记忆', message: '确定清空「#' + (btn.dataset.name || '') + '」的自动流水记忆吗？不会删除聊天记录与永久工作履历。', okText: '清空', danger: true })
    if (!ok) return
    const out = await withBusy(btn, async () => autoCall('/concierge/memory', { action: 'clear-channel', channelId: btn.dataset.ch }))
    if (out?.error) showToast(out.error, 'err')
    else { showToast('已清空该频道记忆', 'ok'); await renderMemory(); }
  }
})

