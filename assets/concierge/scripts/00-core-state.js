const $ = id => document.getElementById(id);
const stream = $('stream'), nav = $('nav'), lanes = $('lanes'), input = $('input'),
      sendBtn = $('send'), errBox = $('errBox'), counter = $('counter'), dot = $('dot'), conn = $('conn'),
      composer = $('composer'), lanesWrap = $('lanesWrap'), kbWrap = $('kbWrap'), canvasDrawer = $('canvasDrawer'), memWrap = $('memWrap'), autoWrap = $('autoWrap'), sysWrap = $('sysWrap'),
      topName = $('topName'), topSub = $('topSub'), topHash = $('topHash'), drawer = $('drawer'),
      drawerTitle = $('drawerTitle'), drawerBody = $('drawerBody'), composerInner = $('composerInner'),
      replybar = $('replybar'), replyTo = $('replyTo'), running = $('running'), atMenu = $('atMenu');

function showToast(msg, kind = '') {
  const host = $('toastHost');
  if (!host) return;
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' ' + kind : '');
  el.textContent = String(msg || '');
  host.appendChild(el);
  setTimeout(() => { el.remove(); }, 3000);
}

const STAGE = {
  'person/review': '待查看', 'person/answer': '等你回答', 'person/blocked': '受阻',
  'person/failed': '失败', 'person/delivery': '投递失败',
  'working': '执行中', 'working/queued': '排队', 'idle': '空闲', 'ended': '已完成',
};
const STEP = { created: '接单', queued: '排队', started: '启动', progress: '进展', waiting: '等待', ready: '就绪',
  blocked: '受阻', failed: '失败', dropped: '无需处理', question: '提问', delivery: '投递失败', ended: '结束' };
