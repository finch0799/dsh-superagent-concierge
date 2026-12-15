// ── 划词浮条（引用 + 一键存为记忆）──
let quotes = [];
function quoteAnchorOf(node) {
  const el = node && (node.nodeType === 1 ? node : node.parentElement);
  const msg = el && el.closest ? el.closest('[data-id]') : null;
  return msg ? String(msg.dataset.id) : '';
}
function hideSelBtn() { $('selBtn').classList.remove('on'); }
document.addEventListener('mouseup', e => {
  if (e.target && e.target.closest && e.target.closest('#selBtn')) return;
  setTimeout(() => {
    const sel = window.getSelection();
    const text = (sel ? sel.toString() : '').trim();
    if (!text || text.length < 2) { hideSelBtn(); return; }
    const range = sel.getRangeAt(0);
    const host = range.commonAncestorContainer.nodeType === 1
      ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
    if (!host || !host.closest || !host.closest('.stream')) { hideSelBtn(); return; }
    const rect = range.getBoundingClientRect();
    const btn = $('selBtn');
    btn.dataset.text = text.slice(0, 600);
    btn.dataset.anchor = quoteAnchorOf(range.startContainer);
    btn.style.left = Math.min(window.innerWidth - 170, Math.max(8, rect.left + rect.width / 2 - 60)) + 'px';
    btn.style.top = Math.max(8, rect.top - 36) + 'px';
    btn.classList.add('on');
  }, 10);
});
$('stream').addEventListener('scroll', hideSelBtn);
$('selQuoteBtn')?.addEventListener('click', () => {
  const btn = $('selBtn');
  const text = btn.dataset.text || '';
  if (text) { quotes.push({ text, anchor: btn.dataset.anchor || '' }); renderQuotes(); }
  hideSelBtn();
  const sel = window.getSelection(); if (sel) sel.removeAllRanges();
  $('input').focus();
});
$('selKbBtn')?.addEventListener('click', () => {
  const btn = $('selBtn');
  const text = btn.dataset.text || '';
  const anchor = btn.dataset.anchor || '';
  hideSelBtn();
  const sel = window.getSelection(); if (sel) sel.removeAllRanges();
  if (text) {
    const firstLine = text.split(/\r?\n/).find(l => l.trim()) || '摘录片段';
    openKbSaveModal({ title: firstLine.slice(0, 50), content: text, sourceKind: 'message', sourceRef: anchor, tags: ['参考资料'] });
  }
});
$('selMemBtn')?.addEventListener('click', () => {
  const btn = $('selBtn');
  const text = btn.dataset.text || '';
  hideSelBtn();
  const sel = window.getSelection(); if (sel) sel.removeAllRanges();
  if (text) void saveTextAsMemory(text);
});
function renderQuotes() {
  const bar = $('quoteBar');
  bar.innerHTML = quotes.map((q, i) =>
    '<div class="quote-pill" data-qi="' + i + '" title="' + esc(q.text.slice(0, 200)) + '">' +
    '<b>引用 ' + (i + 1) + '</b><span class="q">' + esc(q.text.replace(/\s+/g, ' ').slice(0, 40)) + '</span>' +
    '<span class="x" data-qx="' + i + '">✕</span></div>').join('');
  bar.classList.toggle('on', quotes.length > 0);
}
$('quoteBar').addEventListener('click', e => {
  const del = e.target.closest('[data-qx]');
  if (del) { quotes.splice(Number(del.dataset.qx), 1); renderQuotes(); return; }
  const pill = e.target.closest('[data-qi]');
  if (!pill) return;
  const q = quotes[Number(pill.dataset.qi)];
  if (!q || !q.anchor) return;
  const host = document.querySelector('[data-id="' + cssEsc(q.anchor) + '"]');
  if (!host) return;
  host.scrollIntoView({ behavior: 'smooth', block: 'center' });
  host.classList.remove('flash');
  void host.offsetWidth;
  host.classList.add('flash');
});


// 移动端：侧栏抽屉
(function () {
  const backdrop = document.createElement('div');
  backdrop.className = 'side-backdrop';
  document.body.appendChild(backdrop);
  const side = document.querySelector('.side');
  const close = () => { side.classList.remove('open'); backdrop.classList.remove('on'); };
  $('mnav').addEventListener('click', () => {
    side.classList.toggle('open');
    backdrop.classList.toggle('on', side.classList.contains('open'));
  });
  backdrop.addEventListener('click', close);
  // 选了会话就自动收起
  document.querySelector('.nav').addEventListener('click', () => {
    if (window.innerWidth <= 760) close();
  });
})();

