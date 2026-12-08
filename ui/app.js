import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const ASSETS = window.__WHALE_ASSETS__ || {};

const QUOTES = [
  '盯着额度呢，别摸鱼啦～',
  'QQ 弹弹！5h 额度还够用吗？',
  '点我一下刷新最新额度哦 ✨',
  '拖我去左边会转身给你看！',
  '记得留意周额度余额呀～',
];

const state = {
  snapshot: null,
  settings: {
    scale: 1.0,
    soundOn: true,
    soundSet: 'duck',
    volume: 0.75,
    snapEnabled: true,
    flipOnLeft: true,
    pos: { side: 'right', x: null, y: null },
    selectedPool: 'auto',
    weeklyCapWindows: 7,
    bubbleOpen: true,
  },
  bubbleMode: 'closed', // 'closed' | 'quota' | 'quote'
  quoteIdx: 0,
  autoCollapseTimer: null,
  lastFiveHStr: '',
  lastWeeklyStr: '',
  dragging: false,
  dragMoved: false,
  pressed: false,
  refreshing: false,
};

// DOM refs
const $ = (id) => document.getElementById(id);
const elStage = $('stage');
const elRoot = $('whaleRoot');
const elBody = $('whaleBody');
const elPop = $('whalePop');
const elBubbleContent = $('bubbleContent');
const elWhaleImg = $('whaleImg');
const elPoolTabs = $('poolTabs');
const elStatusDot = $('statusDot');
const elStatusText = $('statusText');
const elBtnRefresh = $('btnRefresh');
const elBtnSound = $('btnSound');
const elBtnMenu = $('btnMenu');
const elDrawer = $('drawer');
const elBtnCloseDrawer = $('btnCloseDrawer');
const elCardWeekly = $('cardWeekly');
const elToast = $('toast');

// Settings inputs
const elInpScale = $('inpScale');
const elLblScale = $('lblScale');
const elChkSnap = $('chkSnap');
const elChkFlip = $('chkFlip');
const elSelSound = $('selSound');
const elInpVol = $('inpVol');
const elLblVol = $('lblVol');
const elInpCalPct = $('inpCalPct');
const elInpCapWin = $('inpCapWin');
const elBtnApplyCal = $('btnApplyCal');
const elBtnResetLedger = $('btnResetLedger');

// Set whale image
if (ASSETS.whalePng) {
  elWhaleImg.src = ASSETS.whalePng;
}

// ===== Web Audio (zero-latency pre-decoded) =====
let audioCtx = null;
const audioBuffers = {};

function getAudioCtx() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) audioCtx = new AC({ latencyHint: 'interactive' });
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function dataUriToArrayBuffer(uri) {
  const idx = uri.indexOf(',');
  const b64 = idx >= 0 ? uri.slice(idx + 1) : uri;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

async function warmAudio() {
  const ctx = getAudioCtx();
  if (!ctx) return;
  for (const key of ['ya1', 'ya2', 'd1', 'd2']) {
    if (audioBuffers[key] || !ASSETS[key]) continue;
    try {
      const ab = dataUriToArrayBuffer(ASSETS[key]);
      audioBuffers[key] = await ctx.decodeAudioData(ab);
    } catch {}
  }
}

function playSound(phase) {
  if (!state.settings.soundOn) return;
  const ctx = getAudioCtx();
  if (!ctx) return;
  const key =
    state.settings.soundSet === 's1'
      ? phase === 'down' ? 'd1' : 'd2'
      : phase === 'down' ? 'ya1' : 'ya2';
  const buf = audioBuffers[key];
  if (!buf) {
    warmAudio();
    return;
  }
  try {
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const gain = ctx.createGain();
    gain.gain.value = Math.max(0, Math.min(1, state.settings.volume));
    src.connect(gain);
    gain.connect(ctx.destination);
    src.start(0);
  } catch {}
}

// ===== Toast =====
let toastTimer = null;
function showToast(msg) {
  elToast.textContent = msg;
  elToast.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => elToast.classList.remove('show'), 2200);
}