const tone = s => s.startsWith('person') ? 'attention' : s.startsWith('working') ? 'active' : 'settled';
// 橙色只留给「等回答 / 需介入」；已结束是安全的，用克制的绿，扫一眼就能分开
const TV = { attention: 'var(--warn)', active: 'var(--info)', settled: '#22c55e' };
const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c]));
const cssEsc = s => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
  ? CSS.escape(String(s))
  : String(s).replace(/["\\]/g, '\\$&');

/** 人写的清单页：待办组只显示前 NEEDS_CAP 条，多的折进脚注。 */
// __FOLD_START__
const NEEDS_CAP = 5
function needsFold(rows, options = {}) {
  const approvals = rows.filter(row => row.approval === true)
  const ordered = [...approvals, ...rows.filter(row => row.approval !== true)]
  const folds = !options.expanded && ordered.length - NEEDS_CAP >= 2
  const visible = ordered
    .filter((row, index) => !folds || index < NEEDS_CAP || row.key === options.focusedKey)
    .map(row => row.key)
  return { ordered: ordered.map(row => row.key), visible, hidden: ordered.length - visible.length }
}
// __FOLD_END__

/** 把已转义文本里的 @成员 高亮出来。名字按长度倒序，避免"开发"抢先匹配"开发者"。 */
function atChips(escaped) {
  const names = state.roles.map(r => r.name).filter(Boolean)
    .map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .sort((a, b) => b.length - a.length);
  if (!names.length) return escaped;
  try {
    return escaped.replace(new RegExp('@(' + names.join('|') + ')', 'g'), '<span class="at-chip">@$1</span>');
  } catch { return escaped; }
}
const hhmm = iso => { const d = new Date(iso); return isNaN(d) ? '' : String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0'); };
/** 毫秒 → 人话：45 秒 / 3 分 05 秒 / 1 小时 12 分。 */
function durText(ms) {
  if (!(ms >= 0)) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return s + ' 秒';
  const m = Math.floor(s / 60), r = s % 60;
  if (m < 60) return r ? `${m} 分 ${String(r).padStart(2,'0')} 秒` : `${m} 分`;
  const h = Math.floor(m / 60), mm = m % 60;
  return mm ? `${h} 小时 ${mm} 分` : `${h} 小时`;
}
/** 与服务端的时钟偏移（ms），避免本地与服务端时间略差导致计时跳变或为负。 */
let serverClockOffsetMs = 0;
function syncServerClock(serverNow) {
  const n = Number(serverNow);
  if (!Number.isFinite(n) || n <= 0) return;
  const diff = n - Date.now();
  // 只在合理范围内平滑同步（避免异常时间把客户端时间拉偏）
  if (Math.abs(diff) < 3_600_000) serverClockOffsetMs = diff;
}
function syncedNow() { return Date.now() + serverClockOffsetMs; }
/** 思考强度枚举的中文标签与下拉选项。 */
const EFFORT_LABELS = {
  '': '默认（跟随模型）',
  off: '关闭（最快响应）',
  minimal: '极简（minimal）',
  low: '轻量（low）',
  medium: '适中（medium）',
  high: '深度（high）',
  xhigh: '超深（xhigh）',
  max: '极致（max）',
};
const EFFORT_SHORT = {
  off: '关闭思考',
  minimal: '极简思考',
  low: '轻量思考',
  medium: '适中思考',
  high: '深度思考',
  xhigh: '超深思考',
  max: '极致思考',
};
function effortLabel(effort) {
  const k = String(effort || '').trim().toLowerCase();
  return EFFORT_SHORT[k] || k || '';
}
function effortSelectOptions(defaultText) {
  return [
    { value: '', label: defaultText || EFFORT_LABELS[''] },
    { value: 'off', label: EFFORT_LABELS.off },
    { value: 'minimal', label: EFFORT_LABELS.minimal },
    { value: 'low', label: EFFORT_LABELS.low },
    { value: 'medium', label: EFFORT_LABELS.medium },
    { value: 'high', label: EFFORT_LABELS.high },
    { value: 'xhigh', label: EFFORT_LABELS.xhigh },
  ];
}
/** 一张票从接单到现在（或结束）花了多久；执行中的票每次轮询与秒级计时器都会重算，所以它是活的。 */
function durOf(t) {
  const from = Date.parse(t.createdAt);
  if (isNaN(from)) return '';
  const live = tone(t.stage) === 'active';
  const to = live ? syncedNow() : Date.parse(t.updatedAt ?? t.createdAt);
  if (isNaN(to) || to < from) return '';
  return durText(to - from);
}
/** 它现在是在干活，还是在等人。等人不是"还在跑"：计时器继续跳会把最需要介入的状态画成最不需要的。
 *  等多久按粗档说（刚刚 / 12 分 / 3 小时 / 3 天）：秒级跳动会重新引入"它还在忙"的错觉，也白耗重绘。
 *  返回空串表示按 durOf 的规则显示时长。 */
function waitLabel(t) {
  if (t.stage === 'person/answer') {
    const sec = waitSec(t.updatedAt ?? t.createdAt);
    if (!sec || sec < 60) return '在等你回答';
    return `在等你回答 · ${coarse(sec * 1000)}`;
  }
  if (t.stage === 'person/review') return '等你查看';
  return '';
}
/** 等待时长的粗档：只回答"卡了多久"，不需要精确到秒。 */
function coarse(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m} 分`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} 小时 ${m % 60} 分` : `${h} 小时`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} 天 ${h % 24} 小时` : `${d} 天`;
}
/** 这张票前面还有几个在跑/在排的（同一条流里它抢不到槽位）。 */
function aheadOf(t) {
  return state.tickets.filter(o => o.id !== t.id && tone(o.stage) === 'active'
    && String(o.createdAt) < String(t.createdAt)).length;
}
/** 排队多久（接单 → 第一次启动）与真正干活多久（最后一次启动 → 结束）；重试过的票中间那段不重复算。 */
function durSplit(t) {
  const created = Date.parse(t.createdAt);
  const starts = (t.steps ?? []).filter(s => s.kind === 'started').map(s => Date.parse(s.at)).filter(n => !isNaN(n));
  if (isNaN(created) || !starts.length) return {};
  const live = tone(t.stage) === 'active';
  const end = live ? syncedNow() : Date.parse(t.updatedAt ?? t.createdAt);
  return { wait: durText(starts[0] - created), work: isNaN(end) ? '' : durText(end - starts[starts.length - 1]) };
}
const dayKey = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.getFullYear()+'-'+(d.getMonth()+1)+'-'+d.getDate(); };
/** 从某个时间点到现在等了多少秒（评估中的消息用，按服务端时钟校准）。 */
const waitSec = iso => { const t = Date.parse(iso); return isNaN(t) ? 0 : Math.max(0, Math.floor((syncedNow() - t) / 1000)); };
function dayLabel(iso) {
  const d = new Date(iso); if (isNaN(d.getTime())) return '';
  const now = new Date();
  if (dayKey(iso) === dayKey(now.toISOString())) return '今天';
  const y = new Date(now.getTime() - 86400000);
  if (dayKey(iso) === dayKey(y.toISOString())) return '昨天';
  return (d.getMonth()+1) + '月' + d.getDate() + '日';
}

let state = { workspaces: [], channels: [], roles: [], tickets: [], replies: [], sent: [] };
let wsId = null, chId = null, view = 'chat', atBottom = true, sig = '';
let pendingSent = [];
const rawMsgText = new Map();
const sentMetaById = new Map();
let prefsSynced = false;
let onboardingPrompted = false;
let onboardingDismissed = false;
let onboardingDonePref = false;
let narrowWarnDismissed = false;
let closeActionPref = 'auto';
try {
  onboardingDonePref = localStorage.getItem('concierge-onboarding-done') === '1';
  narrowWarnDismissed = localStorage.getItem('concierge-narrow-dismissed') === '1';
} catch (e) {}

function isSimpleUiMode() {
  return document.documentElement.getAttribute('data-ui-mode') !== 'pro';
}
/** 简洁模式下弱化「研发群聊」心智：默认主频道统一显示为「通用助手」。 */
function displayChanName(c) {
  if (!c) return '';
  if (isSimpleUiMode() && c.kind === 'group' && (c.id === 'ch-main' || c.name === '全员群' || c.name === '通用助手')) return '通用助手';
  return c.name;
}
/** 正在回看的代数；null 表示就在当前代。只读回看时它是个正整数。 */
let viewingEpoch = null;
let replyTarget = null, drawerTicket = null;
/** 详情里"过程"那一段的折叠状态：每张票单独记，默认由"有没有问题"决定。 */
const foldState = {};

function hasStreamSelection() {
  try {
    const sel = window.getSelection();
    if (!sel || !sel.toString().trim()) return false;
    const node = sel.anchorNode;
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    return Boolean(el && el.closest && el.closest('#stream'));
  } catch { return false; }
}

function renderChatMd(text) {
  let html = renderRichMd(text);
  // Protect <pre>...</pre>, <code>...</code>, <a>...</a>, and <button>...</button> subtrees from @mention chips and bare-URL auto-linking.
  const kept = [];
  html = html.replace(/<(pre|code|a|button)\b[\s\S]*?<\/\1>/gi, m => {
    const idx = kept.push(m) - 1;
    return `\u0000HTMLKEEP${idx}\u0000`;
  });
  html = html.replace(/(>[^<]+<)/g, seg => {
    let s = atChips(seg);
    s = s.replace(/(^|[\s(（])(https?:\/\/[^\s<)）]+)/g, '$1<a href="$2" target="_blank" rel="noreferrer">$2</a>');
    return s;
  });
  html = html.replace(/\u0000HTMLKEEP(\d+)\u0000/g, (_, i) => kept[Number(i)] || '');
  html = html.replace(/<pre><code>/g, '<pre><button class="code-copy" type="button">复制</button><code>');
  return html;
}

const DOC_ARTIFACT_EXT_RE = /\.(?:md|markdown|html|htm|docx|pptx|xlsx|pdf|txt|csv)$/i;
const DOC_PREVIEWABLE_EXT_RE = /\.(?:md|markdown|html|htm|txt|csv|json)$/i;
function isPreviewableDocPath(p) { return DOC_PREVIEWABLE_EXT_RE.test(String(p || '').trim()); }
function docIconOf(p) {
  const s = String(p || '').toLowerCase();
  if (s.endsWith('.deck.md') || s.endsWith('.pptx')) return '📊';
  if (s.endsWith('.html') || s.endsWith('.htm')) return '🌐';
  if (s.endsWith('.xlsx') || s.endsWith('.csv')) return '📈';
  if (s.endsWith('.pdf') || s.endsWith('.docx')) return '📑';
  return '📄';
}
function cleanCandidateDocPath(raw) {
  let p = String(raw || '').trim();
  p = p.replace(/^['"`(（【《\[]+/, '').replace(/['"`）)】》\].,;!?，。；！？]+$/, '').trim();
  if (!p || p.length > 260) return '';
  if (/^(?:https?|mailto|data|javascript|file):/i.test(p) || p.startsWith('#')) return '';
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p)) return '';
  if (!DOC_ARTIFACT_EXT_RE.test(p)) return '';
  if (/[\r\n<>|?*]/.test(p)) return '';
  return p.replace(/^\.[\\/]/, '');
}
/** 从助手回复文本中提取产出或引用的本地文档路径（如 `docs/report.md` / `G:\...\summary.md`），去重最多 6 条。 */
function extractDocArtifacts(text) {
  const src = String(text || '');
  if (!src || !/\.(?:md|markdown|html|htm|docx|pptx|xlsx|pdf|txt|csv)\b/i.test(src)) return [];
  const seen = new Set();
  const out = [];
  const push = (raw, label) => {
    const clean = cleanCandidateDocPath(raw);
    if (!clean) return;
    const key = clean.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const parts = clean.replace(/\\/g, '/').split('/').filter(Boolean);
    const base = parts.at(-1) || clean;
    out.push({ path: clean, name: base, label: (label && label.trim() && label.trim() !== clean) ? label.trim() : base });
  };
  for (const m of src.matchAll(/\[([^\]]{1,80})\]\(([^)\s]+)\)/g)) push(m[2], m[1]);
  for (const m of src.matchAll(/`([^`\r\n]{2,260})`/g)) {
    const inner = m[1].trim();
    if (!/\s{2,}/.test(inner)) push(inner, '');
  }
  for (const m of src.matchAll(/(?:^|[\s:：,，(（"'\[])((?:[A-Za-z]:[\\/]|[A-Za-z0-9_\u4e00-\u9fa5.-]+[\\/])?[^\s`"'<>|?*()（）\[\]【】]+\.(?:md|markdown|html|htm|docx|pptx|xlsx|pdf|txt|csv))(?=$|[\s,，。；;!?！？)）"'\]])/gim)) {
    push(m[1], '');
  }
  return out.slice(0, 6);
}
function renderDocArtifactsBar(text, ticketId) {
  const docs = extractDocArtifacts(text);
  if (!docs.length) return '';
  const tkAttr = ticketId ? ` data-doc-ticket="${esc(ticketId)}"` : '';
  return `<div class="doc-artifacts">${docs.map(d => {
    const previewable = isPreviewableDocPath(d.path);
    const showSub = d.path.replace(/\\/g, '/') !== d.name;
    return `<div class="doc-art-card">
      <div class="doc-art-info" title="${esc(d.path)}">
        <span class="doc-art-ic">${docIconOf(d.path)}</span>
        <span class="doc-art-name">${esc(d.name)}</span>
        ${showSub ? `<span class="doc-art-path mono">${esc(d.path)}</span>` : ''}
      </div>
      <div class="doc-art-acts">
        ${previewable ? `<button type="button" class="mini brand" data-doc-preview="${esc(d.path)}"${tkAttr}>预览</button>` : ''}
        <button type="button" class="mini" data-doc-open="${esc(d.path)}"${tkAttr}>系统打开</button>
        <button type="button" class="mini" data-doc-reveal="${esc(d.path)}"${tkAttr} title="在系统文件管理器中定位该文件">所在目录</button>
      </div>
    </div>`;
  }).join('')}</div>`;
}

