// ── 左栏 ──
function renderNav() {
  const w = ws();
  const ready = state.ready || {};
  const attnCount = (state.tickets ?? []).filter(t => tone(t.stage) === 'attention').length;
  const lb = $('railLanesBadge');
  if (lb) { lb.textContent = attnCount > 99 ? '99+' : String(attnCount); lb.classList.toggle('on', attnCount > 0); }
  const ab = $('railAutoBadge');
  if (ab) { const n = Number(ready.autoFailedCount || 0); ab.textContent = n > 99 ? '99+' : String(n); ab.classList.toggle('on', n > 0); }
  const sb = $('railSysBadge');
  if (sb && !lastSysData) {
    const errN = Number(ready.healthErrCount || 0) + (ready.apiConfigured === false && !modelCatalog?.default ? 1 : 0);
    sb.textContent = String(errN); sb.classList.toggle('on', errN > 0); sb.classList.toggle('err', errN > 0);
  }
  if (!w) {
    $('wsName').textContent = '未选工作区';
    $('wsDir').textContent = '点击右侧 + 选择项目目录';
    nav.innerHTML = '<div style="padding:14px 10px;text-align:center"><p class="fb-empty" style="padding:8px 0">还没有工作区</p><button class="mini brand" id="emptyPickWsBtn">+ 选择本地文件夹开始</button></div>';
    return;
  }
  $('wsName').textContent = w.name;
  $('wsDir').textContent = (w.dir || '未绑定目录') + (ready.hasGit === false ? ' · 未检测到 Git' : '');
  $('wsIco').textContent = (w.name[0] ?? 'W').toUpperCase();
  $('wsIco').style.setProperty('--role', colorOf(w.name));

  const chans = chansOf(w.id);
  const groups = chans.filter(c => c.kind === 'group');
  const dms = chans.filter(c => c.kind === 'dm');

  const unread = c => {
    const ids = ticketIdsOf(c);
    return state.tickets.filter(t => ids.has(t.id) && tone(t.stage) === 'attention').length;
  };
  const runningN = c => {
    const ids = ticketIdsOf(c);
    return state.tickets.filter(t => ids.has(t.id) && tone(t.stage) === 'active').length;
  };
  const item = (c, isDm) => {
    const n = unread(c), r = runningN(c);
    const role = isDm ? roleOf(c.roleIds[0]) : null;
    const simple = isSimpleUiMode();
    return `<div class="nav-item${c.id === chId ? ' on' : ''}" data-ch="${esc(c.id)}">
      ${isDm && role
        ? `<span class="nav-av" style="--role:${esc(safeColor(role.color))}">${esc(role.name[0])}</span>`
        : `<span class="nav-hash">${simple && c.kind === 'group' ? '✦' : '#'}</span>`}
      <span class="nav-name">${esc(displayChanName(c))}</span>
      <span class="nav-meta">
        ${n ? `<span class="badge">${n}</span>` : r ? `<span class="dot-r" style="background:var(--info)"></span>` : ''}
      </span>
    </div>`;
  };

  if (isSimpleUiMode()) {
    // 简洁模式：弱化多角色研发群聊心智，只保留对话入口，研发成员收在专业工作台。
    nav.innerHTML = `
      <div class="nav-sec" data-sec="group"><span>我的对话</span></div>
      ${groups.map(c => item(c, false)).join('') || '<div class="fb-empty" style="padding:10px">还没有对话</div>'}
      <div class="nav-simple-tip">直接说你想做什么，助手会帮你完成。<br>研发团队与成员可在左下角切到「专业版」。</div>
    `;
    return;
  }

  nav.innerHTML = `
    <div class="nav-sec" data-sec="group"><span>工作组</span><button data-add="group" title="新建工作组">+</button></div>
    ${groups.map(c => item(c, false)).join('') || '<div class="fb-empty" style="padding:10px">还没有工作组</div>'}
    <div class="nav-sec" data-sec="role"><span>成员（点选单聊）</span><button data-add="role" title="新增成员">+</button></div>
    ${state.roles.map(role => {
      const c = dms.find(x => x.roleIds[0] === role.id)
      if (c) return item(c, true)
      return `<div class="nav-item" data-dm="${esc(role.id)}">
        <span class="nav-av" style="--role:${esc(safeColor(role.color))}">${esc(role.name[0])}</span>
        <span class="nav-name">${esc(role.name)}</span>
        <span class="nav-meta"></span>
      </div>`
    }).join('')}
  `;
}

const PALETTE = ['#4e8cf5','#f5734e','#8b5cf6','#0fb8a3','#e8648a','#f0a020','#3ea86b','#6b7cc9'];
function safeColor(c, fallback = '#4e8cf5') { return typeof c === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c.trim()) ? c.trim() : fallback; }
function colorOf(n) { let h=0; for(let i=0;i<n.length;i++) h=(h*31+n.charCodeAt(i))|0; return PALETTE[Math.abs(h)%PALETTE.length]; }

