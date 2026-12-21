// ── 事件 ──
// 归档按钮：独归属这里，避免和 nav 的委托混在一起
document.getElementById("archiveBtn")?.addEventListener("click", () => { void archiveGeneration(); });
// 代数切换：点「第 N 轮」开菜单，点某一代就切过去，点别处收起
document.getElementById("epochBtn")?.addEventListener("click", e => {
  e.stopPropagation();
  const menu = document.getElementById("epochMenu");
  if (!menu.hidden) { menu.hidden = true; return; }
  openEpochMenu(e.currentTarget);
});
document.getElementById("epochMenu")?.addEventListener("click", e => {
  const act = e.target.closest("[data-epoch-act]");
  if (act) {
    document.getElementById("epochMenu").hidden = true;
    if (act.dataset.epochAct === 'archive') void archiveGeneration();
    else if (act.dataset.epochAct === 'memory') switchView('memory');
    return;
  }
  const item = e.target.closest("[data-epoch]");
  if (item) void viewGeneration(Number(item.dataset.epoch));
});
document.addEventListener("click", e => {
  const menu = document.getElementById("epochMenu");
  if (menu && !menu.hidden && !e.target.closest("#epochMenu, #epochBtn")) menu.hidden = true;
});
nav.addEventListener('click', e => {
  if (e.target.closest('#emptyPickWsBtn')) { void fbOpen(''); return; }
  const add = e.target.closest('[data-add]');
  if (add) {
    if (add.dataset.add === 'role') { void addRole(); return; }
    void addChannel(add.dataset.add); return;
  }
  // 不 @ 人时由助手自动判断并安排任务；点它回到默认对话频道，也就是“不 @ 任何人”的会话。
  if (e.target.closest('[data-coord]')) {
    input.placeholder = '直接说你的需求，助手会自动安排；@ 某个成员 = 交给指定成员处理';
    const group = state.channels.find(c => c.workspaceId === wsId && c.kind === 'group');
    if (group && group.id !== chId) {
      chId = group.id;
      atBottom = true;
      markCurrent();
      renderChat();
      if (atBottom) requestAnimationFrame(() => { stream.scrollTop = stream.scrollHeight; });
    }
    input.focus();
    return;
  }
  const item = e.target.closest('[data-ch]');
  // 切频道只改高亮和消息区：不重新拉取，也不整页重绘。早先这里调 load(true)，等于每点一次成员都
  // 重新拉一份完整 state（数百 KB）并 renderAll，点一下要等一拍，连点几下就积压。
  // 点击频道项时自动切回对话视图
  if (item) {
    chId = item.dataset.ch;
    atBottom = true;
    if (view !== 'chat') switchView('chat');
    else {
      markCurrent();
      renderChat();
      if (atBottom) requestAnimationFrame(() => { stream.scrollTop = stream.scrollHeight; });
    }
    return;
  }
  const dm = e.target.closest('[data-dm]');
  if (dm) { void openDmChannel(dm.dataset.dm); }
});

/**
 * 把导航里的高亮和顶部标题改成当前会话，不动消息区。切频道时用它就地更新，避免重画整张导航：
 * 每个 nav-item 都带 data-ch，比较一次 id 即可，代价与频道数无关。
 */
function markCurrent() {
  for (const node of nav.querySelectorAll('[data-ch]')) node.classList.toggle('on', node.dataset.ch === chId);
  const c = ch();
  const simple = isSimpleUiMode();
  topHash.textContent = c ? (c.kind === 'group' ? (simple ? '✦' : '#') : '●') : '✦';
  topName.textContent = c ? displayChanName(c) : '通用助手';
  const w = ws();
  topSub.textContent = c && w ? (c.kind === 'group'
    ? (simple ? '直接说你想做什么，我来帮你完成' : (c.roleIds.map(id => roleOf(id)?.name).filter(Boolean).join('、') || '还没加成员'))
    : w.dir) : '';
}

/** 新增一个 bot：名字 + 职责（职责会作为这个角色的规矩写进每次派活）。 */
async function addRole() {
  const r = await openModal({ title: "新增成员", okText: "创建", fields: [
    { label: "名字", placeholder: "例如：前端 / 法务 / 运营" },
    { label: "职责（会作为这个角色的规矩写进每次派活）", placeholder: "你只管前端页面与样式，后端接口一律不动" },
  ] });
  if (!r) return;
  const name = r.f0;
  if (!name) return;
  const duty = r.f1;
  if (!duty) return;
  const base = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'role';
  const taken = new Set(state.roles.map(r => r.id));
  let id = base; let n = 2;
  while (taken.has(id)) id = `${base}-${n++}`;
  const role = { id, name: name.trim(), color: colorOf(name.trim()), prompt: duty.trim() };
  await saveStore({ ...state, roles: [...state.roles, role] });
}

/** 点一个还没单聊过的角色：建一个 dm 频道再切过去。 */
async function openDmChannel(roleId) {
  const existing = state.channels.find(c => c.workspaceId === wsId && c.kind === 'dm' && c.roleIds[0] === roleId)
  if (existing) {
    chId = existing.id
    atBottom = true
    markCurrent()
    renderChat()
    return
  }
  const role = state.roles.find(r => r.id === roleId)
  if (!role) return
  const next = { ...state, channels: [...state.channels, { id: 'ch-' + Date.now().toString(36),
    workspaceId: wsId, kind: 'dm', name: role.name, roleIds: [role.id] }] }
  await saveStore(next)
  // saveStore 之后 state 由下一次 load 带来；这里先按新的频道列表就地把界面切过去，
  // 免得为了一个刚建的空单聊频道再拉一遍完整 state。
  state = next
  chId = next.channels.at(-1).id
  atBottom = true
  sig = ''
  renderNav()
  markCurrent()
  renderChat()
}

async function addChannel(kind) {
  if (kind === 'group') {
    const r = await openModal({ title: "新建工作组", okText: "创建", fields: [
      { label: "名称", placeholder: "前端组 / 运维组" },
      { label: "拉哪些成员进来（逗号分隔）", placeholder: "开发者,运维" },
    ] });
    if (!r) return;
    const name = r.f0;
    if (!name) return;
    const names = r.f1;
    const ids = (names ?? '').split(/[,，]/).map(x => x.trim()).filter(Boolean)
      .map(n => state.roles.find(r => r.name === n)?.id).filter(Boolean);
    const next = { ...state, channels: [...state.channels, { id: 'ch-' + Date.now().toString(36),
      workspaceId: wsId, kind: 'group', name: name.trim(), roleIds: ids.length ? ids : state.roles.map(r => r.id) }] };
    await saveStore(next); chId = next.channels.at(-1).id; sig = ''; await load(true);
  } else {
    const r = await openModal({
      title: '新建成员单聊',
      okText: '打开单聊',
      fields: [{ label: '选择成员', type: 'select', value: state.roles[0]?.id ?? '',
        options: state.roles.map(role => ({ value: role.id, label: role.name })) }],
    });
    if (!r || !r.f0) return;
    const role = state.roles.find(item => item.id === r.f0) ?? state.roles[0];
    if (!role) return;
    const exists = state.channels.find(c => c.workspaceId === wsId && c.kind === 'dm' && c.roleIds[0] === role.id);
    if (exists) { chId = exists.id; switchView('chat'); sig = ''; await load(true); return; }
    const next = { ...state, channels: [...state.channels, { id: 'ch-' + Date.now().toString(36),
      workspaceId: wsId, kind: 'dm', name: role.name, roleIds: [role.id] }] };
    await saveStore(next); chId = next.channels.at(-1).id; switchView('chat'); sig = ''; await load(true);
  }
}