function renderMetaBar(meta, anchorId) {
  if (!meta || typeof meta !== 'object') return '';
  const pills = [];
  const mems = Array.isArray(meta.recalledMemories) ? meta.recalledMemories : [];
  const files = Array.isArray(meta.attachedFiles) ? meta.attachedFiles : [];
  const kbs = Array.isArray(meta.referencedKb) ? meta.referencedKb : [];
  if (mems.length) {
    pills.push(`<button type="button" class="msg-meta-pill" data-inspect-meta="${esc(anchorId)}" title="点击查看本次自动带入的长期记忆">🧠 ${mems.length} 条记忆</button>`);
  }
  if (kbs.length) {
    pills.push(`<button type="button" class="msg-meta-pill" data-inspect-meta="${esc(anchorId)}" title="点击查看本次按需引用的知识库笔记">📚 引用 ${kbs.length} 条知识库</button>`);
  }
  if (files.length) {
    const hasTrunc = files.some(f => f.truncated);
    pills.push(`<button type="button" class="msg-meta-pill ${hasTrunc ? 'warn' : ''}" data-inspect-meta="${esc(anchorId)}" title="点击查看本次附带的文件">📎 ${files.length} 个文件${hasTrunc ? ' · 有截断' : ''}</button>`);
  }
  if (meta.packSummary) {
    pills.push(`<button type="button" class="msg-meta-pill" data-inspect-meta="${esc(anchorId)}">📦 项目概览 (${meta.packSummary.filesIncluded} 文件)</button>`);
  }
  if (meta.redactedCount > 0) {
    pills.push(`<span class="msg-meta-pill warn" title="发送前已自动脱敏敏感密钥">🛡️ 已脱敏 ${meta.redactedCount} 处</span>`);
  }
  const atts = Array.isArray(meta.attachments) ? meta.attachments : [];
  const imgAtts = atts.filter(a => a.kind === 'image' && a.url);
  const txtAtts = atts.filter(a => a.kind === 'text');
  if (txtAtts.length) {
    pills.push(`<span class="msg-meta-pill">📄 附件 ${txtAtts.length} 个</span>`);
  }
  const galleryHtml = imgAtts.length
    ? `<div class="msg-att-gallery">${imgAtts.map(a => `<img class="msg-att-thumb" src="${esc(a.url)}" alt="${esc(a.name || '图片')}" data-lightbox-src="${esc(a.url)}" data-lightbox-name="${esc(a.name || '图片')}" loading="lazy" />`).join('')}</div>`
    : '';
  return (pills.length ? `<div class="msg-meta-bar">${pills.join('')}</div>` : '') + galleryHtml;
}