// ── 消息流 ──
function renderChat(forceRedraw = false) {
  // 保护用户正在拖选复制或划词引用的选区，避免后台轮询把选区冲掉
  if (!forceRedraw && hasStreamSelection()) return;
  const c = ch();
  const earlier = (state.hasMore && (state.hasMore.replies || state.hasMore.sent))
    ? '<div class="load-earlier" id="loadEarlier">载入更早的消息</div>'
    : '';
  if (!c) {
    stream.innerHTML = '<div class="hero"><h1>先选择一个工作区文件夹</h1><p>绑定你的代码仓库或文档目录后即可开始与智能体协作。</p><button class="mini brand" style="margin-top:10px" id="heroPickWsBtn">+ 选择本地文件夹</button></div>';
    return;
  }
  const { sent, replies } = msgs();
  // 合并尚未落盘的乐观发送气泡（服务端已返回同 id 或 thread 时自动去重）
  const serverIds = new Set(sent.map(s => s.id).filter(Boolean));
  const serverThreads = new Set(sent.map(s => s.thread).filter(Boolean));
  pendingSent = pendingSent.filter(p => !serverIds.has(p.id) && !(p.thread && serverThreads.has(p.thread)));
  const localPending = pendingSent.filter(p => p.conversation === c.id);
  const mergedSent = [...sent, ...localPending];

  if (!mergedSent.length && !replies.length) {
    const wsName = ws()?.name || '当前文件夹';
    const starters = [
      { ic: '📂', title: '读懂这个文件夹', desc: '梳理目录结构与核心文件内容，快速上手', prompt: '请先浏览当前工作目录的结构，用通俗清晰的语言帮我总结里面有哪些主要文件和核心内容。' },
      { ic: '📝', title: '帮我写一份方案文档', desc: '生成结构化 Markdown 文档，并在右侧直接预览', prompt: '请帮我在当前目录起草一份清晰的项目方案文档（保存为 Markdown 文件），完成后给出核心要点。' },
      { ic: '📊', title: '制作一份汇报 PPT', desc: '生成分页演示稿大纲，支持在线放映与导出', prompt: '请帮我制作一份结构清晰的主题汇报演示稿（保存为 .deck.md 幻灯片文件），包含封面、核心观点和行动计划。' },
      { ic: '🔍', title: '排查问题 / 整理资料', desc: '检查当前目录中的待办、报错或待整理事项', prompt: '请帮我检查当前目录中是否存在明显的问题、遗漏或待整理事项，并按优先级列出建议清单。' },
    ];
    stream.innerHTML = earlier + `<div class="hero">
      <div class="hero-mark"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5h16a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H9l-4 4v-4H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z"/><path d="M8 10h8M8 13h5"/></svg></div>
      <h1>你好，今天想一起完成什么？</h1>
      <p>${c.kind === 'group'
        ? `当前工作目录：<b>${esc(wsName)}</b>。直接用自然语言说出目标，或点击下方任一示例快速体验。`
        : `正在与「${esc(c.name)}」单独对话，消息会直接交由它处理。`}</p>
      <div class="starter-grid">${starters.map(s => `<button type="button" class="starter-card" data-starter-prompt="${esc(s.prompt)}">
        <span class="starter-title"><span>${s.ic}</span><span>${esc(s.title)}</span></span>
        <span class="starter-desc">${esc(s.desc)}</span>
      </button>`).join('')}</div>
    </div>`;
    return;
  }

  rawMsgText.clear();
  sentMetaById.clear();
  const items = [];
  for (const s of collapseSent(mergedSent)) items.push({ at: s.at, kind: 'me', o: s.o, roles: s.roles });
  for (const r of replies) items.push({ at: r.at, kind: 'bot', o: r });
  items.sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')));

  const parts = [];
  let lastDay = '', prev = '';
  const shownCard = new Set(), endedShown = new Set();

  for (const it of items) {
    const d = dayKey(it.at);
    if (d && d !== lastDay) { parts.push(`<div class="dayline"><span>${dayLabel(it.at)}</span></div>`); lastDay = d; prev = ''; }

    if (it.kind === 'me') {
      const names = (it.roles ?? []).filter(Boolean);
      const who = it.o.scheduled ? `⏱ 定时任务 · ${it.o.scheduled}` : (names.length ? `我 → ${names.join('、')}` : '我');
      parts.push(row('me', it.o.display ?? stripHeader(it.o.text), it.at, null, prev, who, it.o.scheduled ? 'sched' : '', it.o.id, it.o.meta));
      if (it.o.sending) parts.push(`<div class="orphan-wrap"><div class="judging" data-since="${esc(it.at)}"><div class="live-head"><span class="pulse-s"></span><span class="live-phase">发送中</span><span class="live-action">正在送达助手…</span><span class="live-elapsed">已用 0 秒</span></div></div></div>`);
      else if (it.o.judging) {
        const wsSec = waitSec(it.at);
        parts.push(`<div class="orphan-wrap"><div class="judging" data-since="${esc(it.at)}"><div class="live-head"><span class="pulse-s"></span><span class="live-phase">处理中</span><span class="live-action">正在理解你的需求…</span><span class="live-elapsed">已用 ${esc(durText(wsSec * 1000))}</span></div></div></div>`);
      }
      if (it.o.orphan) {
        const noApi = state.ready && state.ready.apiConfigured === false && !modelCatalog?.default;
        parts.push(`<div class="orphan-wrap"><div class="orphan">
          <span>${noApi ? '还没有接入 AI 模型，所以这条消息暂时无法处理。配置一次 API Key 就能开始对话。' : '等了 2 分钟还没有开始处理：可能是网络慢、模型超时，或需求还可以再具体一点。'}</span>
          ${noApi ? '<button class="mini brand" data-open-onboarding="1">去配置模型</button>' : '<button class="mini brand" data-open-onboarding="1">去检查模型配置</button>'}
          <button class="mini" data-retry="${esc(it.o.display ?? '')}">重新编辑</button></div></div>`);
      }
      prev = 'me'; continue;
    }

    const t = it.o.ticket ? ticketOf(it.o.ticket) : null;
    const quote = t && shownCard.has(t.id)
      ? `<span class="quote" data-goto="${esc(t.id)}">↳ <b>${esc(t.title)}</b> · ${esc(t.id.slice(0,6))}</span>` : '';

    if (t && !shownCard.has(t.id)) {
      shownCard.add(t.id);
      const isSimple = document.documentElement.getAttribute('data-ui-mode') !== 'pro';
      // 简洁模式下已完成的单任务收敛为紧凑 1 行任务摘要条，避免在回复流里再插一张大卡片造成割裂；进行中/待确认/异常及专业模式下保持完整任务卡（并与回复共用同一头像堆叠）。
      const inlineTaskHtml = (isSimple && t.stage === 'ended')
        ? `<div class="inline-task-done" data-detail="${esc(t.id)}"><span class="itd-dot"></span><b>${esc(t.title)}</b><span class="itd-meta">已完成${durOf(t) ? ' · ' + esc(durOf(t)) : ''}</span><span class="itd-acts"><button type="button" class="mini" data-view-diff="${esc(t.id)}">查看改动</button><button type="button" class="mini" data-rollback-ticket="${esc(t.id)}">一键撤回</button><span class="itd-act">详情 ▸</span></span></div>`
        : card(t);
      parts.push(row('bot', it.o.text, it.at, quote, prev, senderOf(t), '', it.o.id, null, t.id, inlineTaskHtml));
      prev = 'card';
      if (t.stage === 'ended' && !endedShown.has(t.id)) {
        endedShown.add(t.id);
        if (!isSimple) parts.push(doneBar(t, false));
        prev = '';
      }
      continue;
    }
    const bad = t && ['person/blocked','person/failed','person/delivery'].includes(t.stage);
    parts.push(row('bot', it.o.text, it.at, quote, prev, t ? senderOf(t) : '助手', it.o.ignored ? 'ignored' : '', it.o.id, null, t ? t.id : ''));
    prev = 'bot';
    if (t && t.stage === 'ended' && !endedShown.has(t.id)) {
      endedShown.add(t.id);
      parts.push(doneBar(t, false)); prev = '';
    }
    if (bad && !endedShown.has(t.id)) {
      endedShown.add(t.id);
      parts.push(doneBar(t, true)); prev = '';
    }
  }
  stream.innerHTML = earlier + parts.join('');
  if (typeof paintLiveFeedback === 'function') paintLiveFeedback();
}

