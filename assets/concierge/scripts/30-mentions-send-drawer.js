// ── @ 提及成员 + @文件快速挂载 + @知识库按需引用 ──
let atList = [], atIdx = 0, atStart = -1, atFileSeq = 0, atFileTimer = null;
const atPool = () => ((ch()?.roleIds ?? []).map(roleOf).filter(Boolean));
function atClose() { atMenu.classList.remove('on'); atList = []; atIdx = 0; atStart = -1; clearTimeout(atFileTimer); }
function renderAtMenu(roles, files, kbItems = []) {
  const combined = [
    ...roles.map(r => ({ kind: 'role', id: r.id, name: r.name, color: r.color, prompt: r.prompt })),
    ...kbItems.map(k => ({ kind: 'kb', id: k.id, title: k.title, tags: k.tags || [], summary: k.summary || '', content: k.content || '' })),
    ...files.map(f => ({ kind: 'file', rel: f.rel, tokens: f.estimatedTokens, size: f.size })),
  ];
  if (!combined.length) return atClose();
  atList = combined;
  atIdx = Math.min(atIdx, combined.length - 1);
  if (atIdx < 0) atIdx = 0;
  atMenu.innerHTML = '<div class="at-head">@ 成员、知识库或文件 · ↑↓ 选择 · Enter 确认 · Esc 取消</div>' +
    combined.map((it, i) => it.kind === 'role'
      ? `<div class="at-item${i === atIdx ? ' cur' : ''}" data-i="${i}">
          <span class="av" style="--role:${esc(safeColor(it.color, colorOf(it.name)))}">${esc((it.name || '?')[0])}</span>
          <b>${esc(it.name)}</b>
          ${it.prompt ? `<span class="at-why">${esc(it.prompt.slice(0, 24))}…</span>` : ''}
          <small>成员</small></div>`
      : it.kind === 'kb'
        ? `<div class="at-item${i === atIdx ? ' cur' : ''}" data-i="${i}">
            <span class="av" style="--role:var(--brand)">📚</span>
            <b>${esc(it.title)}</b>
            ${it.tags.length ? `<span class="at-why">${it.tags.slice(0, 2).map(t => '#' + esc(t)).join(' ')}</span>` : ''}
            <small>知识库</small></div>`
        : `<div class="at-item${i === atIdx ? ' cur' : ''}" data-i="${i}">
            <span class="av" style="--role:var(--info)">📎</span>
            <b class="mono" style="font-size:12px">${esc(it.rel)}</b>
            <small>文件</small></div>`).join('');
  atMenu.classList.add('on');
}
function atUpdate() {
  const caret = input.selectionStart ?? input.value.length;
  const m = /@([^\s@]{0,40})$/.exec(input.value.slice(0, caret));
  if (!m) return atClose();
  const q = m[1];
  const isDm = ch()?.kind === 'dm';
  const roleHits = isDm ? [] : atPool().filter(r => !q || r.name.includes(q) || r.id.toLowerCase().includes(q.toLowerCase()));
  atStart = caret - q.length - 1;
  atIdx = 0;
  const ql = q.toLowerCase();
  const localFiles = ctxFilesCache.filter(f => !q || f.rel.toLowerCase().includes(ql)).slice(0, 5);
  const localKb = ctxKbCache.filter(k => k.allowReference !== false && (!q || `${k.title} ${(k.tags || []).join(' ')}`.toLowerCase().includes(ql))).slice(0, 4);
  if (roleHits.length || localFiles.length || localKb.length) renderAtMenu(roleHits, localFiles, localKb);
  else atMenu.classList.remove('on');
  // 同步查服务端文件与知识库索引，确保刚保存的笔记和深层文件都能搜到
  clearTimeout(atFileTimer);
  const seq = ++atFileSeq;
  atFileTimer = setTimeout(async () => {
    if (atStart < 0) return;
    try {
      const [fileRes, kbRes] = await Promise.all([
        fetch('/concierge/context/files?workspaceId=' + encodeURIComponent(wsId || '') + '&q=' + encodeURIComponent(q)).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('/concierge/kb?referenceable=1&limit=6&q=' + encodeURIComponent(q)).then(r => r.ok ? r.json() : null).catch(() => null),
      ]);
      if (seq !== atFileSeq || atStart < 0) return;
      const files = (fileRes?.files || []).slice(0, 6);
      if (!q && !ctxFilesCache.length && files.length) ctxFilesCache = fileRes.files || [];
      const kbs = (kbRes?.items || []).slice(0, 5);
      if (!q && !ctxKbCache.length && kbs.length) ctxKbCache = kbRes.items || [];
      renderAtMenu(roleHits, files, kbs);
    } catch {}
  }, q ? 120 : 20);
}
function atMove(delta) {
  if (!atList.length) return;
  atIdx = (atIdx + delta + atList.length) % atList.length;
  [...atMenu.querySelectorAll('.at-item')].forEach((el, i) => el.classList.toggle('cur', i === atIdx));
  atMenu.querySelector('.at-item.cur')?.scrollIntoView({ block: 'nearest' });
}
function atPick(index) {
  const item = atList[index ?? atIdx];
  if (!item || atStart < 0) return;
  const caret = input.selectionStart ?? input.value.length;
  const head = input.value.slice(0, atStart);
  const tail = input.value.slice(caret);
  if (item.kind === 'kb') {
    if (!attachedKbItems.some(x => x.id === item.id)) {
      if (attachedKbItems.length >= 5) showToast('单条消息最多引用 5 条知识库笔记', 'err');
      else {
        attachedKbItems.push({
          id: item.id, title: item.title, tags: item.tags || [],
          tokens: Math.max(80, Math.round(((item.content || item.summary || '').length) / 3)),
        });
        renderCtxAttachBar();
        showToast('已引用知识库：' + item.title, 'ok');
      }
    }
    input.value = head + tail;
    atClose(); input.focus(); input.setSelectionRange(head.length, head.length);
    input.dispatchEvent(new Event('input'));
    return;
  }
  if (item.kind === 'file') {
    if (!attachedContextFiles.includes(item.rel)) {
      if (attachedContextFiles.length >= 6) showToast('单条消息最多附带 6 个文件，更多文件请用「项目概览」', 'err');
      else { attachedContextFiles.push(item.rel); renderCtxAttachBar(); showToast('已附带文件 ' + item.rel, 'ok'); }
    }
    input.value = head + tail;
    atClose(); input.focus(); input.setSelectionRange(head.length, head.length);
    input.dispatchEvent(new Event('input'));
    return;
  }
  const ins = '@' + item.name + ' ';
  input.value = head + ins + tail;
  const pos = (head + ins).length;
  atClose(); input.focus(); input.setSelectionRange(pos, pos);
  input.dispatchEvent(new Event('input'));
}
/** 按角色名长度倒序匹配，避免 "@开发者" 同时误触发 "@开发"。 */
function mentionsOf(text) {
  const pool = [...atPool()].sort((a, b) => (b.name?.length || 0) - (a.name?.length || 0));
  let scan = String(text || '');
  const matched = [];
  for (const r of pool) {
    if (!r.name) continue;
    const token = '@' + r.name;
    if (scan.includes(token)) {
      matched.push(r.id);
      scan = scan.split(token).join(' ');
    }
  }
  return matched;
}
atMenu.addEventListener('click', e => {
  const item = e.target.closest('[data-i]');
  if (item) atPick(Number(item.dataset.i));
});
atMenu.addEventListener('mousemove', e => {
  const item = e.target.closest('[data-i]');
  if (!item) return;
  const i = Number(item.dataset.i);
  if (i === atIdx) return;
  atIdx = i;
  [...atMenu.querySelectorAll('.at-item')].forEach((el, k) => el.classList.toggle('cur', k === i));
});
document.addEventListener('mousedown', e => { if (!e.target.closest('#atMenu')) atClose(); });