$('replyCancel').addEventListener('click', () => setReply(null));
input.addEventListener('keydown', e => {
  // 严防中文拼音/五笔输入法组合选词回车误发送！
  if (e.isComposing || e.keyCode === 229) return;
  if (atMenu.classList.contains('on')) {
    if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); atMove(1); return }
    if (e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); atMove(-1); return }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); atPick(); return }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); atClose(); return }
  }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});
input.addEventListener('input', () => {
  if (!input.value) {
    input.style.height = '';
  } else {
    const minH = parseFloat(getComputedStyle(input).minHeight) || 34;
    input.style.height = '0px';
    input.style.height = Math.max(minH, Math.min(input.scrollHeight, 160)) + 'px';
  }
  sendBtn.disabled = input.value.trim().length === 0 && (!Array.isArray(pendingAttachments) || pendingAttachments.length === 0);
  const ms = mentionsOf(input.value);
  const hint = ms.length > 1 ? `@${ms.length} 人 → 会拆成 ${ms.length} 个任务，按顺序逐个处理` : '';
  counter.textContent = hint || (input.value.length > 3600 ? input.value.length + ' / 4000' : '');
  if (hint) counter.style.color = 'var(--warn)'; else counter.style.color = '';
  atUpdate();
});
input.addEventListener('click', atUpdate);
sendBtn.addEventListener('click', send);
stream.addEventListener('scroll', () => { atBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 40; });

load(true);
// 变化通知：SSE 连上后就不用兜底的快轮询了；断线时退回轮询并按退避自动重连。
let notify = null;
let notifyBackoff = 2000;
let notifyReconnect = null;
function openNotify() {
  if (notify || document.hidden) return;
  clearTimeout(notifyReconnect);
  notifyReconnect = null;
  try {
    const es = new EventSource('/concierge/events');
    notify = es;
    // 推来的版本号如果就是手里这版，连请求都不必发（服务端也会回 204，但少一次往返）
    es.onmessage = (e) => {
      if (document.hidden || viewingEpoch !== null) return;
      const rev = Number(e.data);
      if (Number.isFinite(rev) && rev > 0 && rev === lastRev) return;
      void load(false);
    };
    es.addEventListener('live', (e) => {
      if (document.hidden || viewingEpoch !== null) return;
      try { applyLiveActivity(JSON.parse(e.data)); } catch {}
    });
    es.onopen = () => { notifyBackoff = 2000; schedulePoll(30000); };
    es.onerror = () => {
      if (notify === es) { es.close(); notify = null; }
      schedulePoll();
      if (!document.hidden) {
        const wait = notifyBackoff;
        notifyBackoff = Math.min(notifyBackoff * 2, 30000);
        clearTimeout(notifyReconnect);
        notifyReconnect = setTimeout(() => { openNotify(); }, wait);
      }
    };
  } catch (e) { schedulePoll(); }
}

// 轮询：有票在跑就 1.5 秒，静止就 5 秒；页面在后台时基本停掉。
let pollTimer = null;
let visTimer = null;
function schedulePoll(fixed) {
  clearTimeout(pollTimer);
  if (document.hidden) return;
  const active = (state.tickets ?? []).some(t => tone(t.stage) === 'active');
  // 有 SSE 时只留一个慢兜底（30 秒）；没有就按活跃度自适应
  const delay = fixed ?? (notify ? 30000 : active ? 1500 : 5000);
  pollTimer = setTimeout(async () => {
    if (document.hidden) return;
    try { await load(false); } finally { if (!document.hidden) schedulePoll(fixed); }
  }, delay);
}
// 手机锁屏/切后台后轮询会被系统挂起，回来时页面是"假死"的：
// 切回前台立刻补一次并恢复 SSE，避免人以为没发出去而重复发令。
document.addEventListener('visibilitychange', () => {
  clearTimeout(visTimer);
  if (!document.hidden) {
    void load(true);
    openNotify();
    schedulePoll();
    visTimer = setTimeout(() => { if (!document.hidden) void load(false); }, 1200);
  } else {
    clearTimeout(pollTimer);
    clearTimeout(notifyReconnect);
    notifyReconnect = null;
  }
});
schedulePoll();
openNotify();