/** 消息头是我们自己加的元信息，气泡里不显示。 */
function stripHeader(text) {
  let t = String(text ?? '');
  // 头部连续多个 [工作区 …][角色 …][群 …]，以及紧随其后的角色规矩行，都不该显示给人看。
  t = t.replace(/^(?:\s*\[(?:工作区|角色|群)\s[^\]]*\])+\s*\n?/, '');
  t = t.replace(/^\s*\[这个角色的规矩\][^\n]*\n?/, '');
  t = t.replace(/\n?\[(?:工作区|角色|群)[^\]]*\]\s*$/, '');
  return t.trim();
}
/** 一条消息 @ 了几个人就写成几行请求；显示时合并回一条，并标出派给了谁。 */
function collapseSent(sent) {
  const seen = new Map(), out = [];
  for (const s of sent) {
    const body = s.display ?? stripHeader(s.text);
    const k = String(s.at ?? '') + '\u0000' + body;
    const hit = seen.get(k);
    if (hit) { const n = roleOf(s.role)?.name; if (n && !hit.roles.includes(n)) hit.roles.push(n); continue }
    const entry = { at: s.at, kind: 'me', o: { ...s, display: body }, roles: [] };
    const n = roleOf(s.role)?.name;
    if (n) entry.roles.push(n);
    seen.set(k, entry); out.push(entry);
  }
  return out;
}
/** 票由哪个成员承接：先看它来自哪条 @了谁的消息，再看短名里的角色前缀，最后才当协调者。 */
function roleOfTicket(ticket) {
  if (ticket.thread) {
    const hit = (state.sent ?? []).find(s => s.thread === ticket.thread && s.role);
    const role = hit ? roleOf(hit.role) : null;
    if (role) return role;
  }
  const c = ch();
  if (c && c.kind === 'dm') return roleOf(c.roleIds[0]) ?? null;
  return state.roles.find(r => ticket.title.includes(r.name) || (ticket.name ?? '').includes(r.id)) ?? null;
}
function senderOf(ticket) {
  return roleOfTicket(ticket)?.name ?? '助手';
}
function senderColor(ticket) {
  return safeColor(roleOfTicket(ticket)?.color, 'var(--brand)');
}