// ===== Rolling Odometer Digits =====
function renderRollingNumber(container, text) {
  const prev = container.dataset.rollText || '';
  if (prev === text && container.children.length > 0) return;

  const chars = Array.from(text);
  const prevChars = Array.from(prev);
  const canReuse = prevChars.length === chars.length && container.children.length === chars.length;

  if (!canReuse) {
    container.innerHTML = '';
    container.classList.add('roll-num');
    chars.forEach((ch) => {
      if (ch >= '0' && ch <= '9') {
        const slot = document.createElement('span');
        slot.className = 'roll-slot';
        const col = document.createElement('span');
        col.className = 'roll-col';
        for (let d = 0; d <= 9; d++) {
          const s = document.createElement('span');
          s.textContent = String(d);
          col.appendChild(s);
        }
        col.style.transform = `translateY(-${Number(ch) * 1.08}em)`;
        slot.appendChild(col);
        container.appendChild(slot);
      } else {
        const s = document.createElement('span');
        s.className = 'roll-char';
        s.textContent = ch;
        container.appendChild(s);
      }
    });
  } else {
    chars.forEach((ch, idx) => {
      const node = container.children[idx];
      if (ch >= '0' && ch <= '9' && node.classList.contains('roll-slot')) {
        const col = node.firstElementChild;
        if (col) col.style.transform = `translateY(-${Number(ch) * 1.08}em)`;
      } else if (node.textContent !== ch) {
        node.textContent = ch;
      }
    });
  }
  container.dataset.rollText = text;
}

// ===== Time Formatting =====
function formatCountdown(resetTimeIso) {
  if (!resetTimeIso) return { text: '--:--:--', clock: '未知重置时间' };
  const target = Date.parse(resetTimeIso);
  if (!Number.isFinite(target)) return { text: '--:--:--', clock: '未知重置时间' };
  const diff = target - Date.now();
  const d = new Date(target);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const isToday = d.toDateString() === new Date().toDateString();
  const clock = isToday ? `${hh}:${mm} 重置` : `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm} 重置`;

  if (diff <= 0) return { text: '即将重置', clock };
  const totalSec = Math.floor(diff / 1000);
  const days = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (days > 0) return { text: `${days}d ${h}h ${m}m`, clock };
  const pad = (n) => String(n).padStart(2, '0');
  return { text: `${h}h ${pad(m)}m ${pad(s)}s`, clock };
}

// ===== Positioning, Snapping & Flip =====
function applyWhalePosition() {
  const rect = elStage.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const baseSize = Math.min(240, Math.max(150, Math.min(rect.width, rect.height) * 0.72));
  const scaled = Math.round(baseSize * state.settings.scale);
  elRoot.style.setProperty('--whale-base', `${scaled}px`);

  const maxX = Math.max(4, rect.width - scaled - 4);
  const maxY = Math.max(4, rect.height - scaled - 4);

  let x = state.settings.pos?.x;
  let y = state.settings.pos?.y;
  const side = state.settings.pos?.side || 'right';

  if (x == null || !Number.isFinite(x)) {
    x = side === 'left' ? 8 : Math.max(8, rect.width - scaled - 8);
  }
  if (y == null || !Number.isFinite(y)) {
    y = Math.max(8, rect.height - scaled - 8);
  }

  x = Math.max(4, Math.min(maxX, x));
  y = Math.max(4, Math.min(maxY, y));

  elRoot.style.left = `${x}px`;
  elRoot.style.top = `${y}px`;

  const shouldFlip = Boolean(state.settings.flipOnLeft) && side === 'left';
  elRoot.classList.toggle('is-left', shouldFlip);
}

function armAutoCollapse() {
  if (state.autoCollapseTimer) {
    clearTimeout(state.autoCollapseTimer);
    state.autoCollapseTimer = null;
  }
  if (state.bubbleMode === 'closed') return;
  state.autoCollapseTimer = setTimeout(() => {
    state.autoCollapseTimer = null;
    setBubbleMode('closed');
  }, 10000);
}

function setBubbleMode(next) {
  state.bubbleMode = next;
  elPop.classList.toggle('is-open', next !== 'closed');
  if (next === 'closed') {
    if (state.autoCollapseTimer) { clearTimeout(state.autoCollapseTimer); state.autoCollapseTimer = null; }
  } else {
    renderBubble();
    armAutoCollapse();
  }
}

