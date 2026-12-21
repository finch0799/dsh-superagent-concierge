// ── 文件夹选择器 ──
let fbPath = '', fbShowHidden = false, fbPick = null, fbSeq = 0, fbNativeChecked = false;
const fbMask = $('fbMask'), fbList = $('fbList'), fbCrumbs = $('fbCrumbs'), fbPathEl = $('fbPath'), fbName = $('fbName'), fbNativeBtn = $('fbNative');

async function fbProbeNative() {
  if (fbNativeChecked || !fbNativeBtn) return;
  fbNativeChecked = true;
  try {
    const r = await fetch('/concierge/directory-picker');
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.available) fbNativeBtn.style.display = '';
  } catch { /* fallback silently to built-in browser */ }
}

async function fbOpen(start) {
  fbMask.classList.add('on');
  fbName.value = '';
  $('fbTitle').textContent = '选择工作区文件夹';
  void fbProbeNative();
  await fbGo(start || '');
}
function fbClose() { fbMask.classList.remove('on'); }

async function fbGo(path) {
  const seq = ++fbSeq;
  fbList.innerHTML = '<p class="fb-empty">读取中…</p>';
  try {
    const q = new URLSearchParams();
    if (path) q.set('path', path);
    if (fbShowHidden) q.set('hidden', '1');
    const r = await fetch('/concierge/browse?' + q);
    const d = await r.json();
    if (seq !== fbSeq) return;
    if (d.error) { fbList.innerHTML = `<p class="fb-empty">${esc(d.error)}</p>`; return; }
    fbPath = d.path; fbPick = d.path;
    if (fbPathEl) {
      if ('value' in fbPathEl) fbPathEl.value = d.path;
      else fbPathEl.textContent = d.path;
    }
    fbName.value = d.path.split(/[/\\]/).filter(Boolean).at(-1) || 'workspace';
    const drivesEl = $('fbDrives');
    if (drivesEl) {
      const drives = Array.isArray(d.drives) ? d.drives : [];
      drivesEl.style.display = drives.length ? 'flex' : 'none';
      const curRoot = d.path.slice(0, 3).toUpperCase();
      drivesEl.innerHTML = drives.map(dr => `<button type="button" class="fb-drive${dr.toUpperCase() === curRoot ? ' on' : ''}" data-go="${esc(dr)}">${esc(dr)}</button>`).join('');
    }
    // 面包屑：根 + 各级祖先
    fbCrumbs.innerHTML = `<button class="crumb-home" data-go="${esc(d.home)}">~</button>` +
      d.crumbs.map((c, i) => {
        const isLast = i === d.crumbs.length - 1;
        return `<button class="crumb${isLast ? ' cur' : ''}" data-go="${esc(c.path)}">${esc(c.name)}</button>` +
          (isLast ? '' : '<span class="crumb-sep">›</span>');
      }).join('');
    const up = d.parent && d.parent !== d.path
      ? `<div class="fb-item up" data-go="${esc(d.parent)}"><span class="fb-ico">↰</span><span class="fb-name">上一层</span></div>` : '';
    fbList.innerHTML = up + (d.entries.length
      ? d.entries.map(e => `<div class="fb-item" data-go="${esc(e.path)}">
          <span class="fb-ico"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2.5h7A1.5 1.5 0 0 1 19 10v7.5A1.5 1.5 0 0 1 17.5 19h-13A1.5 1.5 0 0 1 3 17.5z"/></svg></span>
          <span class="fb-name">${esc(e.name)}</span></div>`).join('')
      : '<p class="fb-empty">这个目录下没有子目录</p>') +
      (d.truncated ? '<p class="fb-empty">条目太多，只显示前 800 个</p>' : '');
  } catch (e) { if (seq === fbSeq) fbList.innerHTML = `<p class="fb-empty">读取失败：${esc(e.message)}</p>`; }
}