function row(side, text, at, quote, prev, who, cls, msgId, meta, ticketId, extraHtml) {
  const dq = quote ? `<div style="display:flex;justify-content:${side === 'me' ? 'flex-end' : 'flex-start'}">${quote}</div>` : '';
  const nm = who && (side === 'bot' || who !== '我') ? `<span class="sender">${esc(who)}</span>` : '';
  const anchorId = msgId ? String(msgId) : String(at ?? '') + '|' + side;
  rawMsgText.set(anchorId, String(text ?? ''));
  if (meta) sentMetaById.set(anchorId, meta);
  const badge = /\bignored\b/.test(cls || '') ? `<span class="nodispatch" title="未处理 · 理由就是它上面那句">!</span>` : '';
  const bodyHtml = side === 'bot' ? renderChatMd(text) : atChips(esc(text));
  const metaHtml = side === 'me' && meta ? renderMetaBar(meta, anchorId) : '';
  const docsHtml = side === 'bot' && typeof renderDocArtifactsBar === 'function' ? renderDocArtifactsBar(text, ticketId || '') : '';
  const traceHtml = side === 'bot' && typeof renderCompletedTraceHtml === 'function' ? renderCompletedTraceHtml(anchorId) : '';
  const modelErr = side === 'bot' && /\b(?:401|402|403|429)\b|API Key (?:无效|已过期|未填写|未配置)|余额不足|请求过于频繁|触发限流|连接模型服务商失败|网络超时|模型接口超时/i.test(String(text ?? ''));
  const cfgBtn = modelErr ? '<div class="msg-action-row"><button type="button" class="mini brand" data-open-onboarding="1">去检查模型配置</button></div>' : '';
  return `<div class="row ${side}${cls ? ' ' + cls : ''}" data-id="${esc(anchorId)}">
    <div class="av ${side}" style="${side === 'me' ? '' : '--role:' + colorOf(who ?? 'bot')}">${side === 'me' ? '我' : esc((who ?? 'B')[0])}</div>
    <div class="stack">${nm}${dq}${traceHtml}<div class="bubble${side === 'bot' ? ' md' : ''}">${badge}${bodyHtml}</div>${cfgBtn}${docsHtml}${extraHtml || ''}${metaHtml}<div class="msg-foot"><span class="stamp">${hhmm(at)}</span><span class="msg-acts"><button class="msg-act" data-copy-msg="${esc(anchorId)}">复制</button><button class="msg-act" data-quote-msg="${esc(anchorId)}">引用</button><button class="msg-act" data-kb-msg="${esc(anchorId)}">🏷 留存</button><button class="msg-act" data-mem-msg="${esc(anchorId)}">📌 存为记忆</button></span></div></div>
  </div>`;
}

function card(t) {
  const tn = tone(t.stage);
  const isBad = ['person/blocked','person/failed','person/delivery'].includes(t.stage);
  const isAttn = t.stage === 'person/answer';
  const alert = t.deliveryError ? `投递失败：${t.deliveryError}`
    : t.failure ? `问题：${t.failure}` : t.endReason ? `原因：${t.endReason}` : '';
  // 主卡只说三行：谁在做、在做什么、现在要我干什么。ID、轮数、排队耗时这些"查证时才用"的信息
  // 全部收进抽屉——卡片是扫读用的，不是审计用的（依据见 docs：一张卡上挤 11 项，标题就先看不见了）。
  const role = roleOfTicket(t);
  const wait = waitLabel(t);
  const dur = !wait && durOf(t) ? durOf(t) : '';
  return `<div class="card${isAttn ? ' attn' : ''}${isBad ? ' bad' : ''}" data-ticket="${esc(t.id)}">
    <div class="card-head"><span class="dot" style="background:${TV[tn]}"></span>${role ? esc(role.name) : '任务'}
      <span class="pill" style="background:${tn === 'attention' ? 'var(--warn-bg)' : tn === 'active' ? 'var(--info-bg)' : 'var(--ok-bg)'};color:${TV[tn]}">${esc(STAGE[t.stage] ?? t.stage)}</span>
      ${t.verify ? `<span class="vfy ${t.verify.ok ? (t.verify.weak ? 'weak' : 'ok') : 'bad'}" title="${esc(t.verify.note)}">${t.verify.ok ? (t.verify.weak ? '仅语法检查' : '回归通过') : '回归失败'}</span>` : ''}
    </div>
    <div class="card-body">
      <div class="card-title">${esc(t.title)}</div>
      ${(t.live && t.live.length) ? `<div class="live">${t.live.slice(-3).map(s =>
        `<div class="live-row"><span class="live-t">${hhmm(s.at)}</span><span class="live-tool">${esc(s.tool)}</span><span class="live-d">${esc(s.detail)}</span></div>`).join('')}</div>`
        : t.summary ? `<div class="card-sum">${esc(typeof t.summary === 'object' ? (t.summary.head || t.summary.body) : summaryZh(t.summary).head || summaryZh(t.summary).body)}</div>` : ''}
      ${alert ? `<div class="${t.deliveryError || t.failure ? 'card-alert' : 'card-warn'}">${esc(alert)}</div>` : ''}
      ${(isAttn && t.attention) ? `<div class="card-ask">${esc(t.attention)}</div>` : ''}
      ${(isAttn && t.attentionOptions && t.attentionOptions.length) ? `<div class="card-opts">${t.attentionOptions.map(o => `
        <button class="card-opt${o.recommended ? ' rec' : ''}" data-answer="${esc(t.id)}"
          data-attention="${esc(t.attentionId ?? '')}" data-label="${esc(o.label)}">
          ${o.recommended ? '<span class="opt-tag">推荐</span>' : ''}
          <span>${esc(o.label)}</span>
          ${o.detail ? `<span class="opt-detail">${esc(o.detail)}</span>` : ''}
        </button>`).join('')}</div>` : ''}
      <div class="card-line">
        ${wait ? `<span class="waiting">${esc(wait)}</span>`
          : t.stage === 'working/queued' ? `<span class="dur q">排队中${aheadOf(t) ? `（前面 ${aheadOf(t)} 个）` : ''}</span>`
          : dur ? `<span class="dur ${tn === 'active' ? 'on' : 'done'}"${tn === 'active' ? ` data-since="${esc(t.createdAt)}"` : ''}>⏱ ${esc(dur)}${tn === 'active' ? '…' : ''}</span>` : ''}
        ${t.name ? `<span>${esc(t.name)}</span>` : ''}
        <span>${hhmm(t.updatedAt ?? t.createdAt)}</span>
      </div>
    </div>
    <div class="card-foot"><button class="mini" data-detail="${esc(t.id)}">详情</button>
      <button class="mini brand" data-reply="${esc(t.id)}">追问</button>
      ${tn !== 'active' ? `<button class="mini" data-view-diff="${esc(t.id)}">查看改动</button><button class="mini" data-rollback-ticket="${esc(t.id)}">撤回</button>` : ''}
      ${tn === 'active' ? `<button class="mini danger" data-stop="${esc(t.id)}">停止</button>` : ''}</div>
  </div>`;
}