// ===== Render Snapshot =====
function renderBubble() {
  if (state.bubbleMode === 'closed') return;
  const snap = state.snapshot;
  const pool = snap?.activePool;
  const weekly = snap?.weekly;

  if (state.bubbleMode === 'quote') {
    const q = QUOTES[state.quoteIdx % QUOTES.length];
    elBubbleContent.innerHTML = `<div class="b-quote">${q}</div>`;
    return;
  }

  if (state.bubbleMode === 'gif' && ASSETS.whalePng) {
    elBubbleContent.innerHTML = `<img class="b-gif" src="${ASSETS.whalePng}" alt="rua" /><div class="b-weekly">rua 一把～ ✨</div>`;
    return;
  }

  // Quota mode — ensure DOM structure exists
  if (!$('bFiveH')) {
    elBubbleContent.innerHTML = `
      <div class="b-label" id="bLabel">5h 剩余额度</div>
      <div class="b-main" id="bFiveH">--.-%</div>
      <div class="b-reset" id="bReset">重置 --:--:--</div>
      <div class="b-weekly" id="bWeekly">周余 --.-%</div>
    `;
  }

  const fiveHVal = pool?.remainingPct;
  const fiveHText = typeof fiveHVal === 'number' ? `${fiveHVal.toFixed(1)}%` : '--.-%';
  const bFiveH = $('bFiveH');
  bFiveH.classList.remove('warn', 'danger');
  if (typeof fiveHVal === 'number') {
    if (fiveHVal < 20) bFiveH.classList.add('danger');
    else if (fiveHVal < 50) bFiveH.classList.add('warn');
  }
  renderRollingNumber(bFiveH, fiveHText);

  const cd = formatCountdown(pool?.resetTime);
  $('bReset').textContent = `重置 ${cd.text}`;

  const weekVal = weekly?.remainingPct;
  const weekText = typeof weekVal === 'number' ? `周余 ${weekVal.toFixed(1)}%` : '周余 --.-%';
  $('bWeekly').textContent = weekText;
}

function renderMetricsBar() {
  const snap = state.snapshot;
  const pool = snap?.activePool;
  const weekly = snap?.weekly;

  const fiveHVal = pool?.remainingPct;
  const mFiveH = $('mFiveH');
  renderRollingNumber(mFiveH, typeof fiveHVal === 'number' ? `${fiveHVal.toFixed(1)}%` : '--.-%');
  $('mPoolTag').textContent = pool?.name || 'Auto';

  const mFiveBar = $('mFiveBar');
  const pct5 = typeof fiveHVal === 'number' ? Math.max(0, Math.min(100, fiveHVal)) : 0;
  mFiveBar.style.width = `${pct5}%`;
  mFiveBar.classList.toggle('warn', pct5 >= 20 && pct5 < 50);
  mFiveBar.classList.toggle('danger', pct5 < 20);

  const cd = formatCountdown(pool?.resetTime);
  $('mResetCountdown').textContent = cd.text;
  $('mResetClock').textContent = cd.clock;

  const weekVal = weekly?.remainingPct;
  renderRollingNumber($('mWeekly'), typeof weekVal === 'number' ? `${weekVal.toFixed(1)}%` : '--.-%');
  const tagText =
    weekly?.source === 'api' || weekly?.source === 'api_cooldown'
      ? '实测'
      : weekly?.source === 'calibrated'
        ? '已校准'
        : '估算';
  $('mWeekTag').textContent = tagText;

  const mWeekBar = $('mWeekBar');
  const pctW = typeof weekVal === 'number' ? Math.max(0, Math.min(100, weekVal)) : 0;
  mWeekBar.style.width = `${pctW}%`;
  mWeekBar.classList.toggle('warn', pctW >= 20 && pctW < 50);
  mWeekBar.classList.toggle('danger', pctW < 20);

  const tm = snap?.tokenMetrics;
  if (tm) {
    $('tCache').innerHTML = `${tm.badge || '🟢'} 缓存命中 <strong>${Number(tm.cacheHitRate || 0).toFixed(1)}%</strong> (累计 ${Number(tm.sessionCacheHitRate || 0).toFixed(1)}%)`;
    $('tTotal').innerHTML = `累计 <strong>${tm.totalTokensText || '0'} tok</strong>`;
    $('tTurns').innerHTML = `<strong>${tm.turns} 轮 ${tm.steps} 步</strong>`;
  }
}