/** 工作区下拉：列出所有用过的文件夹，点一个就切过去；只有「+」才开文件夹选择器。 */
let wsMenuSeq = 0;
async function toggleWsMenu(force) {
  const menu = $('wsMenu');
  const open = force ?? !menu.classList.contains('ws-open');
  const seq = ++wsMenuSeq;
  if (!open) { menu.classList.remove('ws-open'); return; }
  // 打开前拉一次，避免显示过期的列表（比如刚在别处新建的工作区）；只读回看时不覆盖旧代消息
  try {
    const r = await fetch('/concierge/state' + (viewingEpoch !== null ? '?epoch=' + viewingEpoch : ''), { headers: { accept: 'application/json' } });
    if (seq !== wsMenuSeq) return;
    if (r.ok) {
      const fresh = await r.json();
      if (seq !== wsMenuSeq) return;
      if (viewingEpoch !== null) {
        state = { ...state, workspaces: fresh.workspaces ?? state.workspaces, channels: fresh.channels ?? state.channels, roles: fresh.roles ?? state.roles };
      } else {
        state = { ...fresh, replies: mergeById(olderReplies, fresh.replies), sent: mergeById(olderSent, fresh.sent) };
        if (fresh.rev) lastRev = Math.max(lastRev, Number(fresh.rev) || 0);
        if (pagedHasMore) state.hasMore = { ...(state.hasMore ?? {}), ...pagedHasMore };
      }
      renderNav();
    }
  } catch {}
  if (seq !== wsMenuSeq) return;
  const list = state.workspaces;
  menu.innerHTML = list.map(w => {
    const active = w.id === wsId;
    return `<div class="ws-menu-item${active ? ' ws-cur' : ''}" data-ws="${esc(w.id)}">
      <span class="ws-ico" style="--role:${colorOf(w.name)};width:22px;height:22px;font-size:10px">${esc((w.name[0] ?? 'W').toUpperCase())}</span>
      <span class="ws-menu-txt"><b>${esc(w.name)}</b><small>${esc(w.dir || '未绑定目录')}</small></span>
      ${active ? '<span class="ws-menu-tick">✓</span>' : ''}
      <button class="ws-menu-x" data-del="${esc(w.id)}" title="移除这个工作区">✕</button>
    </div>`;
  }).join('') + `<div class="ws-menu-foot" data-new="1">
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
      选择新文件夹…
    </div>`;
  menu.classList.add('ws-open');
}


// ── 右键菜单 / 顶栏「⋯」：同一套浮动菜单 ──
let menuEl = null;
function closeMenu() {
  if (menuEl) { menuEl.remove(); menuEl = null; }
  // 触发器回到未展开态：菜单收起后按钮不该一直亮着
  for (const btn of document.querySelectorAll('.bar-btn[aria-expanded="true"], .nav-item[aria-expanded="true"]')) btn.removeAttribute('aria-expanded');
}
function openMenu(x, y, items) {
  closeMenu();
  const el = document.createElement('div');
  el.className = 'menu';
  el.setAttribute('role', 'menu');
  el.innerHTML = items.map((it, i) => it.sep
    ? '<div class="menu-sep"></div>'
    : `<div class="menu-item${it.danger ? ' danger' : ''}" role="menuitem" data-i="${i}">${esc(it.label)}</div>`).join('');
  document.body.appendChild(el);
  const box = el.getBoundingClientRect();
  el.style.left = Math.max(6, Math.min(x, window.innerWidth - box.width - 6)) + 'px';
  el.style.top = Math.max(6, Math.min(y, window.innerHeight - box.height - 6)) + 'px';
  el.addEventListener('click', ev => {
    const node = ev.target.closest('[data-i]');
    if (!node) return;
    const item = items[Number(node.dataset.i)];
    closeMenu();
    if (item && item.onClick) item.onClick();
  });
  menuEl = el;
  return el;
}
document.addEventListener('click', closeMenu);
window.addEventListener('blur', closeMenu);
window.addEventListener('resize', closeMenu);

// 右键工作区：先把能做的事摆出来，不要一上来就弹窗
$('wsPick').addEventListener('contextmenu', e => {
  e.preventDefault(); e.stopPropagation();
  const w = ws();
  if (!w) return;
  openMenu(e.clientX, e.clientY, [
    { label: '重命名（只改显示名）', onClick: () => void renameWorkspace() },
    { label: '更换文件夹…', onClick: () => { $('wsMenu')?.classList.remove('ws-open'); fbOpen(w.dir); } },
    { sep: true },
    { label: '移除工作区', danger: true, onClick: () => void removeWorkspace(w.id) },
  ]);
});

// 右键一个群/成员：调人的地方就在人身上，别让人先去够那个小加号
async function editRole(roleId) {
  const role = state.roles.find(r => r.id === roleId);
  if (!role) return;
  const r = await openModal({ title: '改成员', okText: '保存', fields: [
    { label: '名字', value: role.name },
    { label: '职责（会写进每次派活）', value: role.prompt || '' },
  ] });
  if (!r) return;
  const name = String(r.f0 || '').trim() || role.name;
  const prompt = String(r.f1 || '').trim();
  await saveStore({ ...state, roles: state.roles.map(x => x.id === roleId ? { ...x, name, prompt } : x) });
}
async function removeRole(roleId) {
  const role = state.roles.find(r => r.id === roleId);
  if (!role) return;
  if (!await openModal({ title: '删除成员', danger: true, okText: '删除',
    message: `删除「${role.name}」？它的单聊会一起删掉，已经派出去的任务不受影响。` })) return;
  await saveStore({ ...state, roles: state.roles.filter(x => x.id !== roleId),
    channels: (state.channels || []).filter(c => !(c.kind === 'dm' && c.roleIds[0] === roleId)) });
}
async function renameChannel(id) {
  const c = state.channels.find(x => x.id === id);
  if (!c) return;
  const r = await openModal({ title: '重命名', okText: '保存', fields: [{ label: '名字', value: c.name }] });
  const name = String(r?.f0 || '').trim();
  if (!r || !name) return;
  await saveStore({ ...state, channels: state.channels.map(x => x.id === id ? { ...x, name } : x) });
}