// ── 发送 ──
async function send() {
  const rawInputText = input.value.trim();
  const c = ch();
  if ((!rawInputText && !pendingAttachments.length) || !c) return;
  const text = rawInputText || '请查看我附带的截图或文件';
  // 不在发消息中途静默弹出浏览器通知权限框（避免打断输入与自动化）；通知权限改为由「系统与设置 → 桌面通知」主动点击时申请。
  // 零跳转快捷指令：/remember <内容> 直接存入长期记忆库！
  const remMatch = /^\/(?:remember|mem|记住)\s+([\s\S]+)$/i.exec(text);
  if (remMatch) {
    const content = remMatch[1].trim();
    sendBtn.disabled = true;
    try {
      const out = await autoCall('/concierge/memory-kb', {
        action: 'add', workspaceId: wsId || '', channelId: c.id,
        category: 'preference', title: content.slice(0, 32), content, importance: 4,
      });
      if (out?.error) throw new Error(out.error);
      input.value = ''; input.style.height = ''; counter.textContent = '';
      memKbData = null;
      showToast('已存入长期记忆库（下次提问自动召回）', 'ok');
    } catch (e) { showToast('写入记忆失败：' + e.message, 'err'); }
    finally { sendBtn.disabled = input.value.trim().length === 0; }
    return;
  }
  // 首启未配 API Key 保护：绝不让用户白等 120 秒后甩锅！
  if (state.ready && state.ready.apiConfigured === false && !modelCatalog?.default) {
    showToast('请先配置模型 API Key 后再发送消息', 'err');
    void openOnboardingWizard();
    return;
  }
  sendBtn.disabled = true; errBox.innerHTML = '';
  const mentions = mentionsOf(text);
  const hasExplicitRouting = mentions.length > 0 || attachedContextFiles.length > 0 || Boolean(attachedRepoPack);
  // 只有画布显式开启联动且用户未 @成员/未挂代码文件时，才走画布直改接口，绝不静默劫持普通聊天！
  if (canvasOpen && canvasLinked && studioPath && !replyTarget && !hasExplicitRouting && viewingEpoch === null) {
    try {
      const out = await autoCall('/concierge/studio/ask', {
        workspaceId: wsId, channelId: c.id, path: studioPath, kind: studioKind, instruction: text,
      });
      if (out?.error) throw new Error(out.error);
      input.value = ''; input.style.height = ''; counter.textContent = '';
      quotes = []; renderQuotes();
      const pill = $('studioLivePill');
      if (pill) { pill.className = 'sys-pill warn'; pill.textContent = 'AI 改稿中…'; }
      clearTimeout(window.__studioPillTimer);
      window.__studioPillTimer = setTimeout(() => {
        const p = $('studioLivePill');
        if (p && p.textContent === 'AI 改稿中…') { p.className = 'sys-pill ok'; p.textContent = '实时监听'; }
      }, 90000);
      atBottom = true;
      await load(true);
      showToast('已派 AI 修改 ' + studioPath + '，保存后右侧画布自动刷新', 'ok');
    } catch (e) { errBox.innerHTML = '<div class="err">发送失败：' + esc(e.message) + '</div>'; }
    finally { sendBtn.disabled = input.value.trim().length === 0; }
    return;
  }

  // 乐观渲染：按回车立刻在消息流出现气泡，避免队列阻塞期间消息“凭空消失”
  const optimisticId = 'opt-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5);
  const optimisticDisplay = replyTarget ? `【追问】${text}` : text;
  const optimisticItem = {
    id: optimisticId, conversation: c.id, thread: '', display: optimisticDisplay, text: optimisticDisplay,
    at: new Date(typeof syncedNow === 'function' ? syncedNow() : Date.now()).toISOString(),
    sending: true, role: mentions[0] || (c.kind === 'dm' ? c.roleIds[0] : undefined),
  };
  if (typeof liveThinkCollapsed !== 'undefined') liveThinkCollapsed = false;
  pendingSent.push(optimisticItem);
  input.value = ''; input.style.height = ''; counter.textContent = '';
  atBottom = true;
  renderChat(true);
  if (typeof ensureLiveTicker === 'function') ensureLiveTicker();
  requestAnimationFrame(() => { stream.scrollTop = stream.scrollHeight; });

  try {
    const roleId = c.kind === 'dm' ? c.roleIds[0] : (mentions.length === 1 ? mentions[0] : undefined);
    const viewing = { epoch: viewingEpoch ?? currentEpoch() };
    const ctxExtra = {
      ...(attachedContextFiles.length ? { contextFiles: [...attachedContextFiles], contextFileMode: attachedFileMode } : {}),
      ...(attachedRepoPack ? { contextPack: { ...attachedRepoPack } } : {}),
      ...(attachedKbItems.length ? { kbItemIds: attachedKbItems.map(x => x.id) } : {}),
      ...(pendingAttachments.length ? { attachments: pendingAttachments.map(a => ({ id: a.id, kind: a.kind, name: a.name })) } : {}),
    };
    const body = replyTarget
      ? { text: `【追问任务 ${ticketOf(replyTarget)?.title ?? replyTarget}】\n${text}`, channelId: c.id, ...viewing, ...ctxExtra }
      : { text, channelId: c.id, ...viewing, ...roleId ? { roleId } : {}, ...mentions.length ? { mentions } : {},
          ...quotes.length ? { quotes: quotes.map(q => ({ text: q.text, anchor: q.anchor })) } : {}, ...ctxExtra };
    const r = await fetch('/concierge/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw new Error(data?.error || ('HTTP ' + r.status));
    }
    // 只有服务端确认接收成功后才清空附件与引用（失败时全部保留，绝不白选！）
    quotes = []; renderQuotes();
    attachedContextFiles = []; attachedRepoPack = null; attachedKbItems = []; renderCtxAttachBar();
    pendingAttachments = []; if (typeof renderAttachPreviewBar === 'function') renderAttachPreviewBar();
    setReply(null);
    // 用服务端返回的真实 id/thread/meta 升级乐观项；多 @mention / 圆桌 / 第二轮没有顶层 id/thread，需消费 sent[0] 或移除占位项以免卡死重复。
    if (data?.id || data?.thread) {
      optimisticItem.sending = false;
      optimisticItem.judging = true;
      if (data?.id) optimisticItem.id = data.id;
      if (data?.thread) optimisticItem.thread = data.thread;
      if (data?.meta) optimisticItem.meta = data.meta;
    } else if (Array.isArray(data?.sent) && data.sent.length > 0 && data.sent[0]?.id) {
      optimisticItem.sending = false;
      optimisticItem.judging = true;
      optimisticItem.id = data.sent[0].id;
      if (data.sent[0].thread) optimisticItem.thread = data.sent[0].thread;
      if (data?.meta) optimisticItem.meta = data.meta;
    } else {
      pendingSent = pendingSent.filter(p => p !== optimisticItem);
    }
    renderChat(true);
    await load(true);
  } catch (e) {
    // 失败时撤回乐观气泡并恢复草稿文本，保留全部已挂载文件和引用！
    pendingSent = pendingSent.filter(p => p !== optimisticItem);
    if (!input.value.trim()) input.value = text;
    renderChat(true);
    errBox.innerHTML = '<div class="err">发送失败：' + esc(e.message) + '</div>';
  }
  finally { sendBtn.disabled = input.value.trim().length === 0; }
}