fbCrumbs.addEventListener('click', e => { const b = e.target.closest('[data-go]'); if (b) fbGo(b.dataset.go); });
$('fbDrives')?.addEventListener('click', e => { const b = e.target.closest('[data-go]'); if (b) fbGo(b.dataset.go); });
fbPathEl?.addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') { e.preventDefault(); const v = (fbPathEl.value || '').trim(); if (v) void fbGo(v); }
});
fbName?.addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') { e.preventDefault(); $('fbOk')?.click(); }
});
fbList.addEventListener('click', e => { const b = e.target.closest('[data-go]'); if (b) fbGo(b.dataset.go); });
fbNativeBtn?.addEventListener('click', async () => {
  const prev = fbNativeBtn.textContent;
  fbNativeBtn.disabled = true;
  fbNativeBtn.textContent = '选择中…';
  try {
    const r = await fetch('/concierge/directory-picker', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.error) { showToast(d.error || '无法打开系统选择框', 'err'); return; }
    if (d.path) {
      await fbGo(d.path);
      showToast('已定位到所选文件夹', 'ok');
    }
  } catch (e) { showToast(e.message || '打开系统选择框失败', 'err'); }
  finally {
    fbNativeBtn.disabled = false;
    fbNativeBtn.textContent = prev || '系统选择…';
  }
});
$('fbHidden').addEventListener('click', () => {
  fbShowHidden = !fbShowHidden;
  $('fbHidden').textContent = fbShowHidden ? '隐藏隐藏项' : '显示隐藏';
  fbGo(fbPath);
});
$('fbNew').addEventListener('click', async () => {
  const r = await openModal({ title: "新文件夹", fields: [{ label: "名称", placeholder: "例如：notes" }] });
  if (!r || !r.f0) return;
  const name = r.f0;
  if (!name?.trim()) return;
  try {
    const r = await fetch('/concierge/mkdir', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parent: fbPath, name: name.trim() }) });
    const d = await r.json();
    if (d.error) { showToast(d.error, 'err'); return; }
    await fbGo(fbPath);
  } catch (e) { showToast(e.message, 'err'); }
});
$('fbClose').addEventListener('click', fbClose);
$('fbCancel').addEventListener('click', fbClose);
fbMask.addEventListener('click', e => { if (e.target === fbMask) fbClose(); });
$('fbOk').addEventListener('click', async () => {
  const typed = (fbPathEl && 'value' in fbPathEl ? fbPathEl.value : '').trim();
  const chosen = typed || fbPath;
  const name = (fbName.value || '').trim() || (chosen.split(/[/\\]/).filter(Boolean).at(-1) || 'workspace');
  // 同一个目录已经当过工作区：直接切过去，不重复添加
  const same = state.workspaces.find(w => w.dir === chosen);
  if (same) {
    wsId = same.id; chId = chansOf(wsId)[0]?.id ?? null;
    viewingEpoch = null; lastRev = 0; resetPagination(); onWorkspaceChanged();
    fbClose(); sig = ''; await load(true); return;
  }
  const id = 'ws-' + Date.now().toString(36);
  const next = { ...state, workspaces: [...state.workspaces, { id, name, dir: chosen }],
    channels: [...state.channels, { id: 'ch-' + Date.now().toString(36), workspaceId: id, kind: 'group',
      name: '全员群', roleIds: state.roles.map(r => r.id) }] };
  await saveStore(next);
  wsId = id; chId = next.channels.at(-1).id;
  viewingEpoch = null; lastRev = 0; resetPagination(); onWorkspaceChanged();
  fbClose(); sig = ''; await load(true);
});

async function saveStore(next) {
  // 按目录去重工作区、按 id 去重频道，避免重复点保存堆积条目
  const byDir = new Map()
  for (const w of next.workspaces ?? []) if (w?.dir) byDir.set(w.dir, w)
  const workspaces = [...byDir.values()]
  const ids = new Set(workspaces.map(w => w.id))
  const byId = new Map()
  for (const c of next.channels ?? []) if (c?.id && ids.has(c.workspaceId)) byId.set(c.id, c)
  try {
    const r = await fetch('/concierge/store', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaces, channels: [...byId.values()], roles: next.roles }) });
    const out = await r.json().catch(() => ({}));
    if (!r.ok || out?.error) {
      showToast(out?.error || ('保存失败 (HTTP ' + r.status + ')'), 'err');
      return false;
    }
    return true;
  } catch (err) {
    showToast('保存失败：' + (err?.message || String(err)), 'err');
    return false;
  }
}

// ── 搜索（默认当前代，可跨代）──
/** 防抖，避免每敲一个字都打一次接口。 */
let searchTimer = null;
let searchSeq = 0;
let searchIdx = -1;
const isMacPlatform = /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || '');
const searchKbdEl = $('searchKbd');
if (searchKbdEl) searchKbdEl.textContent = isMacPlatform ? '⌘K' : 'Ctrl K';

function updateSearchHighlight() {
  const rows = [...document.querySelectorAll('#searchHits .search-hit')];
  if (!rows.length) { searchIdx = -1; return; }
  if (searchIdx < 0) searchIdx = 0;
  if (searchIdx >= rows.length) searchIdx = rows.length - 1;
  rows.forEach((el, i) => el.classList.toggle('cur', i === searchIdx));
  rows[searchIdx]?.scrollIntoView({ block: 'nearest' });
}

function renderSearchShortcuts() {
  const box = document.getElementById("searchHits");
  if (!box) return;
  box.innerHTML = `<div class="search-sec">快捷入口（↑↓ 选择 · Enter 打开）</div>
    <div class="search-hit" data-cmd="kb"><span class="sh-kind">知识库</span><span class="sh-text">打开个人知识库（查看留存成果、标签筛选与 AI 整理）</span></div>
    <div class="search-hit" data-cmd="context"><span class="sh-kind">上下文</span><span class="sh-text">打开上下文资料（选择文件、项目概览、容量占用）</span></div>
    <div class="search-hit" data-cmd="studio"><span class="sh-kind">文档</span><span class="sh-text">打开文档与 PPT 实时协作工作室</span></div>
    <div class="search-hit" data-cmd="memory"><span class="sh-kind">记忆</span><span class="sh-text">打开长期记忆库、全局既定约束与永久工作履历</span></div>
    <div class="search-hit" data-cmd="onboarding"><span class="sh-kind">模型</span><span class="sh-text">打开 API Key 与模型接入向导（含连通性测试与一键重启）</span></div>
    <div class="search-hit" data-cmd="cleanup"><span class="sh-kind">维护</span><span class="sh-text">打开工作区与历史清理中心</span></div>
    <div class="search-hit" data-cmd="report"><span class="sh-kind">办公</span><span class="sh-text">一键生成今日 Markdown 工作日报</span></div>
    <div class="search-hit" data-cmd="typography"><span class="sh-kind">外观</span><span class="sh-text">调节字体、字号、主题与消息列布局</span></div>
    <div class="search-hit" data-cmd="archive"><span class="sh-kind">对话</span><span class="sh-text">开启新对话并携带摘要（旧记录可只读回看）</span></div>`;
  searchIdx = 0;
  updateSearchHighlight();
}