// 右键分组标题：新建入口放这里，标题右边不再挂「＋」
$('nav').addEventListener('contextmenu', e => {
  const sec = e.target.closest('.nav-sec');
  if (sec) {
    e.preventDefault();
    openMenu(e.clientX, e.clientY, sec.dataset.sec === 'role'
      ? [{ label: '新增成员…', onClick: () => void addRole() }]
      : [{ label: '新建工作组…', onClick: () => void addChannel('group') }]);
    return;
  }
  const row = e.target.closest('.nav-item');
  if (!row || row.dataset.coord) return;
  const dmOnly = row.dataset.dm;
  const isDm = !dmOnly && row.dataset.ch && state.channels.find(c => c.id === row.dataset.ch && c.kind === 'dm');
  const roleId = dmOnly || (isDm ? isDm.roleIds[0] : null);
  e.preventDefault();
  if (roleId) {
    const role = (state.roles ?? []).find(r => r.id === roleId);
    openMenu(e.clientX, e.clientY, [
      { label: '改名与职责…', onClick: () => void editRole(roleId) },
      { label: '设置模型…' + (role?.model ? '（' + role.model.model + '）' : '（跟随默认）'), onClick: () => void setRoleModel(roleId) },
      { sep: true },
      { label: '删除成员', danger: true, onClick: () => void removeRole(roleId) },
    ]);
    return;
  }
  openMenu(e.clientX, e.clientY, [
    { label: '重命名这个群…', onClick: () => void renameChannel(row.dataset.ch) },
    { sep: true },
    { label: '新建工作组…', onClick: () => void addChannel('group') },
    { label: '新增成员…', onClick: () => void addRole() },
  ]);
});

// 顶栏「⋯」：视图排版与快捷操作
$('moreBtn').addEventListener('click', e => {
  e.stopPropagation();
  setOverlay('schPop', false);
  setOverlay('wsMenu', false);
  e.currentTarget.setAttribute('aria-expanded', 'true');
  const box = e.currentTarget.getBoundingClientRect();
  const isAmber = document.documentElement.getAttribute('data-skin') === 'amber';
  const themePref = document.documentElement.getAttribute('data-theme-pref') || 'auto';
  const ap = window.__getAppearance ? window.__getAppearance() : { font: 'system', fontSize: 14 };
  openMenu(box.right - 220, box.bottom + 6, [
    { label: '字体与字号…（' + ap.fontSize + 'px）', onClick: () => void openTypographyModal() },
    { label: '主题：' + (themePref === 'auto' ? '跟随系统（点此切浅色）' : themePref === 'light' ? '浅色（点此切深色）' : '深色（点此自动）'),
      onClick: () => { const next = window.__cycleTheme(); showToast('主题已切换：' + (next === 'auto' ? '跟随系统' : next === 'light' ? '浅色' : '深色')); } },
    { label: isAmber ? '风格：切回 Studio 现代风' : '风格：切换 Amber 控制台',
      onClick: () => { const next = isAmber ? 'studio' : 'amber'; window.__setSkin(next); showToast('视觉风格：' + (next === 'amber' ? 'Amber 控制台' : 'Studio 现代风')); } },
    { label: '消息列宽度：' + (document.documentElement.getAttribute('data-width') === 'full' ? '改为居中阅读列' : '改为满宽'),
      onClick: () => { window.__toggleWidth(); } },
    { label: '消息列对齐：' + (document.documentElement.getAttribute('data-align') === 'center' ? '改为靠左' : '改为居中'),
      onClick: () => { window.__toggleAlign(); } },
    { sep: true },
    { label: '开启新对话（保留摘要）…', onClick: () => void archiveGeneration() },
    { label: '生成今日工作日报', onClick: () => void openDailyReport() },
    { sep: true },
    { label: '新建工作组…', onClick: () => void addChannel('group') },
    { label: '新增成员…', onClick: () => void addRole() },
  ]);
});

async function renameWorkspace() {
  const w = ws();
  if (!w) return;
  const r = await openModal({
    title: '重命名工作区', okText: '保存',
    message: '只改显示名，文件夹路径不变：' + w.dir,
    fields: [{ label: '显示名', value: w.name }],
  });
  if (!r || !r.f0) return;
  await saveStore({ ...state, workspaces: state.workspaces.map(x => x.id === w.id ? { ...x, name: r.f0 } : x) });
}

async function removeWorkspace(id) {
  const w = state.workspaces.find(x => x.id === id);
  if (!w) return;
  if (!await openModal({ title: '移除工作区', danger: true, okText: '移除',
    message: '移除「' + w.name + '」？文件夹本身不会删除，只是从列表里去掉。' })) return;
  const next = { ...state,
    workspaces: state.workspaces.filter(x => x.id !== id),
    channels: state.channels.filter(c => c.workspaceId !== id) };
  await saveStore(next);
  if (wsId === id) { wsId = next.workspaces[0]?.id ?? null; chId = chansOf(wsId)[0]?.id ?? null; viewingEpoch = null; lastRev = 0; resetPagination(); onWorkspaceChanged(); }
  $('wsMenu')?.classList.remove('ws-open'); sig = ''; await load(true);
}
$('wsPick').addEventListener('click', e => { e.stopPropagation(); void toggleWsMenu(); });
$('wsAdd').addEventListener('click', e => { e.stopPropagation(); void toggleWsMenu(false); fbOpen(ws()?.dir); });
$('wsMenu').addEventListener('click', async e => {
  const del = e.target.closest('[data-del]');
  if (del) { await removeWorkspace(del.dataset.del); return; }
  if (e.target.closest('[data-new]')) { $('wsMenu')?.classList.remove('ws-open'); fbOpen(ws()?.dir); return; }
  const item = e.target.closest('[data-ws]');
  if (item) {
    if (wsId !== item.dataset.ws) { wsId = item.dataset.ws; onWorkspaceChanged(); }
    chId = chansOf(wsId)[0]?.id ?? null;
    viewingEpoch = null; lastRev = 0; resetPagination();
    setOverlay('wsMenu', false); sig = ''; await load(true);
  }
});
document.addEventListener('click', () => { const m = $('wsMenu'); m?.classList.remove('ws-open'); });