function setReply(id) {
  replyTarget = id;
  if (id) {
    const t = ticketOf(id);
    replyTo.textContent = t ? t.title.slice(0, 26) : id.slice(0, 8);
    replybar.classList.add('on'); composerInner.classList.add('reply-mode');
    input.placeholder = '针对这个任务补充说明…'; input.focus();
  } else {
    replybar.classList.remove('on'); composerInner.classList.remove('reply-mode');
    input.placeholder = isSimpleUiMode() ? '直接说你想做什么…（支持 Ctrl+V 粘贴截图或拖拽文件）' : '在群里说一句话，或选一个成员单独聊';
  }
}

/** 回归结果：先一句结论，再逐项真实输出。不做"通过/失败"以外的美化。 */
function verifyHtml(v) {
  if (!v) return '<div class="dnote">还没跑。批准合并前会自动跑一次，也可以用下面的按钮手动跑。</div>';
  const kind = v.ok ? (v.weak ? 'weak' : 'ok') : 'bad';
  const label = v.ok ? (v.weak ? '仅语法检查' : '回归通过') : '回归失败';
  const steps = (v.steps ?? []).map(s => `
    <div class="vstep">
      <div class="vstep-h"><b>${esc(s.name)}</b>
        <span class="${s.ok ? 'c-ok' : 'c-bad'}">${s.ok ? '通过' : '失败'}（exit ${s.code}）</span>
        <span style="color:var(--text-3);margin-left:auto">${Math.round((s.ms ?? 0) / 1000)}s</span></div>
      ${s.output ? `<pre>${esc(s.output)}</pre>` : ''}
    </div>`).join('');
  return `<div class="vfy ${kind}" style="display:inline-block;margin-left:0">${label}</div>
    <div class="dnote" style="margin-top:5px">${esc(v.note)} · ${hhmm(v.at)}</div>
    ${steps ? `<div style="margin-top:7px">${steps}</div>` : ''}`;
}