/** 按当前输入和 scope 搜一次，聚合对话消息、任务、长期记忆、工作履历与工作区文件。 */
async function runSearch() {
  const panel = document.getElementById("searchPanel");
  const inp = document.getElementById("searchInput");
  const box = document.getElementById("searchHits");
  const q = (inp.value || "").trim();
  const seq = ++searchSeq;
  if (!q) { renderSearchShortcuts(); return; }
  const scope = document.getElementById("searchAll").checked ? "all" : "current";
  let out = null;
  try {
    out = await (await fetch("/concierge/search?q=" + encodeURIComponent(q) + "&scope=" + scope + "&workspaceId=" + encodeURIComponent(wsId || ''))).json();
  } catch (e) { if (seq === searchSeq) box.innerHTML = '<div class="search-empty">搜索失败：' + esc(e.message) + "</div>"; return; }
  if (seq !== searchSeq) return;
  if (!out?.hits?.length) { box.innerHTML = '<div class="search-empty">没有匹配的消息、记忆或文件</div>'; searchIdx = -1; return; }
  const label = { message: "我说", reply: "回复", ticket: "任务", kb: "知识库", memory: "记忆", ledger: "履历", file: "文件" };
  box.innerHTML = '<div class="search-sec">匹配结果（' + out.hits.length + ' · ↑↓ 选择 · Enter 直达）</div>' + out.hits.map(h =>
    '<div class="search-hit" data-kind="' + esc(h.kind) + '" data-hit-id="' + esc(h.id || '') + '" data-hit-title="' + esc(h.title || '') + '" data-conv="' + esc(h.conversation || '') + '" data-epoch="' + (h.epoch || 1) + '">' +
    '<span class="sh-kind">' + esc(label[h.kind] ?? h.kind) + "</span>" +
    (h.kind === 'memory' || h.kind === 'kb' || h.kind === 'file' || h.kind === 'ledger' ? '' : '<span class="sh-epoch">历史对话 #' + h.epoch + '</span>') +
    '<span class="sh-text">' + esc((h.title ? h.title + " — " : "") + h.text) + "</span></div>").join("");
  panel.dataset.scope = scope;
  searchIdx = 0;
  updateSearchHighlight();
}

/** 点一条结果：支持跳转消息（并定位高亮）、任务抽屉、长期记忆库、工作履历或一键挂载文件。 */
async function openSearchHit(node) {
  const kind = node.dataset.kind || '';
  const hitId = node.dataset.hitId || '';
  const hitTitle = node.dataset.hitTitle || '';
  const conv = node.dataset.conv;
  const epoch = Number(node.dataset.epoch);
  document.getElementById("searchPanel").hidden = true;
  if (kind === 'kb') {
    pkbSelectedId = hitId || pkbSelectedId;
    switchView('kb');
    return;
  }
  if (kind === 'memory') {
    memTab = 'kb';
    memKbQuery = hitTitle || '';
    switchView('memory');
    return;
  }
  if (kind === 'ledger') {
    memTab = 'ledger';
    memLedgerFilter = hitTitle || '';
    switchView('memory');
    return;
  }
  if (kind === 'file' && hitId) {
    if (!attachedContextFiles.includes(hitId)) {
      if (attachedContextFiles.length >= 6) showToast('单条消息最多挂载 6 个文件', 'err');
      else { attachedContextFiles.push(hitId); renderCtxAttachBar(); showToast('已挂载文件 @' + hitId, 'ok'); }
    }
    switchView('chat');
    input.focus();
    return;
  }
  if (kind === 'ticket' && hitId && ticketOf(hitId)) {
    switchView('chat');
    openDrawer(hitId);
    return;
  }
  if (view !== 'chat') switchView('chat');
  if (conv) {
    const target = state.channels.find(c => c.id === conv || (Array.isArray(state.aliases?.[c.id]) && state.aliases[c.id].includes(conv)));
    if (target) {
      if (wsId !== target.workspaceId) { wsId = target.workspaceId; onWorkspaceChanged(); }
      chId = target.id;
      markCurrent();
    }
  }
  resetPagination();
  if (Number.isInteger(epoch) && epoch !== currentEpoch()) await viewGeneration(epoch);
  else { viewingEpoch = null; sig = ""; lastRev = 0; await load(true); }
  if (hitId) {
    setTimeout(() => {
      const el = document.querySelector('[data-id="' + cssEsc(hitId) + '"]');
      if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); }
    }, 80);
  }
}