function switchView(nextView) {
  view = nextView;
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('on', b.dataset.view === view));
  document.querySelectorAll('.rail-btn[data-nav]').forEach(b => b.classList.toggle('on', b.dataset.nav === view));
  stream.classList.toggle('hidden', view !== 'chat');
  composer.classList.toggle('hidden', view !== 'chat');
  lanesWrap.classList.toggle('hidden', view !== 'lanes');
  kbWrap?.classList.toggle('hidden', view !== 'kb');
  memWrap?.classList.toggle('hidden', view !== 'memory');
  autoWrap?.classList.toggle('hidden', view !== 'automation');
  sysWrap?.classList.toggle('hidden', view !== 'system');
  if (view !== 'chat' && canvasOpen) setCanvasOpen(false);
  const panelMap = { chat: stream, lanes: lanesWrap, kb: kbWrap, memory: memWrap, automation: autoWrap, system: sysWrap };
  const activeEl = panelMap[view];
  if (activeEl) {
    activeEl.classList.remove('view-anim');
    void activeEl.offsetWidth;
    activeEl.classList.add('view-anim');
  }
  if (view === 'chat') { markCurrent(); renderChat(); }
  else if (view === 'lanes') { markCurrent(); renderLanes(); }
  else if (view === 'kb') {
    topHash.textContent = '📚'; topName.textContent = '个人知识库'; topSub.textContent = '标签沉淀 · AI 整理 · 按需引用';
    void loadPersonalKb();
  } else if (view === 'memory') {
    topHash.textContent = '◈'; topName.textContent = '记忆中心'; topSub.textContent = '长期偏好 · 全局规则 · 任务履历';
    void renderMemory();
  } else if (view === 'automation') {
    topHash.textContent = '⚙'; topName.textContent = '自动化中心'; topSub.textContent = '定时任务 · 订阅源 · 巡检探针 · 分支清理';
    void renderAutomation();
  } else if (view === 'system') {
    const simple = isSimpleUiMode();
    topHash.textContent = '✦'; topName.textContent = '设置';
    topSub.textContent = simple ? '模型密钥 · 外观通知 · 数据备份与维护' : '模型 · 外观 · 数据 · 健康与系统提示词';
    void renderSystem();
  }
}
document.querySelectorAll('.tab').forEach(btn => btn.addEventListener('click', () => switchView(btn.dataset.view)));
document.querySelectorAll('.rail-btn[data-nav]').forEach(btn => btn.addEventListener('click', () => switchView(btn.dataset.nav)));
$('railBrand')?.addEventListener('click', () => switchView('chat'));
$('sideDock')?.addEventListener('click', () => void openContextWorkbench('budget'));
$('railType')?.addEventListener('click', () => void openTypographyModal());
$('onboardingBanner')?.addEventListener('click', e => {
  if (e.target.closest('#obBannerOpenBtn')) { void openOnboardingWizard(); return; }
  if (e.target.closest('#obBannerGuideBtn')) { openBeginnerGuide(0); return; }
  if (e.target.closest('#obBannerHideBtn')) { onboardingDismissed = true; $('onboardingBanner').hidden = true; }
});
$('quickBar')?.addEventListener('click', e => {
  const chip = e.target.closest('[data-tpl]');
  if (!chip) return;
  if (chip.dataset.tpl === 'ctx-attach') { void openContextWorkbench('files'); return; }
  if (chip.dataset.tpl === 'canvas-ppt') { void openCanvasDrawer('deck', true); return; }
  if (chip.dataset.tpl === 'canvas-doc') { void openCanvasDrawer('doc', true); return; }
  const map = {
    roundtable: '圆桌：请各位成员只读评估以下方案的利弊与风险，给出各自 3 条核心结论：\n',
    standup: '请汇总当前工作区今天已完成、进行中以及待我确认的事项，按简明清单输出。',
    fix: '@开发者 请按最小改动修复以下问题，改完说明改动文件和验证结果：\n',
    review: '@审计 请只读审查最近一次改动，逐条给出 PASS/BLOCK 与风险点。',
    ops: '@运维 请只读排查以下现象，先给出根因定位，涉及重启或修改先向我确认：\n',
  };
  const tpl = map[chip.dataset.tpl];
  if (!tpl) return;
  const cur = input.value.trim();
  input.value = cur ? (tpl.endsWith('\n') ? tpl + cur : cur + '\n' + tpl) : tpl;
  input.focus();
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.setSelectionRange(input.value.length, input.value.length);
});
async function openDailyReport() {
  const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
  const cutoff = startOfDay.getTime();
  const tickets = (state.tickets || []).filter(t => {
    const ts = Date.parse(t.updatedAt || t.createdAt || '') || 0;
    return ts >= cutoff || tone(t.stage) !== 'settled';
  });
  const done = tickets.filter(t => t.stage === 'ended');
  const working = tickets.filter(t => tone(t.stage) === 'active');
  const waiting = tickets.filter(t => tone(t.stage) === 'attention');
  const fmt = list => list.length
    ? list.map(t => `- [${STAGE[t.stage] || t.stage}] ${t.title || t.id}${t.summary ? ' — ' + String(t.summary).replace(/\s+/g, ' ').slice(0, 80) : ''}`).join('\n')
    : '- （无）';
  const day = new Date().toISOString().slice(0, 10);
  const md = `## 工作日报 · ${day}（${ws()?.name || 'main'}）\n\n### ✅ 已完成（${done.length}）\n${fmt(done)}\n\n### 🔄 推进中（${working.length}）\n${fmt(working)}\n\n### ⏳ 待确认 / 阻塞（${waiting.length}）\n${fmt(waiting)}`;
  let copied = false;
  try { await navigator.clipboard.writeText(md); copied = true; } catch {}
  if (copied) showToast('今日工作日报已复制到剪贴板', 'ok');
  await openModal({
    title: '今日工作日报（Markdown）',
    message: copied ? '已自动复制到剪贴板，可直接粘贴到飞书 / 微信 / 站会文档。' : '可全选下方内容复制使用：',
    okText: '关闭',
    fields: [{ label: '日报正文', multiline: true, rows: 12, value: md }],
  });
}
$('dailyReportBtn')?.addEventListener('click', () => void openDailyReport());
async function openTypographyModal() {
  const ap = window.__getAppearance();
  const fonts = window.__FONT_OPTIONS || [];
  const res = await openModal({
    title: '字体与字号设置',
    message: '更改后立即全局生效并自动记住，也可在「设置 → 外观与通知」里用滑块微调。',
    okText: '应用',
    fields: [
      { label: '界面字体', type: 'select', value: ap.font, options: fonts.map(f => ({ value: f.id, label: f.name + ' · ' + f.sample })) },
      { label: '基础字号', type: 'select', value: String(ap.fontSize), options: [
        { value: '12.5', label: '紧凑（12.5px）' },
        { value: '13.5', label: '偏小（13.5px）' },
        { value: '14', label: '标准（14px · 推荐）' },
        { value: '15', label: '舒适（15px）' },
        { value: '16', label: '宽松（16px）' },
        { value: '17', label: '大号（17px）' },
      ] },
    ],
  });
  if (!res) return;
  window.__setFont(res.f0);
  window.__setFontSize(Number(res.f1));
  if (view === 'system') void renderSystem();
  showToast('排版已更新：' + res.f1 + 'px', 'ok');
}
$('openDshConsole')?.addEventListener('click', async () => {
  try {
    const probe = await fetch('/', { method: 'HEAD', credentials: 'same-origin' });
    if (probe.ok) { window.open('/', '_blank', 'noopener'); return; }
  } catch {}
  const res = await openModal({
    title: '登录 DSH 底层管理台',
    message: 'DSH 底层管理台启用了独立的启动令牌保护（直接访问 / 会返回 401）。\n\n请粘贴 dsh web 启动日志中的完整链接（例如 http://127.0.0.1:3082/?token=...）或仅粘贴 token，首次打开完成浏览器鉴权后，以后直接点此按钮即可免密进入。',
    okText: '验证并打开',
    fields: [{ label: 'dsh web 链接或 token', placeholder: 'http://127.0.0.1:3082/?token=... 或直接填 token' }],
  });
  const raw = String(res?.f0 || '').trim();
  if (!raw) return;
  let token = raw;
  try {
    if (raw.includes('://') || raw.includes('token=')) {
      const u = new URL(raw.startsWith('http') ? raw : (location.origin + (raw.startsWith('/') ? '' : '/') + raw));
      token = u.searchParams.get('token') || raw;
    }
  } catch {}
  if (!token) return;
  window.open('/?token=' + encodeURIComponent(token), '_blank', 'noopener');
});
$('railTheme')?.addEventListener('click', () => {
  const next = window.__cycleTheme();
  showToast('主题已切换：' + (next === 'auto' ? '跟随系统' : next === 'light' ? '浅色' : '深色'));
});
$('railSkin')?.addEventListener('click', () => {
  const isAmber = document.documentElement.getAttribute('data-skin') === 'amber';
  const next = isAmber ? 'studio' : 'amber';
  window.__setSkin(next);
  showToast('视觉风格：' + (next === 'amber' ? 'Amber 控制台' : 'Studio 现代风'));
});
const anyModalMaskOpen = () => ['modalMask', 'guideMask', 'obMask', 'fbMask', 'ctxMask', 'kbSaveMask', 'lightboxMask'].some(id => $(id)?.classList.contains('on'));
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    if (anyModalMaskOpen()) return;
    e.preventDefault();
    const panel = $('searchPanel');
    if (!panel) return;
    if (panel.hidden) openSpotlight();
    else panel.hidden = true;
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && view === 'system' && sysTab === 'prompts') {
    e.preventDefault();
    const saveBtn = document.querySelector('#sysBody [data-sys="prompt-save"]');
    if (saveBtn && !saveBtn.disabled && !saveBtn.dataset.busy) saveBtn.click();
  }
});