/** 一条泳道：一张票的步骤节点。 */
function laneRow(t) {
  const tn = tone(t.stage);
  const bad = ['person/blocked','person/failed','person/delivery'].includes(t.stage);
  const nodes = (t.steps ?? []).map((s, i) => `
    <div class="node k-${esc(s.kind)}" title="${esc(s.text)}">
      <span class="node-k"><span class="node-i">${i+1}</span>${hhmm(s.at)} · ${esc(STEP[s.kind] ?? s.kind)}${s.round ? ` · 第${s.round}轮` : ''}</span>
      <span class="node-t">${esc(brief(s.kind, s.text))}</span>
    </div>`).join('');
  return `<div class="lane${bad ? ' bad' : ''}${t.stage === 'person/answer' ? ' attn' : ''}">
    <div class="lane-label" data-detail="${esc(t.id)}">
      <span class="lane-name">${esc(t.title)}</span>
      <span class="lane-sub"><span style="width:6px;height:6px;border-radius:50%;background:${TV[tn]};display:inline-block;flex:none"></span>
        <span class="lane-state">${esc(STAGE[t.stage] ?? t.stage)}</span>
        <span class="mono lane-id">${esc(t.id.slice(0,6))}</span>${(() => {
          // 等人时停表并只说"等了多久"：这里已经有阶段名了，不必再说一遍"在等你回答"，否则一行放不下。
          if (waitLabel(t)) {
            const sec = waitSec(t.updatedAt ?? t.createdAt);
            return sec >= 60 ? ` · 已等 ${esc(coarse(sec * 1000))}` : '';
          }
          return durOf(t) ? ` · ⏱ ${esc(durOf(t))}` : '';
        })()}</span>
    </div>
    <div class="lane-track">${nodes || '<span class="lane-sub">无步骤</span>'}</div>
  </div>`;
}

function renderLanes() {
  const c = ch();
  const title = $('lanesTitle');
  if (title) title.textContent = c ? `工作记录 · ${c.kind === 'group' ? '#' : '●'}${c.name}` : '工作记录';
  // 只看当前会话的票：全局 40 张横道的墙，没人能用它做决定。
  const ids = c ? ticketIdsOf(c) : null;
  const scoped = (ids ? state.tickets.filter(t => ids.has(t.id)) : state.tickets)
    .filter(t => withinWindow(t, lanesWindow));
  if (!scoped.length) {
    lanes.innerHTML = `<p class="lanes-empty">${lanesWindow === 'all' ? (c ? '这个会话还没有任务。' : '还没有任务。') : '这个时间范围内没有任务。'}派一个，这里就会出现它的记录。</p>`;
    return;
  }
  // 待人这一组按"等的时间"倒序：最久没人回的先顶上来，既防饥饿（最早的问题沉底烂掉），
  // 也自然形成消费队列——答完第 1 条，后面的自动往前挪。
  const olderFirst = (a, b) => String(a.updatedAt ?? a.createdAt ?? '').localeCompare(String(b.updatedAt ?? b.createdAt ?? ''));
  const human = scoped.filter(t => t.stage.startsWith('person')).sort(olderFirst);
  const live = scoped.filter(t => t.stage.startsWith('working') || t.stage === 'idle');
  const done = scoped.filter(t => t.stage === 'ended');
  // 「需你介入」是唯一要人做决定的地方，所以它有上限：三十行等权重的橙条，等于没有这一组。
  // person/answer 只负责排最前，不抬高窗口——照抄"approval 撑开窗口"会在最该拦截的时刻让上限失效。
  // 只藏一条不值得加按钮，藏两条以上才给脚注。
  const fold = needsFold(human.map(t => ({ key: t.id, approval: t.stage === 'person/answer' })), { expanded: lanesHumanOpen });
  const shown = new Set(fold.visible);
  const humanList = fold.ordered.map(id => ticketOf(id)).filter(t => t && shown.has(t.id));
  const more = fold.hidden > 0
    ? `<button class="lg-more" data-more="human">还有 ${fold.hidden} 条 · 全部展开</button>`
    : '';
  const group = (name, label, list, open, dot, total) => list.length ? `<details class="lg" data-g="${name}"${open ? ' open' : ''}>
      <summary><span class="lg-dot" style="background:${dot}"></span>${label}<span class="lg-n">${total ?? list.length}</span></summary>
      <div class="lg-body">${list.map(laneRow).join('')}${name === 'human' ? more : ''}</div>
    </details>` : '';
  // 需你介入的永远摊开在最上面——那是唯一需要人做决定的；已结束默认折起来，但记住你手动展开过。
  // 标题上的数字是这一组的全部，不是留在屏幕上的几条：折叠只决定看得见多少，不改变等着的有多少。
  lanes.innerHTML = group('human', '需你介入', humanList, true, 'var(--warn)', human.length)
    + group('live', '进行中', live, true, 'var(--info)')
    + group('done', '已结束', done, lanesDoneOpen, 'var(--text-3)');
}
/** 「需你介入」是否被整个展开过（折叠之后点过「还有 N 条」）。 */
let lanesHumanOpen = false;
/** 已结束那一组是否被手动展开过（秒级重绘时不该把它收回去）。 */
let lanesDoneOpen = false;
/** 工作记录的时间范围：一段工作里最常看的是今天，翻旧账时才切到更长的窗口。 */
let lanesWindow = 'all';
const WINDOW_MS = { today: 24 * 3600_000, '3d': 3 * 24 * 3600_000 };
function withinWindow(t, window) {
  const span = WINDOW_MS[window];
  if (!span) return true;
  const raw = t.updatedAt ?? t.createdAt;
  const at = typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''));
  if (!Number.isFinite(at)) return false;
  return Date.now() - at <= span;
}