function openSpotlight() {
  const panel = document.getElementById("searchPanel");
  const inp = document.getElementById("searchInput");
  if (!panel) return;
  panel.hidden = false;
  if (inp) { inp.focus(); inp.select(); }
  if (!inp?.value?.trim()) renderSearchShortcuts();
}
document.getElementById("searchBtn")?.addEventListener("click", () => {
  const panel = document.getElementById("searchPanel");
  if (panel.hidden) openSpotlight();
  else panel.hidden = true;
});
document.getElementById("mobileSearchBtn")?.addEventListener("click", openSpotlight);
document.getElementById("searchPanel")?.addEventListener("click", e => {
  if (e.target === e.currentTarget) e.currentTarget.hidden = true;
});
document.getElementById("searchClose")?.addEventListener("click", () => { document.getElementById("searchPanel").hidden = true; });
document.getElementById("searchInput")?.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { void runSearch(); }, 180);
});
document.getElementById("searchInput")?.addEventListener("keydown", e => {
  if (e.isComposing || e.keyCode === 229) return;
  const rows = [...document.querySelectorAll('#searchHits .search-hit')];
  if (!rows.length) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); searchIdx = (searchIdx + 1) % rows.length; updateSearchHighlight(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); searchIdx = (searchIdx - 1 + rows.length) % rows.length; updateSearchHighlight(); }
  else if (e.key === 'Enter') { e.preventDefault(); const cur = rows[searchIdx >= 0 ? searchIdx : 0]; if (cur) cur.click(); }
});
document.getElementById("searchAll")?.addEventListener("change", () => { void runSearch(); });
document.getElementById("searchHits")?.addEventListener("click", e => {
  const cmd = e.target.closest("[data-cmd]");
  if (cmd) {
    document.getElementById("searchPanel").hidden = true;
    const c = cmd.dataset.cmd;
    if (c === 'kb') { switchView('kb'); }
    else if (c === 'context') { void openContextWorkbench('files'); }
    else if (c === 'onboarding') { void openOnboardingWizard(); }
    else if (c === 'studio') { switchView('chat'); void openCanvasDrawer(undefined, false); }
    else if (c === 'memory') switchView('memory');
    else if (c === 'cleanup') { sysTab = 'env'; switchView('system'); }
    else if (c === 'report') void openDailyReport();
    else if (c === 'typography') { sysTab = 'appearance'; switchView('system'); }
    else if (c === 'archive') void archiveGeneration();
    return;
  }
  const hit = e.target.closest(".search-hit[data-kind]");
  if (hit) void openSearchHit(hit);
});

// ── 模型（只读展示 + 成员级覆盖）──
/** 部署默认模型与可选路由；只读，因为改全局默认会在下次部署时被覆盖。 */
let modelCatalog = null;
let modelsLoading = null;

function paintModels() {
  const pill = document.getElementById("modelPill");
  if (!pill) return;
  const def = modelCatalog?.default;
  const effTag = def?.reasoningEffort ? " · " + effortLabel(def.reasoningEffort) : "";
  pill.textContent = def ? "模型 · " + def.model + effTag : "模型 · 未配置";
  const names = (modelCatalog?.groups ?? []).flatMap(g => (g.models ?? []).map(m => m.id));
  pill.title = def ? "部署默认：" + def.provider + "/" + def.model + (def.reasoningEffort ? "（思考强度：" + effortLabel(def.reasoningEffort) + "）" : "") + (names.length ? "（可选 " + names.length + " 个；成员可单独覆盖）" : "") : "还没有配置模型";
  // 每个成员实际生效的模型写进 title，点成员时能一眼看出差异
  for (const node of nav.querySelectorAll("[data-ch]")) {
    const id = node.dataset.ch;
    const c = (state.channels ?? []).find(x => x.id === id);
    const role = c && c.kind === "dm" ? (state.roles ?? []).find(r => r.id === c.roleIds[0]) : null;
    if (role?.model) node.title = "模型：" + role.model.model + (role.model.reasoningEffort ? " · " + effortLabel(role.model.reasoningEffort) : "");
  }
  paintQuickEffortPill();
}

/** 更新输入框工具栏「思考档位」快捷胶囊文本与激活态。 */
function paintQuickEffortPill() {
  const btn = document.getElementById("quickEffortBtn");
  if (!btn) return;
  const ov = modelCatalog?.overrides?.evalModel;
  const eff = ov?.reasoningEffort || modelCatalog?.default?.reasoningEffort || "";
  const map = {
    "": { ic: "⚡", txt: "思考：默认" },
    off: { ic: "⚡", txt: "思考：快速" },
    minimal: { ic: "⚡", txt: "思考：极简" },
    low: { ic: "💡", txt: "思考：轻量" },
    medium: { ic: "🧠", txt: "思考：适中" },
    high: { ic: "🔥", txt: "思考：深度" },
    xhigh: { ic: "🔥", txt: "思考：超深" },
  };
  const spec = map[eff] || { ic: "🧠", txt: "思考：" + effortLabel(eff) };
  btn.textContent = spec.ic + " " + spec.txt;
  btn.classList.toggle("on", Boolean(ov?.reasoningEffort));
  btn.title = ov?.reasoningEffort
    ? `当前主对话思考强度：${effortLabel(ov.reasoningEffort)}（点击切换）`
    : "快捷切换主对话思考深度（立即生效，无需重启）";
}