async function saveTextAsMemory(rawText) {
  const clean = String(rawText || '').trim();
  if (!clean) return;
  const r = await openModal({
    title: '存入长期记忆库',
    message: '保存后系统会在相关提问时自动召回这条知识（选择置顶核心则每次必带）：',
    okText: '写入记忆库',
    fields: [
      { label: '标题', value: clean.replace(/\s+/g, ' ').slice(0, 36) },
      { label: '分类', type: 'select', value: 'fact', options: [
        { value: 'preference', label: '偏好 (Preference)' },
        { value: 'fact', label: '事实 (Fact)' },
        { value: 'decision', label: '架构决策 (Decision)' },
        { value: 'lesson', label: '踩坑教训 (Lesson)' },
        { value: 'entity', label: '项目/人/实体 (Entity)' },
      ] },
      { label: '内容', multiline: true, rows: 4, value: clean.slice(0, 1200) },
      { label: '重要度', type: 'select', value: '4', options: [
        { value: '5', label: '★★★★★ 极高' },
        { value: '4', label: '★★★★ 高' },
        { value: '3', label: '★★★ 中等' },
        { value: '2', label: '★★ 较低' },
      ] },
      { label: '是否置顶为核心记忆', type: 'select', value: '0', options: [
        { value: '0', label: '否（按相关性自动召回）' },
        { value: '1', label: '是（每次发消息自动注入）' },
      ] },
    ],
  });
  if (!r || !r.f2) return;
  const out = await autoCall('/concierge/memory-kb', {
    action: 'add', workspaceId: wsId || '', channelId: chId || '',
    title: r.f0, category: r.f1, content: r.f2, importance: Number(r.f3) || 4, pinned: r.f4 === '1',
  });
  if (out?.error) showToast(out.error, 'err');
  else { memKbData = null; showToast('已存入长期记忆库', 'ok'); }
}

