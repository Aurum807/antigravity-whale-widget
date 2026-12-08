const { app, BrowserWindow, ipcMain, screen, Menu, Tray, nativeImage } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity-whale-data');
const CACHE_FILE = path.join(DATA_DIR, 'quota-cache.json');
const LEDGER_FILE = path.join(DATA_DIR, 'weekly-ledger.json');
const STATE_FILE = path.join(DATA_DIR, 'desktop-state.json');
const TOKEN_METRICS_FILE = path.join(DATA_DIR, 'token-metrics.json');

const DEFAULT_DESKTOP_STATE = {
  scale: 1.0,
  soundOn: true,
  soundSet: 'duck',
  volume: 0.75,
  snapEnabled: true,
  flipOnLeft: true,
  selectedPool: 'auto',
  weeklyCapWindows: 7,
  side: 'right',
  x: null,
  y: null,
  autoStartWithAntigravity: true,
  onlyShowInAntigravity: true,
  autoCollapseSec: 10,
};

function parseParentPid(argv) {
  for (const arg of argv || []) {
    if (typeof arg === 'string' && arg.startsWith('--parent-pid=')) {
      const n = Number(arg.slice('--parent-pid='.length));
      if (Number.isInteger(n) && n > 0) return n;
    }
  }
  return null;
}

let parentPid = parseParentPid(process.argv);
let parentDeadSince = null;

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
}
ensureDir(DATA_DIR);

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return structuredClone(fallback);
    return { ...structuredClone(fallback), ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    return structuredClone(fallback);
  }
}

function writeJson(file, data) {
  try {
    ensureDir(path.dirname(file));
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch {}
}

function loadSettings() {
  const s = readJson(STATE_FILE, DEFAULT_DESKTOP_STATE);
  s.scale = Math.max(0.65, Math.min(1.5, Number(s.scale) || 1.0));
  s.volume = Math.max(0, Math.min(1, Number(s.volume ?? 0.75)));
  s.weeklyCapWindows = Math.max(1, Math.min(30, Number(s.weeklyCapWindows) || 7));
  if (typeof s.autoStartWithAntigravity !== 'boolean') s.autoStartWithAntigravity = true;
  if (typeof s.onlyShowInAntigravity !== 'boolean') s.onlyShowInAntigravity = true;
  if (typeof s.autoCollapseSec !== 'number' || !Number.isFinite(s.autoCollapseSec)) s.autoCollapseSec = 10;
  return s;
}

function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch };
  next.scale = Math.max(0.65, Math.min(1.5, Number(next.scale) || 1.0));
  next.volume = Math.max(0, Math.min(1, Number(next.volume ?? 0.75)));
  next.weeklyCapWindows = Math.max(1, Math.min(30, Number(next.weeklyCapWindows) || 7));
  writeJson(STATE_FILE, next);
  return next;
}