async function quickSwitchEvalEffort(effort) {
  if (!modelCatalog) await loadModels();
  const def = modelCatalog?.default;
  const cur = modelCatalog?.overrides?.evalModel;
  if (!def?.provider && !cur?.provider) {
    showToast("请先配置模型 API Key", "err");
    void openOnboardingWizard();
    return;
  }
  const provider = cur?.provider || def.provider;
  const model = cur?.model || def.model;
  const nextModel = effort ? { provider, model, reasoningEffort: effort } : null;
  const out = await autoCall('/concierge/model-overrides', { target: 'eval', model: nextModel });
  if (out === undefined) return;
  if (out?.error) { showToast(out.error, 'err'); return; }
  modelCatalog = null;
  await loadModels();
  if (view === 'system') void renderSystem();
  showToast(out?.note || (effort ? `已切换为「${effortLabel(effort)}」，下条消息生效` : "已恢复默认思考强度"), "ok");
}

document.getElementById("quickEffortBtn")?.addEventListener("click", e => {
  e.preventDefault();
  e.stopPropagation();
  const rect = e.currentTarget.getBoundingClientRect();
  const curEff = modelCatalog?.overrides?.evalModel?.reasoningEffort || "";
  const mark = id => (curEff === id ? "✓ " : "　 ");
  openMenu(rect.left, Math.max(12, rect.top - 180), [
    { label: mark("") + "默认（跟随模型）", onClick: () => void quickSwitchEvalEffort("") },
    { label: mark("off") + "⚡ 快速响应（关闭思考）", onClick: () => void quickSwitchEvalEffort("off") },
    { label: mark("low") + "💡 轻量思考（low）", onClick: () => void quickSwitchEvalEffort("low") },
    { label: mark("medium") + "🧠 适中思考（medium）", onClick: () => void quickSwitchEvalEffort("medium") },
    { label: mark("high") + "🔥 深度思考（high）", onClick: () => void quickSwitchEvalEffort("high") },
  ]);
});

/** 读一次模型目录，把顶栏的 pill 刷成"当前默认"。 */
async function loadModels() {
  if (modelsLoading) return modelsLoading;
  modelsLoading = (async () => {
    try { modelCatalog = await (await fetch("/concierge/models")).json(); }
    catch { modelCatalog = null; }
    paintModels();
  })();
  try { return await modelsLoading; } finally { modelsLoading = null; }
}

function buildModelSelectOptions() {
  const groups = modelCatalog?.groups ?? [];
  const flat = groups.flatMap(g => (g.models ?? []).map(m => ({ id: m.id, name: m.name ?? m.id, provider: g.id })));
  const def = modelCatalog?.default;
  if (def && !flat.some(m => m.provider === def.provider && m.id === def.model)) {
    flat.unshift({ id: def.model, name: def.model, provider: def.provider });
  }
  return { groups, flat };
}

/** 成员编辑弹窗里可选模型与思考强度：留空表示跟随部署默认。返回 undefined 表示没改。 */
async function pickMemberModel(role) {
  const { groups, flat } = buildModelSelectOptions();
  if (!flat.length) { showToast("没有可选的模型：先在模型设置中配好 provider", "err"); return undefined; }
  const def = modelCatalog?.default;
  const current = role?.model ? `${role.model.provider}::${role.model.model}` : "";
  const curEffort = role?.model?.reasoningEffort || "";
  const options = [
    { value: "", label: "跟随部署默认" + (def ? `（${def.model}）` : "") },
    ...flat.map(m => ({ value: `${m.provider}::${m.id}`, label: `${m.name} (${m.provider}/${m.id})` })),
  ];
  const r = await openModal({
    title: `为「${role.name}」选择模型与思考强度`,
    message: "仅对之后新建的任务生效，正在运行的任务不受影响。",
    okText: "保存设置",
    fields: [
      { label: "模型路由", type: "select", value: current, options },
      { label: "思考强度（可选）", type: "select", value: curEffort, options: effortSelectOptions("跟随模型默认") },
    ],
  });
  if (!r) return undefined;
  const val = String(r.f0 || "").trim();
  const effort = String(r.f1 || "").trim().toLowerCase();
  if (!val && !effort) return null;
  let provider = def?.provider || groups[0]?.id || "";
  let model = def?.model || flat[0]?.id || "";
  if (val) {
    const idx = val.indexOf("::");
    if (idx > 0) { provider = val.slice(0, idx); model = val.slice(idx + 2); }
    else {
      const hit = flat.find(m => m.id === val) ?? flat.find(m => m.name === val);
      provider = hit?.provider ?? provider;
      model = hit?.id ?? val;
    }
  }
  if (!provider || !model) return null;
  return effort ? { provider, model, reasoningEffort: effort } : { provider, model };
}