stream.addEventListener('click', async e => {
  if (e.target.closest('#heroPickWsBtn')) { void fbOpen(''); return; }
  if (e.target.closest('[data-open-onboarding]')) { void openOnboardingWizard(); return; }
  const codeCopy = e.target.closest('.code-copy');
  if (codeCopy) {
    const code = codeCopy.parentElement?.querySelector('code')?.textContent || '';
    if (code) {
      try { await navigator.clipboard.writeText(code); codeCopy.textContent = '已复制 ✓'; setTimeout(() => { codeCopy.textContent = '复制'; }, 1500); }
      catch { showToast('复制失败', 'err'); }
    }
    return;
  }
  const inspectMeta = e.target.closest('[data-inspect-meta]');
  if (inspectMeta) {
    const meta = sentMetaById.get(inspectMeta.dataset.inspectMeta || '');
    if (!meta) return;
    const lines = [];
    if (meta.recalledMemories?.length) {
      lines.push('【本次自动带入的长期记忆】');
      for (const m of meta.recalledMemories) lines.push(`- [${m.kind === 'core' ? '置顶' : '关联'}] ${m.title}`);
    }
    if (meta.referencedKb?.length) {
      lines.push((lines.length ? '\n' : '') + '【本次按需引用的知识库】');
      for (const k of meta.referencedKb) lines.push(`- ${k.title}${k.tags?.length ? ' #' + k.tags.join(' #') : ''}`);
    }
    if (meta.attachedFiles?.length) {
      lines.push((lines.length ? '\n' : '') + '【本次挂载的工作区文件】');
      for (const f of meta.attachedFiles) lines.push(`- ${f.rel} (~${f.tokens} tok${f.truncated ? ' · ⚠️ 已截断' : ''})`);
    }
    if (meta.packSummary) {
      lines.push((lines.length ? '\n' : '') + `【项目概览】${meta.packSummary.mode === 'outline' ? '精简结构' : '完整内容'} · ${meta.packSummary.filesIncluded} 个文件 (~${meta.packSummary.tokens} tok)`);
    }
    if (meta.redactedCount > 0) lines.push(`\n🛡️ 发送前自动脱敏了 ${meta.redactedCount} 处敏感密钥/Token。`);
    const goKb = await openModal({
      title: '本次消息的记忆与上下文明细',
      message: lines.join('\n') || '无附加记录',
      okText: meta.recalledMemories?.length ? '前往记忆库管理/纠错' : '知道了',
      cancelText: '关闭',
    });
    if (goKb && meta.recalledMemories?.length) { memTab = 'kb'; switchView('memory'); }
    return;
  }
  const copyBtn = e.target.closest('[data-copy-msg]');
  if (copyBtn) {
    const txt = (rawMsgText.get(copyBtn.dataset.copyMsg || '') || copyBtn.closest('.row')?.querySelector('.bubble')?.textContent || '').trim();
    if (txt) {
      try { await navigator.clipboard.writeText(txt); showToast('已复制消息内容', 'ok'); }
      catch { showToast('复制失败，请手动选中复制', 'err'); }
    }
    return;
  }
  const quoteBtn = e.target.closest('[data-quote-msg]');
  if (quoteBtn) {
    const txt = (rawMsgText.get(quoteBtn.dataset.quoteMsg || '') || quoteBtn.closest('.row')?.querySelector('.bubble')?.textContent || '').trim().slice(0, 220);
    if (txt) {
      quotes.push({ text: txt, anchor: quoteBtn.dataset.quoteMsg || '' });
      renderQuotes();
      input.focus();
      showToast('已加入引用', 'ok');
    }
    return;
  }
  const kbBtn = e.target.closest('[data-kb-msg]');
  if (kbBtn) {
    const mid = kbBtn.dataset.kbMsg || '';
    const txt = (rawMsgText.get(mid) || kbBtn.closest('.row')?.querySelector('.bubble')?.textContent || '').trim();
    if (txt) {
      const firstLine = txt.split(/\r?\n/).find(l => l.trim())?.replace(/^#+\s*/, '').trim() || '对话留存';
      openKbSaveModal({
        title: firstLine.slice(0, 50),
        content: txt,
        sourceKind: 'message',
        sourceRef: mid,
        tags: ['好方案'],
      });
    }
    return;
  }
  const memBtn = e.target.closest('[data-mem-msg]');
  if (memBtn) {
    const txt = (rawMsgText.get(memBtn.dataset.memMsg || '') || memBtn.closest('.row')?.querySelector('.bubble')?.textContent || '').trim();
    void saveTextAsMemory(txt);
    return;
  }
  const retry = e.target.closest('[data-retry]');
  if (retry) {
    const text = retry.dataset.retry ?? '';
    input.value = input.value.trim() ? input.value + '\n' + text : text;
    input.focus();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.setSelectionRange(input.value.length, input.value.length);
    return;
  }
  const earlierBtn = e.target.closest('#loadEarlier');
  if (earlierBtn) {
    const oldest = (state.replies ?? [])[0];
    const oldestSent = (state.sent ?? [])[0];
    const before = oldest ? (oldest.id ?? '') : '';
    const beforeSent = oldestSent ? (oldestSent.id ?? '') : '';
    const jump = stream.scrollHeight - stream.scrollTop;
    const reqEpoch = viewingEpoch;
    const reqWs = wsId;
    const reqCh = chId;
    earlierBtn.textContent = '载入中…';
    void (async () => {
      try {
        const qs = new URLSearchParams({ limit: '60' });
        if (before) qs.set('before', before);
        if (beforeSent) qs.set('beforeSent', beforeSent);
        if (reqEpoch !== null) qs.set('epoch', String(reqEpoch));
        const r = await fetch('/concierge/messages?' + qs);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const page = await r.json();
        if (viewingEpoch !== reqEpoch || wsId !== reqWs || chId !== reqCh) return;
        olderReplies = mergeById(page.replies ?? [], olderReplies);
        olderSent = mergeById(page.sent ?? [], olderSent);
        state.replies = mergeById(olderReplies, state.replies ?? []);
        state.sent = mergeById(olderSent, state.sent ?? []);
        pagedHasMore = { replies: page.hasMore === true, sent: page.hasMoreSent === true };
        state.hasMore = { ...(state.hasMore ?? {}), ...pagedHasMore };
        sig = '';
        renderChat();
        stream.scrollTop = Math.max(0, stream.scrollHeight - jump);
      } catch (err) { earlierBtn.textContent = '载入更早的消息'; }
    })();
    return;
  }
  // 选项必须在 data-detail 之前判：按钮在卡片里，先撞上卡片就变成"打开抽屉"了
  const an = e.target.closest('[data-answer]');
  if (an) {
    if (viewingEpoch !== null) { showToast('只读历史对话模式，不可回答或操作任务', 'err'); return; }
    const btn = an;
    const others = [...btn.closest('.card-opts')?.querySelectorAll('.card-opt') ?? []];
    others.forEach(b => { b.disabled = true; });
    btn.classList.add('picked');
    void (async () => {
      try {
        const r = await fetch('/concierge/answer', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: btn.dataset.answer, attentionId: btn.dataset.attention, label: btn.dataset.label,
            channelId: chId, epoch: viewingEpoch ?? currentEpoch() }) });
        const d = await r.json();
        if (d.error) { showToast(d.error, 'err'); others.forEach(b => { b.disabled = false; }); btn.classList.remove('picked'); return }
        sig = ''; await load(true);
      } catch (err) { showToast(err.message, 'err'); others.forEach(b => { b.disabled = false; }); btn.classList.remove('picked'); }
    })();
    return;
  }
  const d = e.target.closest('[data-detail]'); if (d) { openDrawer(d.dataset.detail); return; }
  const rp = e.target.closest('[data-reply]'); if (rp) { if (viewingEpoch !== null) { showToast('只读历史对话模式，不可追问', 'err'); return; } setReply(rp.dataset.reply); return; }
  const st = e.target.closest('[data-stop]');
  if (st) {
    if (viewingEpoch !== null) { showToast('只读历史对话模式，不可停止任务', 'err'); return; }
    if (!await openModal({ title: "停止任务", danger: true, okText: "停止", message: "已经做的改动会保留。" })) return;
    void (async () => {
      try {
        const r = await fetch('/concierge/stop', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: st.dataset.stop }) });
        const d = await r.json();
        if (d.error) showToast(d.error, 'err'); else { sig = ''; await load(true); }
      } catch (e) { showToast(e.message, 'err'); }
    })();
    return;
  }
  const c = e.target.closest('.card[data-ticket]'); if (c) { openDrawer(c.dataset.ticket); return; }
  const g = e.target.closest('[data-goto]');
  if (g) { stream.querySelector(`.card[data-ticket="${cssEsc(g.dataset.goto)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
});
$('lanesFilter').addEventListener('click', e => {
  const btn = e.target.closest('.lf');
  if (!btn) return;
  lanesWindow = btn.dataset.win || 'all';
  for (const el of document.querySelectorAll('#lanesFilter .lf')) el.classList.toggle('on', el === btn);
  renderLanes();
});
lanes.addEventListener('click', e => {
  const more = e.target.closest('[data-more]');
  if (more) { lanesHumanOpen = true; renderLanes(); return; }
  const d = e.target.closest('[data-detail]'); if (d) openDrawer(d.dataset.detail);
});
// toggle 不冒泡，只能在捕获阶段听：记住"已结束"这一组被你展开过没有
lanes.addEventListener('toggle', e => {
  const box = e.target;
  if (box?.dataset?.g === 'done') lanesDoneOpen = box.open;
}, true);
$('drawerClose').addEventListener('click', () => setDrawerOpen(false));
// 全屏 / 退出全屏：Esc 先退全屏，再退抽屉
const setDrawerWide = (on) => {
  drawer.classList.toggle('wide', on);
  document.body.classList.toggle('drawer-wide', on);
};
$('drawerWide').addEventListener('click', () => setDrawerWide(!drawer.classList.contains('wide')));
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  // Same order a person expects: the overlay on top closes first, then fullscreen, then the drawer.
  escapeOverlay();
});

drawer.addEventListener('click', async e => {
  const kbTicketBtn = e.target.closest('[data-kb-ticket]');
  if (kbTicketBtn) {
    const t = ticketOf(kbTicketBtn.dataset.kbTicket);
    if (t) {
      const sum = typeof t.summary === 'object' ? (t.summary?.body || t.summary?.head || '') : String(t.summary || '');
      const stepLines = (t.steps ?? []).slice(-6).map(s => `- ${STEP[s.kind] ?? s.kind}：${s.text}`).join('\n');
      const body = [sum ? `## 任务结论\n${sum}` : '', stepLines ? `## 关键过程\n${stepLines}` : ''].filter(Boolean).join('\n\n') || t.title;
      openKbSaveModal({
        title: t.title,
        summary: (typeof t.summary === 'object' ? t.summary?.head : summaryZh(t.summary || '').head) || '',
        content: body,
        sourceKind: 'ticket',
        sourceRef: `ticket:${t.id}`,
        tags: t.stage === 'ended' ? ['已验收'] : ['待跟进'],
      });
    }
    return;
  }
  const an = e.target.closest('[data-answer]');
  if (an) {
    if (viewingEpoch !== null) { showToast('只读历史对话模式，不可回答或操作任务', 'err'); return; }
    const btn = an;
    const others = [...btn.closest('.card-opts')?.querySelectorAll('.card-opt') ?? []];
    others.forEach(b => { b.disabled = true; });
    btn.classList.add('picked');
    try {
      const r = await fetch('/concierge/answer', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket: btn.dataset.answer, attentionId: btn.dataset.attention, label: btn.dataset.label,
          channelId: chId, epoch: viewingEpoch ?? currentEpoch() }) });
      const d = await r.json();
      if (d.error) { showToast(d.error, 'err'); others.forEach(b => { b.disabled = false; }); btn.classList.remove('picked'); return }
      sig = ''; await load(true); openDrawer(btn.dataset.answer);
    } catch (err) { showToast(err.message, 'err'); others.forEach(b => { b.disabled = false; }); btn.classList.remove('picked'); }
    return;
  }
  const fold = e.target.closest('[data-fold]');
  if (fold) {
    const id = fold.dataset.fold;
    const body = fold.closest('.dsec')?.querySelector('.fold-b');
    const open = body && body.style.display !== 'none';
    if (body) body.style.display = open ? 'none' : 'block';
    foldState[id] = !open;
    fold.textContent = fold.textContent.replace(open ? '▾' : '▸', open ? '▸' : '▾');
    return;
  }
  const vbtn = e.target.closest('[data-verify]');
  if (vbtn) {
    if (viewingEpoch !== null) { showToast('只读历史对话模式，不可触发回归检查', 'err'); return; }
    const id = vbtn.dataset.verify;
    const box = document.getElementById('verifyBody');
    if (box) box.innerHTML = '<div class="dnote">正在跑…（类型检查/构建可能要几十秒）</div>';
    vbtn.disabled = true;
    try {
      const r = await fetch('/concierge/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: id }) });
      const d = await r.json();
      if (drawerTicket === id) {
        const liveBox = document.getElementById('verifyBody');
        if (liveBox) liveBox.innerHTML = d.error ? `<span style="color:var(--err)">${esc(d.error)}</span>` : verifyHtml(d.verify);
      }
      sig = ''; void load(true);
    } catch (err) {
      if (drawerTicket === id) {
        const liveBox = document.getElementById('verifyBody');
        if (liveBox) liveBox.innerHTML = `<span style="color:var(--err)">${esc(err.message)}</span>`;
      }
    } finally { if (drawerTicket === id) vbtn.disabled = false; }
    return;
  }
  const openBtn = e.target.closest('[data-open-dir]');
  if (openBtn) {
    const tid = openBtn.dataset.openDir;
    const out = await autoCall('/concierge/open', { ticket: tid });
    if (out?.error) showToast(out.error, 'err');
    else showToast('已打开目录', 'ok');
    return;
  }
  const btn = e.target.closest('[data-integrate]');
  if (!btn) return;
  if (viewingEpoch !== null) { showToast('只读历史对话模式，不可合并或清理临时副本', 'err'); return; }
  const action = btn.dataset.integrate;
  const ticket = btn.dataset.ticketId;
  if (action === 'pr') {
    const note0 = document.getElementById('integrateNote');
    if (!await openModal({ title: "推送并提 PR", okText: "推送并提 PR", message: "把这批改动推到远端并开 PR？只推任务分支，不会碰主分支。" })) return;
    if (drawerTicket !== ticket) return;
    if (note0) note0.textContent = '推送并提 PR…';
    try {
      const r = await fetch('/concierge/pr', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket }),
      });
      const d = await r.json();
      if (drawerTicket === ticket) {
        const liveNote = document.getElementById('integrateNote');
        if (liveNote) liveNote.innerHTML = d.error
          ? '<span style="color:var(--err)">' + esc(d.error) + '</span>'
          : '<span style="color:var(--brand)">已提 PR：' + (d.url ? '<a href="' + esc(d.url) + '" target="_blank" rel="noreferrer">' + esc(d.url) + '</a>' : '完成') + '</span>';
      }
    } catch (err) {
      if (drawerTicket === ticket) {
        const liveNote = document.getElementById('integrateNote');
        if (liveNote) liveNote.innerHTML = '<span style="color:var(--err)">' + esc(err.message) + '</span>';
      }
    }
    return;
  }
  const label = { merge: '仅本地合并到主分支', 'merge-push': '合并并推送到远端', discard: '丢弃所有未提交改动', clean: '清理临时副本（保留分支）' }[action];
  const record = ticketOf(ticket)?.verify;
  const failed = record && !record.ok;
  if (!await openModal({ title: "确认验收操作", danger: action === "discard", okText: label, message: "任务：" + (ticketOf(ticket)?.title ?? ticket).slice(0, 60) })) return;
  let force = false;
  if (failed && (action === 'merge' || action === 'merge-push')) {
    if (!await openModal({ title: "回归检查未通过", danger: true, okText: action === 'merge-push' ? "仍要合并并推送" : "仍要合并", message: record.note + "\n\n确定要带着问题强行" + (action === 'merge-push' ? '合并并推送到远端' : '合并到主分支') + "？" })) return;
    force = true;
  }
  if (drawerTicket !== ticket) return;
  const note = document.getElementById('integrateNote');
  if (note) note.textContent = '执行中…';
  try {
    const r = await fetch('/concierge/worktrees', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket, action, ...force ? { force: true } : {} }),
    });
    const d = await r.json();
    const okText = d.merged ? `已合并分支 ${d.branch || ''} 到 ${d.into || '主分支'}${d.pushed ? ' 并推送至远端' : ''}`
      : d.discarded ? `已丢弃分支 ${d.branch || ''} 的未提交改动`
        : d.cleaned ? `已清理临时副本（分支 ${d.branch || ''} 已保留）`
          : '操作已完成';
    if (drawerTicket === ticket) {
      const liveNote = document.getElementById('integrateNote');
      if (liveNote) liveNote.innerHTML = d.error
        ? '<span style="color:var(--err)">' + esc(d.error) + '</span>'
        : '<span style="color:var(--ok)">✓ ' + esc(okText) + '</span>';
    }
    if (!d.error) { showToast(okText, 'ok'); setTimeout(() => { if (drawerTicket === ticket) void loadDiff(ticket); }, 800); }
  } catch (err) {
    if (drawerTicket === ticket) {
      const liveNote = document.getElementById('integrateNote');
      if (liveNote) liveNote.innerHTML = '<span style="color:var(--err)">' + esc(err.message) + '</span>';
    }
  }
});
// ── 自绘对话框（替代 native confirm/prompt）──
let modalResolve = null;
function openModal({ title, message = "", fields = [], okText = "确定", cancelText = "取消", danger = false }) {
  if (modalResolve) { const prev = modalResolve; modalResolve = null; prev(null); }
  return new Promise(resolve => {
    modalResolve = resolve;
    const mask = document.getElementById("modalMask");
    document.getElementById("modalTitle").textContent = title;
    const msg = document.getElementById("modalMsg");
    msg.textContent = message; msg.style.display = message ? "block" : "none";
    document.getElementById("modalFields").innerHTML = fields.map((f, i) =>
      '<label class="modal-field"><span>' + esc(f.label) + "</span>" + (f.type === "select"
        ? '<select id="mf' + i + '">' + (f.options || []).map(o =>
            '<option value="' + esc(o.value) + '"' + (String(o.value) === String(f.value ?? "") ? ' selected' : '') + '>' + esc(o.label) + '</option>').join('') + '</select>'
        : f.multiline
          ? '<textarea id="mf' + i + '" rows="' + (f.rows || 6) + '" placeholder="' + esc(f.placeholder || "") + '">' + esc(f.value || "") + "</textarea>"
          : '<input id="mf' + i + '" type="text" value="' + esc(f.value || "") + '" placeholder="' + esc(f.placeholder || "") + '">') +
      "</label>").join("");
    const ok = document.getElementById("modalOk");
    ok.textContent = okText;
    ok.classList.toggle("primary", !danger);
    ok.style.background = danger ? "var(--err)" : "";
    ok.style.borderColor = danger ? "var(--err)" : "";
    ok.style.color = danger ? "#fff" : "";
    document.getElementById("modalCancel").textContent = cancelText;
    mask.classList.add("on");
    setTimeout(() => {
      const first = document.getElementById("modalFields").querySelector("input, textarea, select");
      if (first) { first.focus(); if (first.tagName === "INPUT") first.select(); } else { ok.focus(); }
    }, 40);
  });
}
function closeModal(result) {
  const mask = document.getElementById("modalMask");
  if (mask) mask.classList.remove("on");
  const r = modalResolve; modalResolve = null; if (r) r(result);
}
if (document.getElementById("modalOk")) document.getElementById("modalOk").addEventListener("click", () => {
  const inputs = [...document.getElementById("modalFields").querySelectorAll("input, textarea, select")];
  closeModal(inputs.length ? Object.fromEntries(inputs.map((el, i) => ["f" + i, el.value.trim()])) : true);
});
document.getElementById("modalCancel").addEventListener("click", () => closeModal(null));
document.getElementById("modalMask").addEventListener("click", e => {
  if (e.target === document.getElementById("modalMask")) closeModal(null);
});
document.addEventListener("keydown", e => {
  const mask = document.getElementById("modalMask");
  if (!mask || !mask.classList.contains("on")) return;
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Escape") { e.stopImmediatePropagation(); closeModal(null); }
  // Only submit modal when Enter originates inside `#modalMask` itself (never from an input outside or behind it).
  if (e.key === "Enter" && e.target && mask.contains(e.target) && e.target.tagName === "INPUT") { e.preventDefault(); document.getElementById("modalOk").click(); }
}, true);