/**
 * One place that opens and closes the drawer: on a wide screen the chat column gives it room (margin-right), so the
 * conversation is squeezed rather than covered.
 */
/**
 * 所有浮层的唯一开关。之前每个按钮自己 classList.add/remove，抽屉那次就是"关了但 body 状态没清"。
 * 顺序也定义在这里：Esc 只会关最上面那一层。
 */
/**
 * 全站唯一 Escape 顶层关闭栈（严格按视觉层级从最顶层逐个关闭，一次 Esc 绝不连环误关多层浮层）。
 */
const OVERLAY_ORDER = ['lightbox', 'modal', 'kbSave', 'guide', 'ob', 'fb', 'ctx', 'menu', 'search', 'epoch', 'at', 'wsMenu', 'schPop', 'canvas', 'drawer', 'reply'];
const overlayEl = {
  drawer: () => drawer, lightbox: () => $('lightboxMask'), modal: () => $('modalMask'), kbSave: () => $('kbSaveMask'), guide: () => $('guideMask'), ob: () => $('obMask'), ctx: () => $('ctxMask'), fb: () => $('fbMask'),
  menu: () => menuEl, wsMenu: () => $('wsMenu'), at: () => $('atMenu'), schPop: () => $('schPop'),
  search: () => $('searchPanel'), epoch: () => $('epochMenu'),
};
function overlayShown(name) {
  if (name === 'drawer') return drawer.classList.contains('on');
  if (name === 'canvas') return canvasOpen;
  if (name === 'reply') return Boolean(replyTarget);
  if (name === 'menu') return !!menuEl;
  if (name === 'wsMenu') return !!$('wsMenu') && $('wsMenu').classList.contains('ws-open');
  if (name === 'schPop' || name === 'search' || name === 'epoch') {
    const el = overlayEl[name](); return el ? !el.hidden : false;
  }
  const el = overlayEl[name] ? overlayEl[name]() : null;
  return !!el && el.classList.contains('on');
}
const POPUP_GROUP = ['menu', 'wsMenu', 'at', 'schPop', 'epoch'];
function setOverlay(name, on) {
  if (name === 'drawer') { setDrawerOpen(on); return; }
  if (name === 'canvas') { setCanvasOpen(on); return; }
  if (name === 'reply') { if (!on) setReply(null); return; }
  if (name === 'lightbox') { if (!on) closeImageLightbox(); return; }
  if (name === 'modal') { if (!on) closeModal(null); return; }
  if (name === 'kbSave') { if (!on) closeKbSaveModal(); return; }
  if (name === 'guide') { if (!on) closeBeginnerGuide(true); return; }
  if (name === 'ob') { if (!on) closeOnboardingWizard(); return; }
  if (name === 'ctx') { if (!on) closeContextWorkbench(); return; }
  if (name === 'fb') { if (!on) fbClose(); return; }
  if (on && POPUP_GROUP.includes(name)) {
    for (const other of POPUP_GROUP) { if (other !== name) setOverlay(other, false); }
  }
  if (name === 'menu') { if (!on) closeMenu(); return; }
  const el = overlayEl[name] ? overlayEl[name]() : null;
  if (!el) return;
  if (name === 'wsMenu') { el.classList.toggle('ws-open', on); return; }
  if (name === 'schPop' || name === 'search' || name === 'epoch') { el.hidden = !on; return; }
  el.classList.toggle('on', on);
}
function escapeOverlay() {
  for (const name of OVERLAY_ORDER) {
    if (!overlayShown(name)) continue;
    if (name === 'canvas' && canvasDrawer?.classList.contains('wide')) { setCanvasWide(false); return true; }
    if (name === 'drawer' && drawer.classList.contains('wide')) { setDrawerWide(false); return true; }
    setOverlay(name, false);
    return true;
  }
  return false;
}

