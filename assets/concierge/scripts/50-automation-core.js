// ── 自动化管理页 ──
let autoTab = 'schedule'
let autoSeq = 0
async function autoCall(path, payload) {
  try {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload || {}) })
    const data = await r.json().catch(() => null)
    if (!r.ok) return { error: data?.error || ('HTTP ' + r.status) }
    return data ?? {}
  } catch (err) {
    return { error: err?.message || String(err) }
  }
}
function autoEvery(sec) {
  if (!sec) return '手动'
  if (sec % 3600 === 0) return '每 ' + (sec / 3600) + ' 小时'
  if (sec % 60 === 0) return '每 ' + (sec / 60) + ' 分钟'
  return '每 ' + sec + ' 秒'
}
async function renderAutomation() {
  const seq = ++autoSeq
  const tab = autoTab
  const body = $('autoBody')
  body.innerHTML = '<div class="auto-empty">读取中…</div>'
  try {
    if (tab === 'schedule') {
      // 列表走 GET：POST 只接受 add/update/toggle/remove/fire/tick，别的地方都没有 list 这个动作。
      const d = await (await fetch('/concierge/schedule')).json()
      if (seq !== autoSeq) return
      const list = d.schedules || []
      body.innerHTML = list.length ? list.map(s =>
        '<div class="auto-row' + (s.enabled === false ? ' off' : '') + '" data-id="' + esc(s.id) +
        '" data-every="' + esc(s.everySeconds || '') + '" data-daily="' + esc(s.dailyAt || '') + '" data-cron="' + esc(s.cron || '') + '">' +
        '<div class="auto-main"><div class="auto-name">' + esc(s.name) + '</div>' +
        '<div class="auto-meta">' + esc(s.cron ? 'cron ' + s.cron : s.dailyAt ? '每天 ' + s.dailyAt : autoEvery(s.everySeconds)) +
        ' · ' + esc(s.channelId || '') + ' · ' + esc(String(s.text || '').slice(0, 40)) + '</div></div>' +
        '<div class="auto-acts"><button data-act="edit" data-kind="schedule" data-id="' + esc(s.id) + '"' +
        ' data-every="' + esc(s.everySeconds || '') + '" data-daily="' + esc(s.dailyAt || '') + '" data-cron="' + esc(s.cron || '') + '">改</button>' +
        '<button data-act="fire" data-id="' + esc(s.id) + '">立即跑</button>' +
        '<button data-act="toggle" data-id="' + esc(s.id) + '" data-on="' + (s.enabled !== false) + '">' +
        (s.enabled === false ? '启用' : '暂停') + '</button>' +
        '<button class="danger" data-act="remove" data-id="' + esc(s.id) + '">删除</button></div></div>').join('')
        : '<div class="auto-empty">还没有定时任务。它到点会自己开票干活。</div>'
      body.innerHTML += '<div class="auto-foot"><button class="mini brand" data-new="schedule">新建定时任务</button></div>'
    } else if (tab === 'feed') {
      const d = await (await fetch('/concierge/feed')).json()
      if (seq !== autoSeq) return
      const list = (d.feeds || []).filter(f => f.kind !== 'probe')
      body.innerHTML = list.length ? list.map(f =>
        '<div class="auto-row' + (f.enabled === false ? ' off' : '') + '" data-id="' + esc(f.id) +
        '" data-every="' + esc(f.everySeconds || '') + '" data-cron="' + esc(f.cron || '') + '">' +
        '<div class="auto-main"><div class="auto-name">' + esc(f.name) + ' <span style="color:var(--text-3);font-size:10.5px">' + esc(f.kind) + '</span></div>' +
        '<div class="auto-meta">' + esc(f.url || '(用 repoDir 盘点)') + ' · ' + esc(f.cron ? 'cron ' + f.cron : autoEvery(f.everySeconds)) + '</div></div>' +
        '<div class="auto-acts"><button data-act="edit" data-kind="feed" data-id="' + esc(f.id) + '" data-name="' + esc(f.name) + '" data-every="' + esc(f.everySeconds || '') + '" data-cron="' + esc(f.cron || '') + '">改节奏</button>' +
        '<button data-act="toggle" data-kind="feed" data-id="' + esc(f.id) + '" data-on="' + (f.enabled !== false) + '">' +
        (f.enabled === false ? '启用' : '暂停') + '</button>' +
        '<button class="danger" data-act="remove" data-kind="feed" data-id="' + esc(f.id) + '">删除</button></div></div>').join('')
        : '<div class="auto-empty">还没有订阅源。</div>'
      body.innerHTML += '<div class="auto-foot"><button class="mini brand" data-new="rss">加 RSS 源</button>' +
        '<button class="mini" data-new="cve">加 CVE 源</button>' +
        '<button class="mini" data-act="poll">立即轮询一次</button></div>'
    } else if (tab === 'branch') {
      const d = await autoCall('/concierge/branches', { action: 'list' })
      if (seq !== autoSeq) return
      if (d?.error) throw new Error(d.error)
      const repos = d.repos || []
      body.innerHTML = (repos.length ? repos.map(r2 =>
        '<div class="auto-row">' +
        '<div class="auto-main"><div class="auto-name">' + esc(String(r2.dir || '').split(/[/\\]/).filter(Boolean).pop() || r2.dir) + '</div>' +
        '<div class="auto-meta">' + esc(r2.dir) + ' · 主分支 ' + esc(r2.base) + ' · 票分支 ' + r2.tickets + ' 个，其中已合并 ' + r2.merged + ' 个</div></div>' +
        '<div class="auto-acts"><button data-act="prune" data-dir="' + esc(r2.dir) + '">清理已合并</button></div></div>').join('')
        : '<div class="auto-empty">没有找到 git 仓库。</div>') +
        '<p class="auto-note">只删「已经合进主分支」的 ticket/* 分支；没合并的一律不动，工作树占用的会自动跳过。</p>'
    } else {
      const d = await (await fetch('/concierge/feed')).json()
      if (seq !== autoSeq) return
      const list = (d.feeds || []).filter(f => f.kind === 'probe')
      body.innerHTML = list.length ? list.map(f =>
        '<div class="auto-row' + (f.enabled === false ? ' off' : '') + '">' +
        '<div class="auto-main"><div class="auto-name">' + esc(f.name) + '</div>' +
        '<div class="auto-meta">' + (f.probes || []).map(pr => esc(pr.name || pr.url || '')).join(' · ') + '</div>' +
        '<div class="auto-meta">' + autoEvery(f.everySeconds) + ' · ' + ((f.probes || []).length) + ' 个探针 · ' + (f.enabled === false ? '已暂停' : '运行中') + '</div></div>' +
        '<div class="auto-acts"><button data-act="toggle" data-kind="feed" data-id="' + esc(f.id) + '" data-on="' + (f.enabled !== false) + '">' +
        (f.enabled === false ? '启用' : '暂停') + '</button>' +
        '<button class="danger" data-act="remove" data-kind="feed" data-id="' + esc(f.id) + '">删除</button></div></div>').join('')
        : '<div class="auto-empty">还没有巡检探针。健康时它不说话，异常才开票。</div>'
      body.innerHTML += '<div class="auto-foot"><button class="mini brand" data-new="probe">新建巡检</button></div>'
    }
  } catch (e) {
    if (seq === autoSeq) body.innerHTML = '<div class="auto-empty" style="color:var(--err)">' + esc(e.message) + '</div>'
  }
}
async function openAutomation(tab) {
  if (tab) autoTab = tab
  document.querySelectorAll('#autoTabs .auto-tab').forEach(b => b.classList.toggle('on', b.dataset.tab === autoTab))
  switchView('automation')
}