// ── 产出文档一键预览 / 系统打开 / 定位所在目录 + 空状态示范卡 + 查看改动/一键撤回 ──
async function rollbackTicketWithPreview(ticketId) {
  if (!ticketId) return;
  const plan = await autoCall('/concierge/rollback', { ticket: ticketId, dryRun: true });
  if (plan === undefined) return;
  if (plan?.error) { showToast(plan.error, 'err'); return; }
  const lines = [];
  if (plan.git) {
    lines.push('将撤销该任务在独立副本中的全部未合并代码改动（不会影响主分支原文件）。');
    if (plan.commitsCount) lines.push(`• 丢弃提交：${plan.commitsCount} 个`);
    if (plan.restored?.length) lines.push(`• 还原改动文件：${plan.restored.slice(0, 6).join('、')}${plan.restored.length > 6 ? ' 等' : ''}`);
  } else {
    if (plan.restored?.length) lines.push(`• 还原已修改文件（${plan.restored.length}）：${plan.restored.slice(0, 6).join('、')}${plan.restored.length > 6 ? ' 等' : ''}`);
    if (plan.deleted?.length) lines.push(`• 删除新建文件（${plan.deleted.length}）：${plan.deleted.slice(0, 6).join('、')}${plan.deleted.length > 6 ? ' 等' : ''}`);
    if (plan.skipped?.length) lines.push(`• 安全跳过（${plan.skipped.length}）：${plan.skipped.map(s => `${s.path}（${s.reason}）`).join('；')}`);
  }
  const ok = await openModal({
    title: '确认一键撤回本次改动？',
    message: lines.join('\n') || '将撤回本次任务产生的文件改动。',
    okText: '确认撤回',
    danger: true,
  });
  if (!ok) return;
  const res = await autoCall('/concierge/rollback', { ticket: ticketId });
  if (res === undefined) return;
  if (res?.error) { showToast(res.error, 'err'); return; }
  const cnt = (res.restored?.length || 0) + (res.deleted?.length || 0);
  showToast(cnt ? `已安全撤回 ${cnt} 个文件的改动` : '已撤回本次改动', 'ok');
  if (drawerTicket === ticketId) void loadDiff(ticketId);
  void load(true);
}