function setDrawerOpen(on) {
  if (on && canvasOpen) setCanvasOpen(false);
  drawer.classList.toggle('on', on);
  document.body.classList.toggle('drawer-open', on);
  if (!on) drawerTicket = null;
}

async function openDrawer(id, opts = {}) {
  const t = ticketOf(id); if (!t) return;
  drawerTicket = id; drawerTitle.textContent = t.title;
  // 主轮询只带摘要：步骤与实时进度按需拉这一次，拉回来合并进本地票再渲染。
  if (!Array.isArray(t.steps) || (tone(t.stage) === 'active' && (t.liveCount ?? 0) > 0 && !Array.isArray(t.live))) {
    try {
      const r = await fetch('/concierge/ticket?id=' + encodeURIComponent(id), { headers: { accept: 'application/json' } });
      if (drawerTicket !== id) return;
      if (r.ok) {
        const full = await r.json();
        if (drawerTicket !== id) return;
        if (full?.ticket) Object.assign(t, full.ticket);
      }
    } catch (e) { /* 拉不到就按摘要渲染，抽屉里会显示"还没有步骤" */ }
  }
  if (drawerTicket !== id) return;
  const tn = tone(t.stage);
  // 只认结构化信号：步骤 kind 和票上的失败字段。**不扫散文**——
  // 报告里写一句"缺数据要标失败"就会被当成真失败，那这套高亮就废了。
  // 也不整票标红：一张失败票里"已接单/排队"是正常步骤，标红它们等于没标。
  const BAD_STAGES = ['person/failed', 'person/blocked', 'person/delivery'];
  const badKinds = s => ['failed', 'blocked', 'delivery'].includes(s.kind);
  let badIdx = new Set((t.steps ?? []).map((s, i) => badKinds(s) ? i : -1).filter(i => i >= 0));
  // 票是失败态但步骤里没写失败：只标最后一步，别把整条时间线染红
  if (!badIdx.size && BAD_STAGES.includes(t.stage) && (t.steps ?? []).length) badIdx = new Set([(t.steps ?? []).length - 1]);
  const isBad = s => badIdx.has((t.steps ?? []).indexOf(s));
  const steps = (t.steps ?? []).map(s => `
    <div class="tl k-${esc(s.kind)}${isBad(s) ? ' bad' : ''}">
      <div class="tl-h"><b>${esc(STEP[s.kind] ?? s.kind)}</b><span>${hhmm(s.at)}</span>${s.round ? `<span>第 ${s.round} 次</span>` : ''}</div>
      <div class="tl-b">${esc(s.kind === 'ready' || s.kind === 'progress' ? (summaryZh(s.text).head || s.text) : s.text)}</div>
    </div>`).join('');
  const badSteps = (t.steps ?? []).filter(isBad);
  // 折叠态：默认收起；有问题就默认展开（并高亮那几行）
  // 折叠态：过程默认收起（有问题才展开）；状态默认收起；改动与回归默认收起（回归红才展开）
  const foldOpen = foldState['steps:' + id] ?? badSteps.length > 0;
  const metaOpen = foldState['meta:' + id] ?? false;
  const verifyFailed = t.verify && (t.verify.ok === false || t.verify.weak === true && t.verify.ok !== true);
  const diffOpen = foldState['diff:' + id] ?? Boolean(t.verify && t.verify.ok === false);
  const sp = durSplit(t), spDur = durOf(t), spLive = tone(t.stage) === 'active', spQueued = t.stage === 'working/queued';
  // 结果先讲：有问题就是把问题讲清楚，没问题才是报告
  const problem = t.failure || t.deliveryError || (t.stage === 'person/blocked' ? t.endReason : '') || (badSteps.length ? badSteps.at(-1).text : '');
  const resultBlock = problem
    ? `<div class="dsec dsec-first"><div class="dsec-t" style="color:var(--err)">结果 · 出问题了</div>
        <div class="card-alert result-head">${esc(problem)}</div>
        ${t.summary ? `<div class="result-body md" style="margin-top:8px">它最后报的是：${mdLite(String(summaryZh(t.summary).head || t.summary).slice(0, 240))}</div>` : ''}</div>`
    : t.summary
      ? (() => {
          const s = summaryZh(t.summary)
          // 报告不一定有"标题行"：没有就拿第一句当标题，剩下才是正文，保证第一眼有个抓手
          let head = s.head || ''
          let body = s.body
          if (!head) {
            const cut = body.search(/[\n。]/)
            if (cut > 6) { head = body.slice(0, cut); body = body.slice(cut).replace(/^[。\n]+/, '') }
            else { head = body.slice(0, 60); body = body.slice(60) }
          }
          return `<div class="dsec dsec-first"><div class="dsec-t">结果</div>
          ${head ? `<div class="result-head">${esc(head)}</div>` : ''}
          <div class="result-body md">${mdLite(body)}</div></div>`; })()
      : `<div class="dsec dsec-first"><div class="dsec-t">结果</div><div class="dnote">还没有结果（${esc(STAGE[t.stage] ?? t.stage)}）</div></div>`;
  drawerBody.innerHTML = `
    <div class="drawer-meta">
      <span style="color:${TV[tn]};font-weight:500">${esc(STAGE[t.stage] ?? t.stage)}</span>
      <span>${spQueued ? '排队中' : `⏱ ${esc(spDur || '—')}`}${spLive ? ' · 还在跑' : ''}</span>
      ${t.stats ? `<span title="模型 ${t.stats.llmMs}ms · 工具 ${t.stats.toolMs}ms · 输出 ${t.stats.decodeTokens} tokens">${t.stats.turns}轮/${t.stats.steps}步</span>` : ''}
      ${t.verify ? `<span style="color:${t.verify.ok === false ? 'var(--err)' : 'var(--brand)'}">回归${t.verify.ok === false ? '没过' : '通过'}</span>` : ''}
      <a class="mini" style="margin-left:auto;text-decoration:none" href="/concierge/ticket/export?id=${encodeURIComponent(t.id)}&format=md" download>导出复盘</a>
      ${t.directory ? `<button class="mini" type="button" data-open-dir="${esc(t.id)}">打开目录</button>` : ''}
    </div>
    ${resultBlock}
    ${t.attention ? `<div class="dsec"><div class="dsec-t">等你回答</div><div class="card-warn">${esc(t.attention)}</div>
      ${(t.attentionOptions && t.attentionOptions.length) ? `<div class="card-opts" style="margin-top:6px">${t.attentionOptions.map(o => `
        <button class="card-opt${o.recommended ? ' rec' : ''}" data-answer="${esc(t.id)}"
          data-attention="${esc(t.attentionId ?? '')}" data-label="${esc(o.label)}">
          ${o.recommended ? '<span class="opt-tag">推荐</span>' : ''}<span>${esc(o.label)}</span>
          ${o.detail ? `<span class="opt-detail">${esc(o.detail)}</span>` : ''}
        </button>`).join('')}</div>` : ''}</div>` : ''}
    ${t.endReason && !problem ? `<div class="dsec"><div class="dsec-t">结束原因</div><div class="card-warn">${esc(t.endReason)}</div></div>` : ''}
    <div class="dsec"><div class="dsec-t">
        <button class="fold-h" data-fold="meta:${esc(t.id)}">${metaOpen ? '▾' : '▸'} 状态 · ${esc(STAGE[t.stage] ?? t.stage)}${spDur ? ` · ${esc(spDur)}` : ''}</button></div>
      <div class="fold-b" style="display:${metaOpen ? 'block' : 'none'}">
        <dl class="dkv"><dt>阶段</dt><dd><span style="color:${TV[tn]}">${esc(STAGE[t.stage] ?? t.stage)}</span>${spLive ? ' · 还在跑' : ''}</dd>
          ${roleOfTicket(t) ? `<dt>承接人</dt><dd><span style="color:${esc(safeColor(roleOfTicket(t).color))}">● ${esc(roleOfTicket(t).name)}</span></dd>` : ''}
          <dt>耗时</dt><dd>${spQueued ? `排队中${aheadOf(t) ? `（前面 ${aheadOf(t)} 个）` : ''}` : `⏱ ${spDur || '—'}${spLive ? '…' : ''}`}${sp.wait ? ` · 排队 ${esc(sp.wait)}` : ''}${sp.work ? ` · 执行 ${esc(sp.work)}` : ''}</dd>
          <dt>任务 ID</dt><dd class="mono">${esc(t.id)}</dd>
          ${t.name ? `<dt>短名</dt><dd class="mono">${esc(t.name)}</dd>` : ''}
          ${t.directory ? `<dt>工作目录</dt><dd class="mono">${esc(t.directory)}</dd>` : ''}
          ${t.rounds ? `<dt>轮次</dt><dd>${t.rounds}</dd>` : ''}
          <dt>创建</dt><dd>${hhmm(t.createdAt)}</dd><dt>更新</dt><dd>${hhmm(t.updatedAt)}</dd></dl></div></div>
    <div class="dsec"><div class="dsec-t">
        <button class="fold-h" data-fold="steps:${esc(t.id)}">${foldOpen ? '▾' : '▸'} 过程 · ${(t.steps ?? []).length} 步${badSteps.length ? `（${badSteps.length} 处有问题）` : ''}</button></div>
      <div class="fold-b" style="display:${foldOpen ? 'block' : 'none'}">
        <div class="timeline">${steps || '<div class="dnote">还没有步骤</div>'}</div></div></div>
    ${(t.live && t.live.length) ? `<div class="dsec"><div class="dsec-t">正在做</div>
      <div class="live">${t.live.map(s => `<div class="live-row"><span class="live-t">${hhmm(s.at)}</span>
        <span class="live-tool">${esc(s.tool)}</span><span class="live-d">${esc(s.detail)}</span></div>`).join('')}</div></div>` : ''}
    <div class="dsec"><div class="dsec-t">
        <button class="fold-h" data-fold="diff:${esc(t.id)}">${diffOpen ? '▾' : '▸'} 改动与回归${t.verify ? (t.verify.ok === false ? ' · 回归没通过' : ' · 回归通过') : ''}</button></div>
      <div class="fold-b" style="display:${diffOpen ? 'block' : 'none'}">
        <div id="diffBody" class="dnote">读取中…</div>
        <div style="margin-top:10px">
          <div id="verifyBody">${verifyHtml(t.verify)}</div>
          <button class="mini" data-verify="${esc(t.id)}" style="margin-top:6px">重跑回归</button>
        </div>
      </div></div>
    <div class="dsec"><div class="dsec-t">验收与留存</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        <button class="mini" data-kb-ticket="${esc(t.id)}" title="打标签留存本次任务成果到个人知识库">🏷 留存到知识库</button>
        <button class="mini brand" data-integrate="pr" data-ticket-id="${esc(t.id)}">推送并提 PR</button>
        <button class="mini" data-integrate="merge-push" data-ticket-id="${esc(t.id)}">应用并推送</button>
        <button class="mini" data-integrate="merge" data-ticket-id="${esc(t.id)}">应用改动到项目</button>
        <button class="mini" data-integrate="discard" data-ticket-id="${esc(t.id)}">撤销本次改动</button>
        <button class="mini" data-integrate="clean" data-ticket-id="${esc(t.id)}">清理临时副本</button>
      </div>
      <div class="dnote" id="integrateNote" style="margin-top:4px">助手在独立副本中完成修改，不影响原文件：点「应用改动到项目」即可生效，不满意可随时「撤销本次改动」。</div>
    </div>`;
  setDrawerOpen(true);
  void loadDiff(id).then(() => {
    if (opts?.focusDiff) {
      document.getElementById('diffBody')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });
}

let diffSeq = 0;
/** 拉这张票的真实改动，把 diff / 提交 / 文件列出来。 */
async function loadDiff(id) {
  const seq = ++diffSeq;
  const box = document.getElementById('diffBody');
  if (!box) return;
  box.textContent = '读取中…';
  try {
    const r = await fetch('/concierge/diff?ticket=' + encodeURIComponent(id));
    const d = await r.json();
    if (seq !== diffSeq || drawerTicket !== id) return;
    const liveBox = document.getElementById('diffBody');
    if (!liveBox) return;
    if (d.error && !d.git) { liveBox.innerHTML = `<span style="color:var(--err)">${esc(d.error)}</span>`; return; }
    const tCur = ticketOf(id);
    const isRunning = tCur && tone(tCur.stage) === 'active';
    const nothing = !d.git || (!(d.commits ?? []).length && !(d.changes ?? []).length);
    for (const btn of document.querySelectorAll('[data-integrate]')) {
      if (!d.git) {
        btn.style.display = 'none';
        btn.disabled = true;
        continue;
      }
      btn.style.display = '';
      const clean = btn.dataset.integrate === 'clean';
      if (isRunning) {
        btn.disabled = true;
        btn.title = '任务正在执行中，请先等待结束或停止后再验收或清理临时副本';
      } else {
        btn.disabled = nothing && !clean;
        if (nothing && !clean) btn.title = '这次任务没有文件改动，没有可合并或丢弃的内容';
        else btn.removeAttribute('title');
      }
    }
    const integrateNote = $('integrateNote');
    if (integrateNote && !d.git) {
      integrateNote.textContent = d.rolledBack
        ? '非 Git 目录：本次任务的文件改动已安全撤回并恢复原状。'
        : d.canRollback
          ? '非 Git 目录：可直接预览本次文件改动对比，若不满意可点击上方「↩ 一键撤回改动」安全恢复原状。'
          : '非 Git 工作目录：可直接点击顶部「打开目录」查看产物，或「留存到知识库」归档本次结果。';
    }
    if (!d.git) {
      const wcDiff = (d.diff ?? '').trim();
      const wcStat = (d.stat ?? '').trim();
      const rbBar = d.rolledBack
        ? `<div class="dnote" style="color:var(--ok);margin:4px 0 8px">✓ 本次文件改动已撤回（${hhmm(d.rollbackInfo?.at)}）</div>`
        : d.canRollback && !isRunning
          ? `<div style="display:flex;align-items:center;gap:8px;margin:4px 0 8px;flex-wrap:wrap">
              <button type="button" class="mini danger" data-rollback-ticket="${esc(id)}">↩ 一键撤回本次文件改动</button>
              <span class="dnote" style="margin:0">自动还原修改前内容并清理新建文件（若你已手动二次编辑则安全跳过）</span>
            </div>`
          : '';
      const fileHtml = d.files?.length
        ? d.files.map(f => {
          const prevBtn = typeof isPreviewableDocPath === 'function' && isPreviewableDocPath(f.path)
            ? `<button type="button" class="mini brand" data-doc-preview="${esc(f.path)}" data-doc-ticket="${esc(id)}">预览</button>`
            : '';
          return `<div class="diff-file-row"><span class="mono diff-file-path" title="${esc(f.path)}">${esc(f.path)} <span style="color:var(--text-3)">${f.size}B</span></span><span class="diff-file-acts">${prevBtn}<button type="button" class="mini" data-doc-open="${esc(f.path)}" data-doc-ticket="${esc(id)}">打开</button><button type="button" class="mini" data-doc-reveal="${esc(f.path)}" data-doc-ticket="${esc(id)}">定位</button></span></div>`;
        }).join('')
        : '<span style="color:var(--text-3)">目录里没有文件</span>';
      liveBox.innerHTML = `
        <div style="margin-bottom:6px;color:var(--text-3)">非 Git 目录：<span class="mono">${esc(d.directory)}</span>${d.source === 'workspace-changes' ? ' · 已捕获文件改动' : ''}</div>
        ${rbBar}
        ${wcDiff ? `<details open style="margin:2px 0 8px">
          <summary style="cursor:pointer;font-size:11px;color:var(--brand)">这次任务改了什么（+${d.added ?? 0} / -${d.deleted ?? 0}）</summary>
          ${wcStat ? `<pre class="diff stat">${esc(wcStat)}</pre>` : ''}
          <pre class="diff">${esc(wcDiff)}</pre>
        </details>` : ''}
        ${fileHtml}`;
      return;
    }
    const commits = (d.commits ?? []).map(c => `<div class="mono" style="font-size:11px;color:var(--text-2)">${esc(c)}</div>`).join('');
    const changes = (d.changes ?? []).length
      ? (d.changes ?? []).map(c => {
        const isDel = String(c.code || '').includes('D');
        const prevBtn = !isDel && typeof isPreviewableDocPath === 'function' && isPreviewableDocPath(c.path)
          ? `<button type="button" class="mini brand" data-doc-preview="${esc(c.path)}" data-doc-ticket="${esc(id)}">预览</button>`
          : '';
        const openActs = isDel ? '' : `<span class="diff-file-acts">${prevBtn}<button type="button" class="mini" data-doc-open="${esc(c.path)}" data-doc-ticket="${esc(id)}">打开</button><button type="button" class="mini" data-doc-reveal="${esc(c.path)}" data-doc-ticket="${esc(id)}">定位</button></span>`;
        return `<div class="diff-file-row"><span class="mono diff-file-path" title="${esc(c.path)}"><span style="color:${c.code.includes('M') ? 'var(--warn)' : 'var(--brand)'}">${esc(c.code)}</span> ${esc(c.path)}</span>${openActs}</div>`;
      }).join('')
      : '<span style="color:var(--text-3)">工作区干净（改动已提交）</span>';
    const diffText = (d.diff ?? '').trim();
    const statText = (d.stat ?? '').trim();
    liveBox.innerHTML = `
      <div style="display:flex;gap:10px;font-size:11px;color:var(--text-3);margin-bottom:6px;flex-wrap:wrap">
        <span class="mono">${esc(d.directory)}</span>
        ${d.branch ? `<span>分支 ${esc(d.branch)}</span>` : ''}
        ${d.range && d.base ? `<span>相对 ${esc(d.base)}</span>` : ''}
      </div>
      ${diffText
        ? `<details open style="margin:2px 0 8px">
             <summary style="cursor:pointer;font-size:11px;color:var(--brand)">这次任务改了什么${d.base ? `（相对 ${esc(d.base)}）` : ''}</summary>
             ${statText ? `<pre class="diff stat">${esc(statText)}</pre>` : ''}
             <pre class="diff">${esc(diffText)}</pre>
           </details>`
        : d.merged
          ? `<div class="dnote" style="color:var(--brand)">✓ 改动已经合并进 ${esc(d.base || '基线')}，没有待验收的内容</div>`
          : `<div class="dnote">这个分支相对基线还没有已提交的改动</div>`}
      ${commits ? `<div class="dsec-t" style="margin:6px 0 3px">提交</div>${commits}` : ''}
      <div class="dsec-t" style="margin:8px 0 3px">尚未提交的改动</div>${changes}`;
  } catch (e) {
    if (seq !== diffSeq || drawerTicket !== id) return;
    const liveBox = document.getElementById('diffBody');
    if (liveBox) liveBox.innerHTML = `<span style="color:var(--err)">读取失败：${esc(e.message)}</span>`;
  }
}