/** 成员编辑弹窗里可选模型：留空表示跟随部署默认。返回 null 表示清掉覆盖。 */
async function setRoleModel(roleId) {
  const role = (state.roles ?? []).find(r => r.id === roleId);
  if (!role) return;
  if (!modelCatalog) await loadModels();
  const picked = await pickMemberModel(role);
  if (picked === undefined) return;
  const next = { ...state, roles: state.roles.map(r => r.id !== roleId ? r
    : picked ? { ...r, model: picked } : (() => { const { model: _drop, ...rest } = r; return rest })()) };
  await saveStore(next);
  await load(true);
  if (view === 'system') void renderSystem();
  showToast(picked
    ? `已为「${role.name}」设置模型：${picked.model}${picked.reasoningEffort ? ' · ' + effortLabel(picked.reasoningEffort) : ''}`
    : `「${role.name}」已改回跟随部署默认`, "ok");
}

/** 配置主协调者（eval）或默认执行器（executor）的独立模型与思考强度，保存后立即生效。 */
async function setSystemModelOverride(target) {
  if (!modelCatalog) await loadModels();
  const { groups, flat } = buildModelSelectOptions();
  if (!flat.length) { showToast("还没有可用模型：请先配置 API Key 并重启引擎", "err"); return; }
  const isEval = target === 'eval';
  const def = modelCatalog?.default;
  const cur = isEval ? modelCatalog?.overrides?.evalModel : modelCatalog?.overrides?.executorModel;
  const currentVal = cur ? `${cur.provider}::${cur.model}` : "";
  const curEffort = cur?.reasoningEffort || "";
  const options = [
    { value: "", label: "跟随部署默认" + (def ? `（${def.model}）` : "") },
    ...flat.map(m => ({ value: `${m.provider}::${m.id}`, label: `${m.name} (${m.provider}/${m.id})` })),
  ];
  const r = await openModal({
    title: isEval ? "配置对话助手模型与思考强度" : "配置任务执行模型与思考强度",
    message: isEval
      ? "对话助手负责理解你的消息、直接回答或安排任务。设为「关闭」或「轻量思考」可明显加快首字响应速度。"
      : "任务执行模型负责实际读写文件、查资料和运行命令。复杂任务建议保持「适中」或「深度思考」。",
    okText: "保存并生效",
    fields: [
      { label: "模型路由", type: "select", value: currentVal, options },
      { label: "思考强度", type: "select", value: curEffort, options: effortSelectOptions("跟随部署默认") },
    ],
  });
  if (!r) return;
  const val = String(r.f0 || "").trim();
  const effort = String(r.f1 || "").trim().toLowerCase();
  let nextModel = null;
  if (val || effort) {
    let provider = def?.provider || groups[0]?.id || "";
    let model = def?.model || flat[0]?.id || "";
    if (val) {
      const idx = val.indexOf("::");
      if (idx > 0) { provider = val.slice(0, idx); model = val.slice(idx + 2); }
      else {
        const hit = flat.find(m => m.id === val) ?? flat.find(m => m.name === val);
        provider = hit?.provider ?? provider;
        model = hit?.id ?? val;
      }
    }
    if (provider && model) nextModel = effort ? { provider, model, reasoningEffort: effort } : { provider, model };
  }
  const out = await autoCall('/concierge/model-overrides', { target, model: nextModel });
  if (out === undefined) return;
  if (out?.error) { showToast(out.error, 'err'); return; }
  modelCatalog = null;
  await loadModels();
  if (view === 'system') void renderSystem();
  showToast(out?.note ? out.note : (nextModel
    ? `已更新${isEval ? '对话助手' : '任务执行'}：${nextModel.model}${nextModel.reasoningEffort ? ' · ' + effortLabel(nextModel.reasoningEffort) : ''}`
    : `${isEval ? '对话助手' : '任务执行'}已恢复跟随默认设置`), "ok");
}

// ── 归档并新开 ──
/** 当前工作区的代数；没有记录就是第 1 代。 */
const currentEpoch = () => Number(ws()?.currentEpoch ?? 1);

/** 把顶栏的代数标签刷成当前代，并在回看旧代时点出「只读」。 */
function paintEpoch() {
  const btn = document.getElementById("epochBtn");
  if (!btn) return;
  const e = currentEpoch();
  const past = (ws()?.epochs ?? []).length;
  const isPro = document.documentElement.getAttribute('data-ui-mode') === 'pro';
  if (viewingEpoch !== null) {
    btn.textContent = "历史对话 #" + viewingEpoch + " ▾";
  } else {
    btn.textContent = isPro ? ("对话 #" + e + " ▾") : (past ? "当前对话 ▾" : "新对话 ▾");
  }
  btn.title = past ? "当前是第 " + e + " 段对话；已有 " + past + " 段历史记录（只读可查）" : "当前是第 " + e + " 段对话；点击可开启新对话";
  btn.classList.toggle("on", viewingEpoch !== null);
  const de = $('dockEpoch');
  if (de) de.textContent = viewingEpoch !== null ? `历史 #${viewingEpoch}（只读）` : (isPro ? `对话 #${e}` : '当前对话');
  // 回看旧代时顶部有一条明显的只读横幅，避免有人在里面等新回复
  const banner = document.getElementById("epochBanner");
  if (banner) {
    banner.hidden = viewingEpoch === null;
    if (viewingEpoch !== null) banner.textContent = "只读模式：正在回看历史对话 #" + viewingEpoch + "，不能继续发送消息。";
  }
  // 旧代里不该有写操作入口
  const arch = document.getElementById("archiveBtn");
  if (arch) arch.disabled = viewingEpoch !== null;
  const box = document.getElementById("composer");
  if (box) box.classList.toggle("readonly", viewingEpoch !== null);
}