document.addEventListener('click', async e => {
  const diffBtn = e.target.closest?.('[data-view-diff]');
  if (diffBtn) {
    e.preventDefault();
    e.stopPropagation();
    const tid = diffBtn.dataset.viewDiff || '';
    if (tid && typeof openDrawer === 'function') openDrawer(tid, { focusDiff: true });
    return;
  }
  const rbBtn = e.target.closest?.('[data-rollback-ticket]');
  if (rbBtn) {
    e.preventDefault();
    e.stopPropagation();
    const tid = rbBtn.dataset.rollbackTicket || '';
    if (tid) await rollbackTicketWithPreview(tid);
    return;
  }
  const starter = e.target.closest?.('[data-starter-prompt]');
  if (starter) {
    e.preventDefault();
    const prompt = starter.dataset.starterPrompt || '';
    if (prompt && typeof input !== 'undefined' && input) {
      input.value = prompt;
      input.dispatchEvent(new Event('input'));
      input.focus();
      input.setSelectionRange(prompt.length, prompt.length);
    }
    return;
  }
  const prevBtn = e.target.closest?.('[data-doc-preview]');
  if (prevBtn) {
    e.preventDefault();
    const docPath = prevBtn.dataset.docPreview || '';
    const tkId = prevBtn.dataset.docTicket || '';
    if (docPath && typeof openFileInCanvas === 'function') {
      await openFileInCanvas(docPath, { ticketId: tkId, workspaceId: wsId || '' });
    }
    return;
  }
  const openDocBtn = e.target.closest?.('[data-doc-open], [data-doc-reveal]');
  if (openDocBtn) {
    e.preventDefault();
    const reveal = Boolean(openDocBtn.dataset.docReveal);
    const docPath = openDocBtn.dataset.docReveal || openDocBtn.dataset.docOpen || '';
    const tkId = openDocBtn.dataset.docTicket || '';
    if (!docPath) return;
    const out = await autoCall('/concierge/open', {
      path: docPath,
      workspaceId: wsId || '',
      ...(tkId ? { ticket: tkId } : {}),
      reveal,
    });
    if (out?.error) showToast(out.error, 'err');
    else showToast(reveal ? '已在文件夹中定位文件' : '已用系统默认程序打开', 'ok');
  }
});