function onWorkspaceChanged() {
  pendingSent = [];
  attachedContextFiles = [];
  attachedFileMode = 'full';
  attachedRepoPack = null;
  ctxFilesCache = [];
  ctxFileFilter = '';
  ctxPackResult = null;
  ctxBudgetData = null;
  memKbData = null;
  memKbRecall = null;
  // Reset Studio canvas, reply target, and quotes so switching workspaces can never overwrite Workspace A's file into Workspace B.
  studioFiles = [];
  studioPath = '';
  studioContent = '';
  studioMtime = 0;
  studioDirty = false;
  canvasLinked = false;
  quotes = [];
  if (typeof renderQuotes === 'function') renderQuotes();
  if (typeof setReply === 'function') setReply(null);
  if (typeof paintCanvasLinkBar === 'function') paintCanvasLinkBar();
  if (canvasOpen && typeof initStudio === 'function') void initStudio();
  renderCtxAttachBar();
  if (view === 'memory') void renderMemory();
}

function syncPrefsFromServer(prefs) {
  if (prefsSynced || !prefs || typeof prefs !== 'object') return;
  prefsSynced = true;
  const hasUrlSkin = new URLSearchParams(location.search).has('skin');
  if (prefs.skin && !hasUrlSkin && window.__setSkin) window.__setSkin(prefs.skin, true);
  if (prefs.themePref && window.__setThemePref) window.__setThemePref(prefs.themePref, true);
  if (prefs.font && window.__setFont) window.__setFont(prefs.font, true);
  if (prefs.fontSize && window.__setFontSize) window.__setFontSize(prefs.fontSize, true);
  if (prefs.uiMode && window.__setUiMode) window.__setUiMode(prefs.uiMode, false);
  if (prefs.onboardingDone) {
    onboardingDonePref = true;
    try { localStorage.setItem('concierge-onboarding-done', '1'); } catch {}
  }
  if (prefs.narrowWarnDismissed) {
    narrowWarnDismissed = true;
    try { localStorage.setItem('concierge-narrow-dismissed', '1'); } catch {}
  }
  if (prefs.closeAction === 'tray' || prefs.closeAction === 'exit' || prefs.closeAction === 'auto') closeActionPref = prefs.closeAction;
  if (prefs.align) {
    const v = prefs.align === 'left' ? 'left' : 'center';
    document.documentElement.setAttribute('data-align', v);
    try { localStorage.setItem('concierge-align', v); } catch {}
  }
  if (prefs.width) {
    const v = prefs.width === 'fixed' ? 'fixed' : 'full';
    document.documentElement.setAttribute('data-width', v);
    try { localStorage.setItem('concierge-width', v); } catch {}
  }
  if (Number(prefs.sideW) >= 200) {
    const w = Math.min(460, Number(prefs.sideW));
    document.documentElement.style.setProperty('--side-w', w + 'px');
    try { localStorage.setItem('concierge-side-w', String(w)); } catch {}
  }
}
function savePrefsToServer(patch) {
  fetch('/concierge/prefs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) }).catch(() => {});
}

const ws = () => state.workspaces.find(w => w.id === wsId);
const ch = () => state.channels.find(c => c.id === chId);
const roleOf = id => state.roles.find(r => r.id === id);
const ticketOf = id => state.tickets.find(t => t.id === id);
const chansOf = id => state.channels.filter(c => c.workspaceId === id);

/** 当前频道的消息：sent/replies 按 conversation == channel id 过滤。 */
/** 一个频道认哪些 conversation 值：频道 id，加上它的历史别名（老数据把频道名存在 conversation 里）。 */
function convKeys(c) {
  if (!c) return [];
  const alias = state.aliases?.[c.id];
  const extra = Array.isArray(alias) ? alias : alias ? [alias] : [];
  return [c.id, ...extra];
}
function msgs() {
  const c = ch(); if (!c) return { sent: [], replies: [] };
  const keys = new Set(convKeys(c));
  return {
    sent: state.sent.filter(s => keys.has(s.conversation)),
    replies: state.replies.filter(r => keys.has(r.conversation)),
  };
}
/** 这个会话名下的票。按 thread 对，票一进来就能归位，不必等它先回一句话。 */
function ticketIdsOf(c) {
  const keys = new Set(convKeys(c));
  const threads = new Set((state.sent ?? []).filter(s => keys.has(s.conversation)).map(s => s.thread));
  const ids = new Set();
  for (const t of state.tickets) if (t.thread && threads.has(t.thread)) ids.add(t.id);
  for (const r of state.replies) if (r.ticket && keys.has(r.conversation)) ids.add(r.ticket);
  return ids;
}