function facts(text) {
  const t = String(text ?? '');
  const path = (t.match(/\/(?:[\w.-]+\/)*[\w.-]+/g) || []).at(-1) || '';
  const files = [...new Set((t.match(/\/(?:[\w.-]+\/)*[\w.-]+\.(?:txt|conf|json|md|ts|js|py|yaml|yml|toml|sh|env)/g) || []))].slice(0, 3);
  return { path, files,
    commit: (t.match(/commit\s+([0-9a-f]{7,40})/i) || [])[1] || '',
    noRemote: /no remote|no PR|没有配置远端/i.test(t),
    created: /\bcreated\b|\bcreated the\b/i.test(t),
    updated: /\bupdated\b|\bmodified\b|\bedited\b/i.test(t),
    verified: /\bverified\b|verification|\bcat\b/i.test(t),
    unchanged: /unchanged|未受影响|untouched/i.test(t) };
}
function brief(kind, text) {
  const t = String(text ?? ''); const f = facts(t);
  if (kind === 'created') return '任务已创建';
  if (kind === 'queued') return '排队等执行槽位';
  if (kind === 'started') return '执行器开始工作';
  if (kind === 'ended') {
    if (/completed/i.test(t)) return '已完成';
    if (/merged/i.test(t)) return '已合并';
    if (/stopped/i.test(t)) return '已停止';
    if (/dropped/i.test(t)) return '无需处理';
    return '已结束';
  }
  if (kind === 'question' || kind === 'blocked' || kind === 'failed' || kind === 'delivery')
    return t.length > 44 ? t.slice(0, 44) + '…' : t;
  const bits = [];
  if (f.created) bits.push('已创建'); else if (f.updated) bits.push('已修改');
  if (f.files.length) bits.push(f.files.map(x => x.split('/').pop()).join('、'));
  else if (f.path) bits.push(f.path.split('/').pop());
  if (f.verified) bits.push('已校验内容');
  if (f.unchanged) bits.push('其余未动');
  if (f.noRemote) bits.push('无远端');
  return bits.length ? bits.join(' · ') : (t.length > 44 ? t.slice(0,44)+'…' : t);
}
function summaryZh(text) {
  const t = String(text ?? '').trim();
  if (!t) return { head: '', body: '' };
  if (!/[a-zA-Z]{5,}/.test(t)) return { head: '', body: t };
  const f = facts(t); const bits = [];
  if (f.created) bits.push('创建了文件'); else if (f.updated) bits.push('修改了文件');
  if (f.files.length) bits.push(f.files.map(x => x.split('/').pop()).join('、'));
  if (f.commit) bits.push('提交 ' + f.commit.slice(0,7));
  if (f.verified) bits.push('已校验');
  if (f.noRemote) bits.push('仓库无远端未开 PR');
  return { head: bits.length ? bits.join('，') + '。' : '', body: t };
}

/** 极简 Markdown：逐行判定，混合内容也不塌成一坨。
 *  先 esc 再做标记，顺序不能反——反了就是 XSS。 */