/** 顶栏那一颗「上下文」胶囊：占窗口多少、压缩过几次。没读数就不显示，别假装是 0。 */
function paintContext() {
  const pill = document.getElementById("contextPill");
  if (!pill) return;
  const c = state.context;
  const dockText = $('dockCtxText');
  const dockFill = $('dockFill');
  if (!c || c.usedTokens === undefined) {
    pill.hidden = true;
    if (dockText) dockText.textContent = '上下文 —';
    if (dockFill) { dockFill.style.width = '0%'; dockFill.classList.remove('warn', 'hot'); }
    return;
  }
  pill.hidden = false;
  const k = v => v >= 1000 ? Math.round(v / 100) / 10 + "k" : String(v);
  const pct = typeof c.ratio === "number" ? Math.round(c.ratio * 100) : null;
  pill.textContent = "上下文 " + (pct !== null ? pct + "%" : "~" + k(c.usedTokens) + " tok");
  if (dockText) dockText.textContent = pct !== null ? `上下文 ${pct}%` : `~${k(c.usedTokens)} tok`;
  if (dockFill) {
    dockFill.style.width = (pct !== null ? Math.min(100, Math.max(4, pct)) : 12) + '%';
    dockFill.classList.toggle('warn', pct !== null && pct >= 60 && pct < 80);
    dockFill.classList.toggle('hot', pct !== null && pct >= 80);
  }
  // 三档：60% 以下中性，60~80% 琥珀，80% 以上红——红色同时也是该归档的信号。
  pill.classList.toggle("warn", pct !== null && pct >= 60 && pct < 80);
  pill.classList.toggle("hot", pct !== null && pct >= 80);
  const how = c.confidence === "measured" ? "实测" : c.confidence === "post-compaction" ? "压缩后估算"
    : c.confidence === "cold" ? "冷启动估算" : "估算";
  const parts = [c.contextWindow !== undefined ? k(c.usedTokens) + " / " + k(c.contextWindow) + " tokens" : "~" + k(c.usedTokens) + " tokens",
    how + "（" + (c.ratio !== undefined ? "按窗口比值" : "无窗口数据") + "）"];
  if (c.compactions) parts.push("已压缩 " + c.compactions + " 次");
  // 压缩过就直说：早期上下文已被摘要稀释，这时候换代比等空间更该做。
  if (c.compactions >= 2) parts.push("建议趁空闲归档");
  pill.title = parts.join(" · ");
  // 软红线：只提示，不拦。宿主已开自动压缩，外层红线会抢在它生效前把系统冻死。
  const warn = document.getElementById("contextBanner");
  if (warn) {
    const simple = isSimpleUiMode();
    const overLimit = typeof c.ratio === "number" && c.ratio >= 0.75;
    const hot = simple ? overLimit : (overLimit || (c.compactions ?? 0) >= 2);
    warn.hidden = !hot || viewingEpoch !== null;
    if (!warn.hidden) {
      if (simple) {
        warn.textContent = overLimit
          ? "当前对话已经比较长了（" + Math.round(c.ratio * 100) + "%），建议点右上角「新对话」开启一段干净的对话，旧记录仍可回看。"
          : "当前对话已经自动整理过较早的内容，如果回复变慢，可以点右上角「新对话」重新开始。";
      } else {
        warn.textContent = (overLimit
          ? "当前对话的上下文已经用了 " + Math.round(c.ratio * 100) + "%；"
          : "当前对话已经自动压缩过 " + c.compactions + " 次，早期细节已被摘要稀释；")
          + "建议趁没有任务在跑时开启新对话，点「开启新对话（保留摘要）」会带上交接摘要。";
      }
    }
  }
}