function renderPoolTabs() {
  const pools = state.snapshot?.pools || [];
  const selected = state.settings.selectedPool || 'auto';
  elPoolTabs.innerHTML = '';

  const autoBtn = document.createElement('button');
  autoBtn.className = `pool-pill ${selected === 'auto' ? 'active' : ''}`;
  autoBtn.textContent = '自动';
  autoBtn.onclick = () => selectPool('auto');
  elPoolTabs.appendChild(autoBtn);

  for (const p of pools) {
    const btn = document.createElement('button');
    btn.className = `pool-pill ${selected === p.id ? 'active' : ''}`;
    const pct = typeof p.remainingPct === 'number' ? ` ${p.remainingPct.toFixed(0)}%` : '';
    btn.textContent = `${p.name}${pct}`;
    btn.onclick = () => selectPool(p.id);
    elPoolTabs.appendChild(btn);
  }
}

function renderStatus() {
  const snap = state.snapshot;
  if (!snap) return;
  elStatusDot.classList.remove('stale', 'err');
  if (!snap.ok) {
    elStatusDot.classList.add('err');
    elStatusText.textContent = `未连接本地服务 (${snap.error || '离线'})`;
  } else if (snap.stale) {
    elStatusDot.classList.add('stale');
    elStatusText.textContent = `沿用最近缓存 · ${snap.account?.planName || ''}`;
  } else {
    const t = new Date(snap.fetchedAt || Date.now());
    const hh = String(t.getHours()).padStart(2, '0');
    const mm = String(t.getMinutes()).padStart(2, '0');
    elStatusText.textContent = `${snap.account?.planName || 'Antigravity'} · ${hh}:${mm} 更新`;
  }
}

function syncSettingsControls() {
  elInpScale.value = String(state.settings.scale);
  elLblScale.textContent = `${Math.round(state.settings.scale * 100)}%`;
  elChkSnap.checked = Boolean(state.settings.snapEnabled);
  elChkFlip.checked = Boolean(state.settings.flipOnLeft);
  elSelSound.value = state.settings.soundSet || 'duck';
  elInpVol.value = String(state.settings.volume);
  elLblVol.textContent = `${Math.round(state.settings.volume * 100)}%`;
  elBtnSound.textContent = state.settings.soundOn ? '🔊' : '🔇';
  elInpCapWin.value = String(state.settings.weeklyCapWindows || 7);
}

function applySnapshot(snap) {
  if (!snap) return;
  state.snapshot = snap;
  if (snap.settings) {
    state.settings = { ...state.settings, ...snap.settings };
    if (snap.settings.pos) {
      state.settings.pos = { ...state.settings.pos, ...snap.settings.pos };
    }
  }
  syncSettingsControls();
  renderStatus();
  renderPoolTabs();
  renderBubble();
  renderMetricsBar();
  applyWhalePosition();
}

// ===== MCP App Bridge =====
const app = new App({ name: 'antigravity-whale-widget', version: '1.0.0' }, {});