function mdLite(raw) {
  const safe = esc(String(raw ?? ''));
  if (!safe.trim()) return '';
  const inline = s => s
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/(https?:\/\/[^\s<）)】，。]+)/g, '<a href="$1" target="_blank" rel="noreferrer">$1</a>');
  const out = [];
  let para = [];
  let list = null;
  const flushPara = () => { if (para.length) { out.push('<p>' + para.map(inline).join('<br>') + '</p>'); para = []; } };
  const flushList = () => {
    if (list && list.items.length) {
      out.push('<' + list.type + '>' + list.items.map(i => '<li>' + inline(i) + '</li>').join('') + '</' + list.type + '>');
    }
    list = null;
  };
  for (const rawLine of safe.split('\n')) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line.trim()) { flushPara(); flushList(); continue; }
    const h = /^\s*#{2,4}\s+(.*)$/.exec(line);
    if (h) { flushPara(); flushList(); out.push('<h3>' + inline(h[1]) + '</h3>'); continue; }
    const q = /^\s*>\s?(.*)$/.exec(line);
    if (q) { flushPara(); flushList(); out.push('<blockquote>' + inline(q[1]) + '</blockquote>'); continue; }
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (ul) { flushPara(); if (!list || list.type !== 'ul') { flushList(); list = { type: 'ul', items: [] }; } list.items.push(ul[1]); continue; }
    const ol = /^\s*\d+[.)、]\s*(.*)$/.exec(line);
    if (ol) { flushPara(); if (!list || list.type !== 'ol') { flushList(); list = { type: 'ol', items: [] }; } list.items.push(ol[1]); continue; }
    flushList();
    para.push(line);
  }
  flushPara(); flushList();
  return out.join('');
}
function renderAll() {
  renderNav();
  paintEpoch();
  paintContext();
  if (!modelCatalog) void loadModels(); else paintModels();
  const c = ch();
  const simple = isSimpleUiMode();
  topHash.textContent = c ? (c.kind === 'group' ? (simple ? '✦' : '#') : '●') : '✦';
  topName.textContent = c ? displayChanName(c) : '通用助手';
  const w = ws();
  topSub.textContent = c && w ? (c.kind === 'group'
    ? (simple ? '直接说你想做什么，我来帮你完成' : (c.roleIds.map(id => roleOf(id)?.name).filter(Boolean).join('、') || '还没加成员'))
    : w.dir) : '';
  const workingCount = state.tickets.filter(t => t.stage === 'working').length;
  const queuedCount = state.tickets.filter(t => t.stage === 'working/queued').length;
  if (workingCount || queuedCount) {
    running.classList.remove('hidden');
    $('runningText').textContent = workingCount && queuedCount
      ? `${workingCount} 执行中 · ${queuedCount} 排队中`
      : workingCount ? `${workingCount} 个执行中` : `${queuedCount} 个排队中`;
  } else running.classList.add('hidden');
  // 定时任务 + 订阅源的心跳灯：它们没事不说话，这盏灯负责证明它们还在
  const sch = state.schedules ?? [], fds = state.feeds ?? [], schEl = $('sch');
  if (sch.length || fds.length) {
    const fired = [...sch.map(x => x.lastAt), ...fds.map(x => x.lastAt)].filter(Boolean).sort().at(-1);
    // 假绿：启用中但数据过期/从没跑过，也要亮——只是用琥珀，不用红（还没到故障）
    const stale = fds.some(f => f.enabled && f.freshness && f.freshness.stale && f.freshness.state !== 'failed');
    const bad = sch.some(s => s.enabled && (s.status === 'failed' || (s.due && (s.overdueMs ?? 0) > 120000)))
      || fds.some(f => f.enabled && (f.status === 'failed' || (f.overdueMs ?? 0) > 600000))
      || fds.some(f => f.enabled && f.freshness && f.freshness.state === 'failed');
    schEl.classList.remove('hidden');
    schEl.classList.toggle('bad', bad);
    schEl.classList.toggle('stale', !bad && stale);
    schEl.classList.toggle('live', !bad && !stale);
    const parts = [];
    if (sch.length) parts.push(`${sch.filter(s => s.enabled).length}/${sch.length} 定时`);
    if (fds.length) parts.push(`${fds.filter(f => f.enabled).length}/${fds.length} 订阅`);
    $('schText').textContent = parts.join(' · ');
    schEl.title = [
      fired ? '上次 ' + hhmm(fired) : '还没跑过',
      ...sch.map(s => `${s.name} · ${s.enabled ? (s.dailyAt ? '每天 ' + s.dailyAt : '每 ' + s.everySeconds + ' 秒') : '已暂停'} · 下次 ${hhmm(s.nextAt)}${s.status === 'failed' ? ' · 失败：' + (s.note || '') : ''}`),
      ...fds.map(f => {
        const fresh = f.freshness || {};
        const tag = fresh.state === 'fresh' ? '数据新鲜'
          : fresh.state === 'disabled' ? '已暂停，数据不算数'
            : fresh.state === 'never' ? '还没跑过'
              : fresh.state === 'stale' ? `数据过期 ${Math.round((fresh.ageMs ?? 0) / 60000)} 分钟`
                : '上次失败';
        return `${f.name} · ${f.enabled ? '每 ' + Math.round((f.everySeconds ?? 1800) / 60) + ' 分钟' : '已暂停'} · ${tag} · 下次 ${hhmm(f.nextAt)}${f.note ? ' · ' + f.note : ''}`;
      }),
    ].join('\n');
  } else schEl.classList.add('hidden');
  const hb = $('historyBanner');
  const hist = state.pendingHistory ?? [];
  if (hb) {
    if (hist.length && view !== 'system') {
      hb.hidden = false;
      hb.innerHTML = `<span>⏳ 发现 <b>${hist.length}</b> 条离线期间的历史任务未自动执行（不占用当前队列）</span>` +
        `<button class="mini brand" id="histOpenBtn">查看并决定</button>` +
        `<button class="mini" id="histDismissAllBtn">全部忽略</button>`;
    } else {
      hb.hidden = true;
      hb.innerHTML = '';
    }
  }
  const obBanner = $('onboardingBanner');
  if (obBanner) {
    const ready = state.ready || {};
    const needsApi = ready.apiConfigured === false && !modelCatalog?.default;
    if (needsApi && !onboardingDismissed) {
      obBanner.hidden = false;
      obBanner.innerHTML = `<span>👋 <b>还没有接入 AI 模型</b>：配置一次 API Key 就能开始对话（推荐 DeepSeek，2 分钟搞定；密钥只保存在本机）。</span>
        <span class="ob-acts"><button class="mini brand" id="obBannerOpenBtn">⚡ 立即配置 AI</button><button class="mini" id="obBannerGuideBtn">看新手引导</button><button class="mini" id="obBannerHideBtn">稍后再说</button></span>`;
    } else {
      obBanner.hidden = true;
      obBanner.innerHTML = '';
    }
  }
  // 渐进披露：首轮且无归档、上下文未超过 40% 时让「第 1 轮」保持低调，避免新用户困惑
  const epBtn = $('epochBtn');
  if (epBtn) {
    const hasPast = (ws()?.epochs ?? []).length > 0;
    const ratio = state.context?.ratio ?? 0;
    epBtn.style.opacity = (!hasPast && ratio < 0.4 && viewingEpoch === null) ? '.68' : '1';
  }
  const dshBtn = $('openDshConsole');
  if (dshBtn) dshBtn.style.display = state.ready?.desktopMode ? 'none' : '';
  if (state.prefs) syncPrefsFromServer(state.prefs);
  if (typeof paintNarrowBanner === 'function') paintNarrowBanner();
  if (typeof maybeOpenBeginnerGuide === 'function') maybeOpenBeginnerGuide();
  if (view === 'chat') { renderChat(); if (atBottom) requestAnimationFrame(() => { stream.scrollTop = stream.scrollHeight; }); }
  else if (view === 'lanes') renderLanes();
  else if (view === 'automation') { /* keep automation view stable during background chat polls */ }
  else if (view === 'system') { /* refreshed on demand or when entering system view */ }
}