function inferFamily(label = '') {
  const s = String(label);
  if (/gemini|orchestrator/i.test(s)) return 'Gemini';
  if (/claude/i.test(s)) return 'Claude';
  if (/gpt|openai|o[134]/i.test(s)) return 'OpenAI';
  return s.split(/[\s(]/)[0] || 'Default';
}

function parsePools(userStatus) {
  const configs = userStatus?.cascadeModelConfigData?.clientModelConfigs;
  if (!Array.isArray(configs) || !configs.length) return [];
  const byId = new Map();
  for (const cfg of configs) {
    const q = cfg?.quotaInfo;
    if (!q) continue;
    const family = inferFamily(cfg.label || cfg.modelId || '');
    const id = family.toLowerCase();
    const rawFrac = typeof q.remainingFraction === 'number' ? q.remainingFraction : null;
    const resetTime = q.resetTime || null;
    const resetMs = resetTime ? Date.parse(resetTime) : NaN;
    const resetExpired = Number.isFinite(resetMs) && Date.now() >= resetMs;
    const frac = resetExpired ? 1.0 : rawFrac;
    const item = {
      id,
      name: family,
      remainingFraction: frac,
      remainingPct: frac !== null ? Math.round(frac * 1000) / 10 : null,
      resetTime: resetExpired ? null : resetTime,
      resetExpired,
      weeklyQuotaApi: cfg.weeklyQuota ?? q.weeklyQuota ?? q.weeklyRemainingFraction ?? null,
    };
    if (!byId.has(id) || (item.remainingFraction ?? 1) < (byId.get(id).remainingFraction ?? 1)) {
      byId.set(id, item);
    }
  }
  return Array.from(byId.values());
}

function loadLedger() {
  const fallback = { lastPools: {}, events: [], calibration: { remainingPct: null, calibratedAt: null, pool: 'all' } };
  const l = readJson(LEDGER_FILE, fallback);
  if (!l.lastPools) l.lastPools = {};
  if (!Array.isArray(l.events)) l.events = [];
  if (!l.calibration) l.calibration = fallback.calibration;
  return l;
}

function sumEvents(events, sinceTs, poolId) {
  let total = 0;
  for (const ev of events) {
    if (ev.ts <= sinceTs) continue;
    if (poolId && ev.pool !== poolId) continue;
    total += Number(ev.deltaFraction) || 0;
  }
  return total;
}

function computeWeekly(pools, activePool, settings) {
  const now = Date.now();
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  const ledger = loadLedger();
  let dirty = false;

  const kept = ledger.events.filter((ev) => ev && typeof ev.ts === 'number' && now - ev.ts <= sevenDaysMs);
  if (kept.length !== ledger.events.length) {
    ledger.events = kept;
    dirty = true;
  }

  for (const p of pools) {
    if (typeof p.remainingFraction !== 'number') continue;
    const prev = ledger.lastPools[p.id];
    if (prev && typeof prev.remainingFraction === 'number') {
      const delta = prev.remainingFraction - p.remainingFraction;
      if (delta > 0.0005 && delta <= 1.0) {
        ledger.events.push({ ts: now, pool: p.id, deltaFraction: Math.round(delta * 100000) / 100000 });
        dirty = true;
      }
    }
    if (!prev || prev.remainingFraction !== p.remainingFraction || prev.resetTime !== p.resetTime) {
      ledger.lastPools[p.id] = { remainingFraction: p.remainingFraction, resetTime: p.resetTime, ts: now };
      dirty = true;
    }
  }
  if (dirty) writeJson(LEDGER_FILE, ledger);

  if (activePool?.weeklyQuotaApi != null) {
    const f = typeof activePool.weeklyQuotaApi === 'number'
      ? activePool.weeklyQuotaApi
      : activePool.weeklyQuotaApi?.remainingFraction;
    if (typeof f === 'number') {
      return { remainingPct: Math.max(0, Math.min(100, Math.round(f * 1000) / 10)), source: 'api' };
    }
  }

  if (activePool?.resetTime) {
    const resetMs = Date.parse(activePool.resetTime);
    if (Number.isFinite(resetMs) && resetMs - now > 6 * 60 * 60 * 1000) {
      return { remainingPct: activePool.remainingPct ?? 0, source: 'api_cooldown' };
    }
  }

  const cap = settings.weeklyCapWindows || 7;
  const cal = ledger.calibration;
  const poolFilter = activePool?.id || null;
  if (cal && typeof cal.remainingPct === 'number' && typeof cal.calibratedAt === 'number' && now - cal.calibratedAt <= sevenDaysMs) {
    const used = sumEvents(ledger.events, cal.calibratedAt, poolFilter);
    const est = Math.max(0, Math.min(100, cal.remainingPct - (used / cap) * 100));
    return { remainingPct: Math.round(est * 10) / 10, source: 'calibrated' };
  }

  const observed = sumEvents(ledger.events, 0, poolFilter);
  const currentConsumed = activePool && typeof activePool.remainingFraction === 'number' ? Math.max(0, 1 - activePool.remainingFraction) : 0;
  const est = Math.max(0, Math.min(100, 100 - (Math.max(observed, currentConsumed) / cap) * 100));
  return { remainingPct: Math.round(est * 10) / 10, source: 'estimated' };
}

function buildSnapshot() {
  const settings = loadSettings();
  let cached = null;
  try {
    if (fs.existsSync(CACHE_FILE)) cached = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch {}
  const us = cached?.userStatus || null;
  const pools = parsePools(us);
  let activePool = null;
  if (pools.length) {
    if (settings.selectedPool && settings.selectedPool !== 'auto') {
      activePool = pools.find((p) => p.id === settings.selectedPool) || null;
    }
    if (!activePool) {
      activePool = pools.reduce((best, cur) =>
        (cur.remainingFraction ?? 1) < (best.remainingFraction ?? 1) ? cur : best
      );
    }
  }
  const weekly = computeWeekly(pools, activePool, settings);
  let tokenMetrics = null;
  try {
    if (fs.existsSync(TOKEN_METRICS_FILE)) {
      tokenMetrics = JSON.parse(fs.readFileSync(TOKEN_METRICS_FILE, 'utf8'));
    }
  } catch {}
  return {
    ok: Boolean(us),
    fetchedAt: cached?.fetchedAt || null,
    planName: us?.userTier?.name || us?.planStatus?.planInfo?.planName || 'Antigravity',
    activePool,
    pools,
    weekly,
    tokenMetrics,
    settings,
  };
}

function toDataUri(relPath, mime) {
  const full = path.join(PLUGIN_ROOT, relPath);
  if (!fs.existsSync(full)) return '';
  return `data:${mime};base64,${fs.readFileSync(full).toString('base64')}`;
}

function getAssets() {
  return {
    characterPng: toDataUri('assets/character.png', 'image/png') || toDataUri('assets/DSniang1.png', 'image/png'),
    ya1: toDataUri('assets/Ya1.mp3', 'audio/mpeg'),
    ya2: toDataUri('assets/Ya2.mp3', 'audio/mpeg'),
    d1: toDataUri('assets/D1.mp3', 'audio/mpeg'),
    d2: toDataUri('assets/D2.mp3', 'audio/mpeg'),
  };
}

const BASE_WIN = 260;

function winSizeForScale(scale) {
  const s = Math.max(0.65, Math.min(1.5, Number(scale) || 1.0));
  const size = Math.round(BASE_WIN * s);
  return { w: size, h: size };
}

let mainWin = null;
let tray = null;
let fgWatcher = null;
let sawAntigravityWindow = false;
let isDragging = false;
let isContextMenuOpen = false;
let lastSeenTurnEndAt = Date.now();

// Always use setBounds + locked min/max size to avoid Windows DPI inflation on drag!
function applyFixedBounds(x, y, scale) {
  if (!mainWin || mainWin.isDestroyed()) return;
  const { w, h } = winSizeForScale(scale ?? loadSettings().scale);
  mainWin.setMinimumSize(w, h);
  mainWin.setMaximumSize(w, h);
  mainWin.setBounds({ x: Math.round(x), y: Math.round(y), width: w, height: h }, false);
}

function pushSnapshot() {
  if (mainWin && !mainWin.isDestroyed()) {
    const snap = buildSnapshot();
    mainWin.webContents.send('snapshot', snap);
    const turnEndAt = snap.tokenMetrics?.turnEndAt;
    if (typeof turnEndAt === 'number' && turnEndAt > lastSeenTurnEndAt) {
      lastSeenTurnEndAt = turnEndAt;
      mainWin.webContents.send('turn-end-pop', snap.tokenMetrics);
    }
  }
}

function snapAndSavePosition(x, y) {
  if (!mainWin || mainWin.isDestroyed()) return;
  const settings = loadSettings();
  const { w, h } = winSizeForScale(settings.scale);
  const display = screen.getDisplayMatching({ x: Math.round(x), y: Math.round(y), width: w, height: h });
  const wa = display.workArea;

  let nx = Math.max(wa.x, Math.min(wa.x + wa.width - w, Math.round(x)));
  let ny = Math.max(wa.y, Math.min(wa.y + wa.height - h, Math.round(y)));

  const centerX = nx + w / 2;
  const side = centerX < wa.x + wa.width / 2 ? 'left' : 'right';

  if (settings.snapEnabled) {
    nx = side === 'left' ? wa.x + 6 : wa.x + wa.width - w - 6;
    if (ny > wa.y + wa.height - h - 32) {
      ny = wa.y + wa.height - h - 6;
    } else if (ny < wa.y + 24) {
      ny = wa.y + 6;
    }
  }

  applyFixedBounds(nx, ny, settings.scale);
  saveSettings({ side, x: nx, y: ny });
  pushSnapshot();
}

function resetToBottomRight() {
  if (!mainWin || mainWin.isDestroyed()) return;
  const settings = loadSettings();
  const { w, h } = winSizeForScale(settings.scale);
  const wa = screen.getPrimaryDisplay().workArea;
  const nx = wa.x + wa.width - w - 10;
  const ny = wa.y + wa.height - h - 10;
  applyFixedBounds(nx, ny, settings.scale);
  saveSettings({ side: 'right', x: nx, y: ny });
  pushSnapshot();
}

// Lightweight persistent Win32 foreground watcher (0% CPU, emits only on change)
function startForegroundWatcher() {
  if (process.platform !== 'win32' || fgWatcher) return;
  const psScript = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class FgWatch {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int maxCount);
}
"@
$lastKey = ""
while ($true) {
  $h = [FgWatch]::GetForegroundWindow()
  if ($h -ne [IntPtr]::Zero) {
    [uint32]$p = 0
    [void][FgWatch]::GetWindowThreadProcessId($h, [ref]$p)
    $sb = New-Object System.Text.StringBuilder 256
    [void][FgWatch]::GetWindowText($h, $sb, 256)
    $pname = ""
    try { $pname = (Get-Process -Id $p -ErrorAction SilentlyContinue).ProcessName } catch {}
    $key = "$p|$pname|$($sb.ToString())"
    if ($key -ne $lastKey) {
      $lastKey = $key
      [Console]::Out.WriteLine($key)
      [Console]::Out.Flush()
    }
  }
  Start-Sleep -Milliseconds 250
}
`;
  try {
    fgWatcher = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psScript], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let buf = '';
    fgWatcher.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const [pidStr, procName = '', ...titleParts] = line.split('|');
        const fgPid = Number(pidStr);
        const title = titleParts.join('|');
        const isSelf = fgPid === process.pid;
        const isAntigravity = /antigravity/i.test(procName) || /antigravity/i.test(title);
        if (isAntigravity) sawAntigravityWindow = true;

        const settings = loadSettings();
        if (!settings.onlyShowInAntigravity || !mainWin || mainWin.isDestroyed()) continue;
        if (isDragging || isContextMenuOpen) continue;

        if (isAntigravity || isSelf) {
          if (!mainWin.isVisible()) {
            mainWin.showInactive();
            mainWin.setAlwaysOnTop(true, 'screen-saver');
          }
        } else if (sawAntigravityWindow) {
          if (mainWin.isVisible()) mainWin.hide();
        }
      }
    });
    fgWatcher.on('exit', () => { fgWatcher = null; });
  } catch {
    fgWatcher = null;
  }
}

function buildContextMenu() {
  const snap = buildSnapshot();
  const s = snap.settings;
  const poolItems = [
    {
      label: '自动（最低池）',
      type: 'radio',
      checked: s.selectedPool === 'auto',
      click: () => { saveSettings({ selectedPool: 'auto' }); pushSnapshot(); },
    },
    ...snap.pools.map((p) => ({
      label: `${p.name} (${p.remainingPct != null ? p.remainingPct.toFixed(1) + '%' : '--'})`,
      type: 'radio',
      checked: s.selectedPool === p.id,
      click: () => { saveSettings({ selectedPool: p.id }); pushSnapshot(); },
    })),
  ];

  const scalePresets = [0.75, 0.9, 1.0, 1.15, 1.3].map((v) => ({
    label: `${Math.round(v * 100)}%`,
    type: 'radio',
    checked: Math.abs(s.scale - v) < 0.03,
    click: () => {
      const next = saveSettings({ scale: v });
      const { w, h } = winSizeForScale(next.scale);
      if (mainWin && !mainWin.isDestroyed()) {
        const b = mainWin.getBounds();
        const nx = next.side === 'left' ? b.x : b.x + b.width - w;
        const ny = b.y + b.height - h;
        applyFixedBounds(nx, ny, next.scale);
        snapAndSavePosition(nx, ny);
      }
    },
  }));

  return Menu.buildFromTemplate([
    { label: '✨ 刷新额度显示', click: () => pushSnapshot() },
    { label: '📅 校准剩余周额度…', click: () => mainWin?.webContents.send('open-calibrate') },
    { type: 'separator' },
    { label: '模型池', submenu: poolItems },
    { label: '挂件大小', submenu: scalePresets },
    {
      label: '气泡自动折叠',
      submenu: [
        { label: '5 秒后自动折叠', type: 'radio', checked: s.autoCollapseSec === 5, click: () => { saveSettings({ autoCollapseSec: 5 }); pushSnapshot(); } },
        { label: '10 秒后自动折叠（默认）', type: 'radio', checked: s.autoCollapseSec === 10, click: () => { saveSettings({ autoCollapseSec: 10 }); pushSnapshot(); } },
        { label: '20 秒后自动折叠', type: 'radio', checked: s.autoCollapseSec === 20, click: () => { saveSettings({ autoCollapseSec: 20 }); pushSnapshot(); } },
        { label: '不自动折叠', type: 'radio', checked: s.autoCollapseSec === 0, click: () => { saveSettings({ autoCollapseSec: 0 }); pushSnapshot(); } },
      ],
    },
    {
      label: '音效设置',
      submenu: [
        {
          label: '开启按压音效',
          type: 'checkbox',
          checked: Boolean(s.soundOn),
          click: (mi) => { saveSettings({ soundOn: mi.checked }); pushSnapshot(); },
        },
        { type: 'separator' },
        {
          label: '小黄鸭 (Ya)',
          type: 'radio',
          checked: s.soundSet === 'duck',
          click: () => { saveSettings({ soundSet: 'duck' }); pushSnapshot(); },
        },
        {
          label: '音效 1 (D)',
          type: 'radio',
          checked: s.soundSet === 's1',
          click: () => { saveSettings({ soundSet: 's1' }); pushSnapshot(); },
        },
      ],
    },
    {
      label: '仅在 Antigravity 页面内显示',
      type: 'checkbox',
      checked: Boolean(s.onlyShowInAntigravity),
      click: (mi) => {
        saveSettings({ onlyShowInAntigravity: mi.checked });
        if (!mi.checked && mainWin && !mainWin.isDestroyed() && !mainWin.isVisible()) {
          mainWin.showInactive();
        }
        pushSnapshot();
      },
    },
    {
      label: '随 Antigravity 自动启停',
      type: 'checkbox',
      checked: Boolean(s.autoStartWithAntigravity),
      click: (mi) => { saveSettings({ autoStartWithAntigravity: mi.checked }); pushSnapshot(); },
    },
    {
      label: '边缘拖拽吸附',
      type: 'checkbox',
      checked: Boolean(s.snapEnabled),
      click: (mi) => { saveSettings({ snapEnabled: mi.checked }); pushSnapshot(); },
    },
    {
      label: '左吸附水平翻转',
      type: 'checkbox',
      checked: Boolean(s.flipOnLeft),
      click: (mi) => { saveSettings({ flipOnLeft: mi.checked }); pushSnapshot(); },
    },
    { label: '回到右下角', click: () => resetToBottomRight() },
    { type: 'separator' },
    { label: '退出桌面悬浮挂件', click: () => app.quit() },
  ]);
}

function createWindow() {
  const s = loadSettings();
  const { w, h } = winSizeForScale(s.scale);
  const wa = screen.getPrimaryDisplay().workArea;
  const x = typeof s.x === 'number' ? s.x : wa.x + wa.width - w - 10;
  const y = typeof s.y === 'number' ? s.y : wa.y + wa.height - h - 10;

  mainWin = new BrowserWindow({
    width: w,
    height: h,
    minWidth: w,
    maxWidth: w,
    minHeight: h,
    maxHeight: h,
    x: Math.round(x),
    y: Math.round(y),
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWin.setAlwaysOnTop(true, 'screen-saver');
  mainWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  mainWin.setIgnoreMouseEvents(true, { forward: true });
  mainWin.loadFile(path.join(__dirname, 'overlay.html'));

  mainWin.on('closed', () => { mainWin = null; });
}

function createTray() {
  const iconPath = path.join(PLUGIN_ROOT, 'assets', 'character.png');
  const icon = fs.existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
    : nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setToolTip('Antigravity 额度悬浮挂件');
  tray.on('click', () => {
    if (!mainWin) return;
    if (!mainWin.isVisible()) mainWin.showInactive();
    mainWin.setAlwaysOnTop(true, 'screen-saver');
  });
  tray.on('right-click', () => {
    isContextMenuOpen = true;
    const menu = buildContextMenu();
    menu.on('menu-will-close', () => { isContextMenuOpen = false; });
    tray.popUpContextMenu(menu);
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const newParent = parseParentPid(argv);
    if (newParent) {
      parentPid = newParent;
      parentDeadSince = null;
    }
    if (mainWin && !mainWin.isDestroyed()) {
      if (!mainWin.isVisible()) mainWin.showInactive();
      mainWin.setAlwaysOnTop(true, 'screen-saver');
      pushSnapshot();
    }
  });

  app.whenReady().then(() => {
    createWindow();
    createTray();
    startForegroundWatcher();

    // Watch shared data dir so quota updates reflect instantly
    let watchTimer = null;
    try {
      fs.watch(DATA_DIR, () => {
        if (watchTimer) clearTimeout(watchTimer);
        watchTimer = setTimeout(() => pushSnapshot(), 150);
      });
    } catch {}
    setInterval(() => pushSnapshot(), 15000);

    // Auto-exit when parent Antigravity MCP server exits (with 5s grace period for MCP refresh)
    setInterval(() => {
      if (!parentPid) return;
      const s = loadSettings();
      if (!s.autoStartWithAntigravity) return;
      if (isPidAlive(parentPid)) {
        parentDeadSince = null;
      } else {
        if (!parentDeadSince) parentDeadSince = Date.now();
        else if (Date.now() - parentDeadSince > 5000) {
          app.quit();
        }
      }
    }, 2000);
  });

  app.on('before-quit', () => {
    if (fgWatcher) {
      try { fgWatcher.kill(); } catch {}
      fgWatcher = null;
    }
  });
}

ipcMain.handle('get-init', () => ({
  snapshot: buildSnapshot(),
  assets: getAssets(),
}));

ipcMain.handle('get-snapshot', () => buildSnapshot());
ipcMain.handle('get-bounds', () => (mainWin && !mainWin.isDestroyed() ? mainWin.getBounds() : null));

ipcMain.on('set-ignore-mouse', (_e, ignore) => {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (ignore) mainWin.setIgnoreMouseEvents(true, { forward: true });
  else mainWin.setIgnoreMouseEvents(false);
});

ipcMain.on('move-window', (_e, { x, y }) => {
  isDragging = true;
  applyFixedBounds(x, y);
});

ipcMain.on('finish-drag', (_e, { x, y }) => {
  isDragging = false;
  snapAndSavePosition(x, y);
});

ipcMain.on('open-context-menu', () => {
  if (!mainWin || mainWin.isDestroyed()) return;
  isContextMenuOpen = true;
  const menu = buildContextMenu();
  menu.on('menu-will-close', () => { isContextMenuOpen = false; });
  menu.popup({ window: mainWin });
});

ipcMain.handle('calibrate-weekly', (_e, args) => {
  const ledger = loadLedger();
  if (args?.resetLedger) {
    ledger.events = [];
    ledger.calibration = { remainingPct: null, calibratedAt: null, pool: 'all' };
  }
  if (typeof args?.remainingPct === 'number') {
    ledger.calibration = {
      remainingPct: Math.max(0, Math.min(100, Math.round(args.remainingPct * 10) / 10)),
      calibratedAt: Date.now(),
      pool: 'all',
    };
  }
  writeJson(LEDGER_FILE, ledger);
  if (typeof args?.weeklyCapWindows === 'number') {
    saveSettings({ weeklyCapWindows: args.weeklyCapWindows });
  }
  const snap = buildSnapshot();
  pushSnapshot();
  return snap;
});

ipcMain.on('quit-app', () => app.quit());