app.ontoolinput = () => {
  elStatusText.textContent = '正在读取 Antigravity 额度…';
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applySnapshot(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function persistSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  if (patch.pos) state.settings.pos = { ...state.settings.pos, ...patch.pos };
  try {
    const res = await app.callServerTool({
      name: 'save_whale_settings',
      arguments: patch,
    });
    if (res?.structuredContent) applySnapshot(res.structuredContent);
  } catch {}
}

async function refreshQuota(manual = false) {
  if (state.refreshing) return;
  state.refreshing = true;
  elBtnRefresh.classList.add('spinning');
  try {
    const res = await app.callServerTool({
      name: 'get_quota_status',
      arguments: {},
    });
    if (res?.structuredContent) {
      applySnapshot(res.structuredContent);
      if (manual) showToast('已刷新最新额度 ✨');
    }
  } catch {
    if (manual) showToast('刷新失败，已沿用上次数据');
  } finally {
    state.refreshing = false;
    elBtnRefresh.classList.remove('spinning');
  }
}

async function selectPool(poolId) {
  state.settings.selectedPool = poolId;
  await persistSettings({ selectedPool: poolId });
}

// ===== Drag, Snap, Flip & Q-Bounce Interaction =====
let dragStartX = 0;
let dragStartY = 0;
let startLeft = 0;
let startTop = 0;

elWhaleImg.addEventListener('pointerdown', (e) => {
  if (e.button === 2) return;
  e.preventDefault();
  warmAudio();
  playSound('down');

  state.pressed = true;
  state.dragging = true;
  state.dragMoved = false;
  elBody.classList.add('is-pressed');
  elRoot.classList.add('is-dragging');

  const stageRect = elStage.getBoundingClientRect();
  const rootRect = elRoot.getBoundingClientRect();
  dragStartX = e.clientX;
  dragStartY = e.clientY;
  startLeft = rootRect.left - stageRect.left;
  startTop = rootRect.top - stageRect.top;

  try { elWhaleImg.setPointerCapture(e.pointerId); } catch {}
});

elWhaleImg.addEventListener('pointermove', (e) => {
  if (!state.dragging) return;
  const dx = e.clientX - dragStartX;
  const dy = e.clientY - dragStartY;
  if (!state.dragMoved && Math.hypot(dx, dy) > 5) {
    state.dragMoved = true;
  }
  if (!state.dragMoved) return;

  const stageRect = elStage.getBoundingClientRect();
  const w = elRoot.offsetWidth;
  const h = elRoot.offsetHeight;
  const nx = Math.max(4, Math.min(stageRect.width - w - 4, startLeft + dx));
  const ny = Math.max(4, Math.min(stageRect.height - h - 4, startTop + dy));
  elRoot.style.left = `${nx}px`;
  elRoot.style.top = `${ny}px`;
});

function finishPointer(e) {
  if (!state.dragging) return;
  state.dragging = false;
  if (state.pressed) {
    state.pressed = false;
    elBody.classList.remove('is-pressed');
    playSound('up');
  }
  elRoot.classList.remove('is-dragging');
  try { elWhaleImg.releasePointerCapture(e.pointerId); } catch {}

  if (state.dragMoved) {
    const stageRect = elStage.getBoundingClientRect();
    const w = elRoot.offsetWidth;
    const h = elRoot.offsetHeight;
    let curLeft = parseFloat(elRoot.style.left) || 0;
    let curTop = parseFloat(elRoot.style.top) || 0;
    const centerX = curLeft + w / 2;
    let side = centerX < stageRect.width / 2 ? 'left' : 'right';

    if (state.settings.snapEnabled) {
      curLeft = side === 'left' ? 8 : Math.max(8, stageRect.width - w - 8);
      if (curTop > stageRect.height - h - 28) {
        curTop = Math.max(8, stageRect.height - h - 8);
      } else if (curTop < 24) {
        curTop = 8;
      }
    } else {
      side = centerX < stageRect.width / 2 ? 'left' : 'right';
    }

    const pos = { side, x: Math.round(curLeft), y: Math.round(curTop) };
    state.settings.pos = pos;
    applyWhalePosition();
    persistSettings({ pos });
  } else {
    // Original click sequence: closed -> 1st click: quota -> 2nd click: quote -> 3rd click: collapse
    if (state.bubbleMode === 'closed') {
      setBubbleMode('quota');
      refreshQuota(false);
    } else if (state.bubbleMode === 'quota') {
      state.quoteIdx = (state.quoteIdx + 1) % QUOTES.length;
      setBubbleMode('quote');
    } else {
      setBubbleMode('closed');
    }
  }
}

elWhaleImg.addEventListener('pointerup', finishPointer);
elWhaleImg.addEventListener('pointercancel', finishPointer);

// Right click on whale opens settings drawer
elWhaleImg.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  elDrawer.classList.toggle('open');
});

// Click bubble advances or collapses
elPop.addEventListener('click', () => {
  if (state.bubbleMode === 'quota') {
    state.quoteIdx = (state.quoteIdx + 1) % QUOTES.length;
    setBubbleMode('quote');
  } else if (state.bubbleMode === 'quote') {
    setBubbleMode('closed');
  }
});