let lastRev = 0;
let loading = null;
let loadSeq = 0;
let olderReplies = [];
let olderSent = [];
let pagedHasMore = null;
function itemKey(it) {
  return it && it.id ? String(it.id) : `${it?.at ?? ''}|${it?.conversation ?? ''}|${it?.text ?? ''}`;
}
function mergeById(older, newer) {
  if (!older || !older.length) return newer ?? [];
  const seen = new Set((newer ?? []).map(itemKey));
  const prefix = older.filter(it => !seen.has(itemKey(it)));
  return [...prefix, ...(newer ?? [])];
}
function resetPagination() {
  olderReplies = [];
  olderSent = [];
  pagedHasMore = null;
}
async function load(force) {
  // 同一时刻只跑一个请求：SSE 和兜底轮询撞在一起时不再发两份
  if (loading && !force) return loading;
  const seq = ++loadSeq;
  const reqEpoch = viewingEpoch;
  const run = (async () => {
  try {
    const qs = reqEpoch !== null
      ? '?epoch=' + reqEpoch
      : (!force && lastRev ? '?rev=' + lastRev : '');
    const r = await fetch('/concierge/state' + qs, { headers: { accept: 'application/json' } });
    if (seq !== loadSeq) return;
    // 204 = 服务端说"和上次一样"。什么都不做，界面就不会闪。
    if (r.status === 204) { dot.classList.remove('off'); $('dockDot')?.classList.remove('off'); $('railDot')?.classList.remove('off'); conn.textContent = '已连接'; return; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const next = await r.json();
    if (seq !== loadSeq) return;
    if (reqEpoch === null && typeof next.rev === 'number') lastRev = next.rev;
    if (olderReplies.length || olderSent.length) {
      next.replies = mergeById(olderReplies, next.replies);
      next.sent = mergeById(olderSent, next.sent);
      if (pagedHasMore) next.hasMore = { ...(next.hasMore ?? {}), ...pagedHasMore };
    }
    const s = JSON.stringify([next.sent.length, next.replies.length,
      next.tickets.map(t => t.id + t.stage + (t.stepCount ?? t.steps?.length ?? 0) + ':' + (t.liveCount ?? t.live?.length ?? 0) + ':' + (t.attentionId ?? '') + ':' + (t.verify?.ok ?? '')).join(','),
      next.workspaces.length, next.channels.length, wsId, chId, view, reqEpoch,
      (next.schedules ?? []).map(x => x.id + x.status + (x.lastAt ?? '')).join(',')]);
    dot.classList.remove('off'); $('dockDot')?.classList.remove('off'); $('railDot')?.classList.remove('off'); conn.textContent = '已连接';
    if (next.serverNow && typeof syncServerClock === 'function') syncServerClock(next.serverNow);
    state = next;
    if (!wsId) wsId = state.workspaces[0]?.id ?? null;
    if (!chId || !state.channels.some(c => c.id === chId && c.workspaceId === wsId)) {
      const first = state.channels.find(c => c.workspaceId === wsId);
      chId = first?.id ?? null;
    }
    if (typeof trackTicketNotifications === 'function') trackTicketNotifications(state.tickets);
    if (state.liveActivity && typeof applyLiveActivity === 'function') applyLiveActivity(state.liveActivity);
    if (typeof captureCompletedTrace === 'function') captureCompletedTrace(state.replies);
    if (!force && s === sig) {
      if (view === 'chat') refreshCards();
      else if (view === 'lanes') renderLanes();
      return;
    }
    sig = s;
    renderAll();
    if (typeof paintLiveFeedback === 'function') paintLiveFeedback();
  } catch (e) { if (seq === loadSeq) { dot.classList.add('off'); $('dockDot')?.classList.add('off'); $('railDot')?.classList.add('off'); conn.textContent = '未连接'; } }
  })();
  loading = run;
  try { return await run } finally { if (loading === run) loading = null }
}

/** The line that closes a task in the stream: what it was, one line of what came back, and a click into the drawer. */
function doneBar(t, bad) {
  let line = ''
  try {
    const raw = t.summary
    const s = raw && typeof raw === 'object' ? { head: String(raw.head ?? ''), body: String(raw.body ?? '') } : summaryZh(raw)
    line = String(s.head || s.body || '').replace(/\s+/g, ' ').trim().slice(0, 90)
  } catch (e) { line = '' }
  return `<div class="divider ${bad ? 'bad' : 'done'}" data-detail="${esc(t.id)}"><span class="done-pill">
    <b>${bad ? '⚠' : '✓'} ${esc(t.title.slice(0, 20))} ${bad ? esc(STAGE[t.stage]) : '已完成'}</b>
    ${line ? `<em>${esc(line)}</em>` : ''}</span></div>`
}

function refreshCards() {
  for (const el of stream.querySelectorAll('.card[data-ticket]')) {
    const t = ticketOf(el.dataset.ticket); if (!t) continue;
    const tmp = document.createElement('div'); tmp.innerHTML = card(t);
    el.replaceWith(tmp.firstElementChild);
  }
  // 评估中的秒数与实时进度要在原地走，整条消息流不重新渲染（否则滚动位置会跳）。
  if (typeof paintLiveFeedback === 'function') paintLiveFeedback();
  else {
    for (const el of stream.querySelectorAll('.judging[data-since]')) {
      el.innerHTML = `<span class="pulse-s"></span>助手正在理解你的需求 · 已等 ${waitSec(el.dataset.since)} 秒`;
    }
  }
}