/** 点「第 N 轮」：在当前代和已归档的各代之间切换。 */
function openEpochMenu(anchor) {
  const e = currentEpoch();
  const isPro = document.documentElement.getAttribute("data-ui-mode") === "pro";
  const past = (ws()?.epochs ?? []).slice().sort((a, b) => b.epoch - a.epoch);
  /** 一代关掉时有多大：这就是"一代能撑多久"的分布，没有它阈值只能拍脑袋。 */
  const size = c => {
    if (!c) return "";
    const k = v => v >= 1000 ? Math.round(v / 100) / 10 + "k" : String(v);
    const pct = typeof c.ratio === "number" ? Math.round(c.ratio * 100) + "%" : (c.usedTokens !== undefined ? "~" + k(c.usedTokens) : null);
    if (pct === null) return "";
    return " · 关掉时 " + pct + (c.compactions ? " · 压缩 " + c.compactions + " 次" : "");
  };
  const items = [{ epoch: e, label: "当前对话" + (isPro ? "（#" + e + "）" : "") },
    ...past.filter(p => p.epoch !== e).map(p => ({ epoch: p.epoch, label: "历史对话 #" + p.epoch + " · " + String(p.archivedAt || "").slice(0, 10) + size(p.context) }))];
  const menu = document.getElementById("epochMenu");
  if (!menu) return;
  menu.innerHTML = items.map(it => '<div class="epoch-item' + ((viewingEpoch ?? e) === it.epoch ? " on" : "") +
    '" data-epoch="' + it.epoch + '">' + esc(it.label) + "</div>").join("") +
    '<div class="menu-sep"></div>' +
    '<div class="epoch-item" data-epoch-act="archive" style="color:var(--brand);font-weight:500">开启新对话（保留摘要）…</div>' +
    '<div class="epoch-item" data-epoch-act="memory">查看长期记忆…</div>';
  menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  menu.style.left = Math.min(window.innerWidth - 220, Math.max(8, r.left)) + "px";
  menu.style.top = (r.bottom + 6) + "px";
}

/** 切到某一代：等于当前代就退出只读，否则进入只读回看。 */
async function viewGeneration(epoch) {
  const cur = currentEpoch();
  viewingEpoch = epoch === cur ? null : epoch;
  document.getElementById("epochMenu").hidden = true;
  sig = "";
  lastRev = 0;
  resetPagination();
  atBottom = true;
  paintEpoch();
  paintContext();
  await load(true);
}

/**
 * 归档当前这一代。三步：前置体检（有票在跑就拦下）→ 人确认交接摘要 → 提交。
 * 提交由服务端保证「要么都成要么都没发生」：建新会话失败时 currentEpoch 不变。
 */
async function archiveGeneration() {
  const w = ws();
  if (!w) return;
  const btn = document.getElementById("archiveBtn");
  // 前置体检：把这一代有几条消息、几个任务、能不能归档先摆出来
  let pre = null;
  try {
    pre = await (await fetch("/concierge/archive/preflight?workspaceId=" + encodeURIComponent(w.id))).json();
  } catch (e) { showToast("读不到归档体检结果：" + e.message, 'err'); return; }
  if (pre?.error) { showToast(pre.error, 'err'); return; }
  if (pre && !pre.canArchive) {
    const list = (pre.blocked ?? []).map(t => "· " + t.title).join("\n");
    const loadTxt = pre.load ? "正在算 " + pre.load.running + " 个、排队 " + pre.load.queued + " 个。" : "";
    await openModal({ title: '暂不能归档', message: "还有任务正在运行，请先等它们结束或停止：\n\n" + list + (loadTxt ? "\n\n" + loadTxt : ""), okText: '知道了' });
    return;
  }
  const r = await openModal({
    title: "开启新对话",
    message: "当前对话里有 " + (pre?.messages ?? 0) + " 条消息、" + (pre?.tickets ?? 0) + " 个已完成的任务。\n" +
      "开启后：新消息归入一段干净的新对话，助手的上下文更清爽；旧记录会保留，可随时只读回看。\n" +
      "下面这段话会作为新对话的开场摘要留下：写下正在处理的事和需要遵守的约定，不要猜测。",
    fields: [{ label: "留给新对话的摘要（可修改，会带入新对话）", multiline: true, rows: 8, value: pre?.carryOverSummary ?? "" }],
    okText: "开启新对话",
    danger: true,
  });
  if (!r) return;
  btn.disabled = true;
  try {
    const res = await fetch("/concierge/archive", { method: "POST", headers: { "content-type": "application/json" },
      // 只有真提交了输入框才带 carryOverSummary：`r` 为 true（没有字段）时若写成 `r.f0 ?? ""`，会变成空串，
    // 后端把空串读成"这一轮从空白开始"，于是人看到的草稿被静默丢掉。`undefined` 会被 JSON.stringify 省略。
    body: JSON.stringify({ workspaceId: w.id, carryOverSummary: typeof r === "object" ? r.f0 : undefined }) });
    const out = await res.json();
    if (!res.ok) throw new Error(out?.error ?? ("HTTP " + res.status));
    // 归档之后这一代的界面就该清空：消息区、游标、缓存一并重置，再重新拉一份 state
    viewingEpoch = null;
    pendingSent = [];
    resetPagination();
    sig = "";
    lastRev = 0;
    state.sent = [];
    state.replies = [];
    atBottom = true;
    await load(true);
    const card = document.createElement("div");
    card.className = "divider";
    // 摘要真的进了新会话才说"已同步"；这一轮空手换的房间，就明说是空的。
    card.textContent = "已开启新对话" + (out.handoff ? " · 摘要已带入新对话" : " · 没有摘要（从空白开始）") +
      " · [回看历史对话 #" + out.archived + "]";
    stream.prepend(card);
    stream.scrollTop = stream.scrollHeight;
  } catch (e) {
    showToast("归档失败：" + e.message, 'err');
  } finally {
    btn.disabled = false;
  }
}