// Top bar controls
elBtnRefresh.addEventListener('click', () => refreshQuota(true));
elBtnSound.addEventListener('click', () => {
  const next = !state.settings.soundOn;
  elBtnSound.textContent = next ? '🔊' : '🔇';
  persistSettings({ soundOn: next });
  if (next) { warmAudio(); playSound('down'); }
});
elBtnMenu.addEventListener('click', () => elDrawer.classList.toggle('open'));
elBtnCloseDrawer.addEventListener('click', () => elDrawer.classList.remove('open'));
elCardWeekly.addEventListener('click', () => {
  elDrawer.classList.add('open');
  elInpCalPct.focus();
});

// Settings drawer bindings
elInpScale.addEventListener('input', () => {
  state.settings.scale = Number(elInpScale.value);
  elLblScale.textContent = `${Math.round(state.settings.scale * 100)}%`;
  applyWhalePosition();
});
elInpScale.addEventListener('change', () => persistSettings({ scale: Number(elInpScale.value) }));

elChkSnap.addEventListener('change', () => persistSettings({ snapEnabled: elChkSnap.checked }));
elChkFlip.addEventListener('change', () => {
  state.settings.flipOnLeft = elChkFlip.checked;
  applyWhalePosition();
  persistSettings({ flipOnLeft: elChkFlip.checked });
});

elSelSound.addEventListener('change', () => {
  state.settings.soundSet = elSelSound.value;
  warmAudio();
  playSound('down');
  persistSettings({ soundSet: elSelSound.value });
});

elInpVol.addEventListener('input', () => {
  state.settings.volume = Number(elInpVol.value);
  elLblVol.textContent = `${Math.round(state.settings.volume * 100)}%`;
});
elInpVol.addEventListener('change', () => {
  playSound('down');
  persistSettings({ volume: Number(elInpVol.value) });
});

elBtnApplyCal.addEventListener('click', async () => {
  const args = {};
  const pctStr = elInpCalPct.value.trim();
  if (pctStr !== '') {
    const pct = Number(pctStr);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      showToast('请输入 0–100 的百分比');
      return;
    }
    args.remainingPct = pct;
  }
  const cap = Number(elInpCapWin.value);
  if (Number.isFinite(cap) && cap >= 1 && cap <= 30) {
    args.weeklyCapWindows = cap;
  }
  try {
    const res = await app.callServerTool({ name: 'calibrate_weekly_quota', arguments: args });
    if (res?.structuredContent) applySnapshot(res.structuredContent);
    elInpCalPct.value = '';
    elDrawer.classList.remove('open');
    showToast('周额度校准已保存 ✓');
  } catch {
    showToast('校准失败');
  }
});

elBtnResetLedger.addEventListener('click', async () => {
  try {
    const res = await app.callServerTool({
      name: 'calibrate_weekly_quota',
      arguments: { resetLedger: true },
    });
    if (res?.structuredContent) applySnapshot(res.structuredContent);
    showToast('已重置周额度累计记录');
  } catch {
    showToast('重置失败');
  }
});

// Resize listener
window.addEventListener('resize', () => applyWhalePosition());

// 1-second live countdown ticker
setInterval(() => {
  if (!state.snapshot) return;
  if (state.bubbleMode === 'quota' && $('bReset')) {
    const cd = formatCountdown(state.snapshot.activePool?.resetTime);
    $('bReset').textContent = `重置 ${cd.text}`;
  }
  const cd = formatCountdown(state.snapshot.activePool?.resetTime);
  $('mResetCountdown').textContent = cd.text;
  $('mResetClock').textContent = cd.clock;
}, 1000);

// 60-second auto-poll
setInterval(() => refreshQuota(false), 60000);

// Connect MCP App
(async () => {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    // Fetch immediately if toolresult hasn't arrived yet
    setTimeout(() => {
      if (!state.snapshot) refreshQuota(false);
    }, 350);
  } catch (err) {
    elStatusDot.classList.add('err');
    elStatusText.textContent = 'MCP App 连接失败';
  }
  applyWhalePosition();
})();
