#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  parseTranscriptMetrics,
  summarizeForWidget,
  findLatestTranscriptPath,
} from '../scripts/transcript-metrics.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const APP_URI = 'ui://whale/app.html';
const APP_HTML_PATH = process.env.WHALE_APP_HTML || path.join(PLUGIN_ROOT, 'dist', 'app.html');

// Parse --data-dir=...
let dataDir = path.join(os.homedir(), '.gemini', 'antigravity-whale-data');
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--data-dir=')) {
    const val = arg.slice('--data-dir='.length).trim();
    if (val) dataDir = val;
  }
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
}
ensureDir(dataDir);

const STATE_FILE = path.join(dataDir, 'state.json');
const LEDGER_FILE = path.join(dataDir, 'weekly-ledger.json');

const DEFAULT_SETTINGS = {
  scale: 1.0,
  soundOn: true,
  soundSet: 'duck', // 'duck' | 's1'
  volume: 0.75,
  snapEnabled: true,
  flipOnLeft: true,
  pos: { side: 'right', x: null, y: null },
  selectedPool: 'auto',
  weeklyCapWindows: 7,
  bubbleOpen: true,
};

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return structuredClone(fallback);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...structuredClone(fallback), ...parsed };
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
  const s = readJson(STATE_FILE, DEFAULT_SETTINGS);
  s.scale = Math.max(0.65, Math.min(1.6, Number(s.scale) || 1.0));
  s.volume = Math.max(0, Math.min(1, Number(s.volume ?? 0.75)));
  s.weeklyCapWindows = Math.max(1, Math.min(30, Number(s.weeklyCapWindows) || 7));
  if (!['duck', 's1'].includes(s.soundSet)) s.soundSet = 'duck';
  return s;
}

function saveSettings(patch) {
  const cur = loadSettings();
  const next = { ...cur, ...patch };
  if (patch.pos && typeof patch.pos === 'object') {
    next.pos = { ...cur.pos, ...patch.pos };
  }
  next.scale = Math.max(0.65, Math.min(1.6, Number(next.scale) || 1.0));
  next.volume = Math.max(0, Math.min(1, Number(next.volume ?? 0.75)));
  next.weeklyCapWindows = Math.max(1, Math.min(30, Number(next.weeklyCapWindows) || 7));
  writeJson(STATE_FILE, next);
  return next;
}

const DEFAULT_LEDGER = {
  lastPools: {},
  events: [],
  calibration: {
    remainingPct: null,
    calibratedAt: null,
    pool: 'all',
  },
};

function loadLedger() {
  const l = readJson(LEDGER_FILE, DEFAULT_LEDGER);
  if (!l.lastPools || typeof l.lastPools !== 'object') l.lastPools = {};
  if (!Array.isArray(l.events)) l.events = [];
  if (!l.calibration || typeof l.calibration !== 'object') {
    l.calibration = { remainingPct: null, calibratedAt: null, pool: 'all' };
  }
  return l;
}

function saveLedger(ledger) {
  writeJson(LEDGER_FILE, ledger);
}

function inferFamily(label = '') {
  const s = String(label);
  if (/gemini/i.test(s)) return 'Gemini';
  if (/claude/i.test(s)) return 'Claude';
  if (/gpt|openai|o[134]/i.test(s)) return 'OpenAI';
  if (/orchestrator/i.test(s)) return 'Gemini';
  return s.split(/[\s(]/)[0] || 'Default';
}

const SHARED_CACHE_FILE = path.join(os.homedir(), '.gemini', 'antigravity-whale-data', 'quota-cache.json');
const TOKEN_METRICS_FILE = path.join(os.homedir(), '.gemini', 'antigravity-whale-data', 'token-metrics.json');
let lastGoodUserStatus = null;

function readTokenMetrics() {
  try {
    if (fs.existsSync(TOKEN_METRICS_FILE)) {
      return JSON.parse(fs.readFileSync(TOKEN_METRICS_FILE, 'utf8'));
    }
  } catch {}
  try {
    const latestPath = findLatestTranscriptPath();
    if (latestPath) {
      const m = parseTranscriptMetrics(latestPath);
      if (m) return summarizeForWidget(m);
    }
  } catch {}
  return null;
}

function readQuotaCache() {
  try {
    if (!fs.existsSync(SHARED_CACHE_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(SHARED_CACHE_FILE, 'utf8'));
    if (!parsed?.userStatus) return null;
    return {
      data: { userStatus: parsed.userStatus },
      fetchedAt: parsed.fetchedAt || Date.now(),
      stale: false,
      error: null,
    };
  } catch {
    return null;
  }
}

async function fetchUserStatus() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';

  if (addr) {
    const url = `http://${addr}/exa.language_server_pb.LanguageServerService/GetUserStatus`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': csrf,
        },
        body: '{}',
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      lastGoodUserStatus = { data: json, fetchedAt: Date.now(), stale: false, error: null };
      return lastGoodUserStatus;
    } catch (err) {
      const cached = readQuotaCache();
      if (cached) return cached;
      if (lastGoodUserStatus) {
        return { ...lastGoodUserStatus, stale: true, error: String(err?.message || err) };
      }
      return { data: null, fetchedAt: Date.now(), stale: true, error: String(err?.message || err) };
    } finally {
      clearTimeout(timer);
    }
  }

  // Fallback when MCP server does not receive ANTIGRAVITY_LS_ADDRESS:
  // read the non-sensitive quota snapshot synced by our plugin hook.
  const cached = readQuotaCache();
  if (cached) {
    lastGoodUserStatus = cached;
    return cached;
  }
  if (lastGoodUserStatus) {
    return { ...lastGoodUserStatus, stale: true, error: '等待同步' };
  }
  return { data: null, fetchedAt: Date.now(), stale: true, error: '等待首次对话同步额度' };
}

function parsePools(userStatus) {
  const configs = userStatus?.cascadeModelConfigData?.clientModelConfigs;
  if (!Array.isArray(configs) || configs.length === 0) return [];

  const byKey = new Map();
  for (const cfg of configs) {
    const q = cfg?.quotaInfo;
    if (!q) continue;
    const family = inferFamily(cfg.label || cfg.modelId || '');
    const rawFrac = typeof q.remainingFraction === 'number' ? q.remainingFraction : null;
    const rawResetTime = q.resetTime || null;
    const resetMs = rawResetTime ? Date.parse(rawResetTime) : NaN;
    const resetExpired = Number.isFinite(resetMs) && Date.now() >= resetMs;
    const frac = resetExpired ? 1.0 : rawFrac;
    const resetTime = resetExpired ? null : rawResetTime;
    const key = `${family.toLowerCase()}__${resetTime || 'none'}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        id: family.toLowerCase(),
        name: family,
        remainingFraction: frac,
        remainingPct: frac !== null ? Math.round(frac * 1000) / 10 : null,
        resetTime,
        resetExpired,
        weeklyQuotaApi: cfg.weeklyQuota ?? q.weeklyQuota ?? q.weeklyRemainingFraction ?? null,
        models: [cfg.label || cfg.modelId || family],
      });
    } else {
      const existing = byKey.get(key);
      if (cfg.label && !existing.models.includes(cfg.label)) {
        existing.models.push(cfg.label);
      }
      if (frac !== null && (existing.remainingFraction === null || frac < existing.remainingFraction)) {
        existing.remainingFraction = frac;
        existing.remainingPct = Math.round(frac * 1000) / 10;
      }
    }
  }

  // Deduplicate by family id (keep lowest remainingFraction if multiple resetTimes)
  const byId = new Map();
  for (const p of byKey.values()) {
    if (!byId.has(p.id)) {
      byId.set(p.id, p);
    } else {
      const prev = byId.get(p.id);
      if ((p.remainingFraction ?? 1) < (prev.remainingFraction ?? 1)) {
        byId.set(p.id, { ...p, models: [...new Set([...prev.models, ...p.models])] });
      } else {
        prev.models = [...new Set([...prev.models, ...p.models])];
      }
    }
  }

  return Array.from(byId.values());
}

function updateWeeklyLedger(pools, selectedPool, settings) {
  const now = Date.now();
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  const ledger = loadLedger();
  let dirty = false;

  // Prune events older than 7 days
  const kept = ledger.events.filter((ev) => ev && typeof ev.ts === 'number' && now - ev.ts <= sevenDaysMs);
  if (kept.length !== ledger.events.length) {
    ledger.events = kept;
    dirty = true;
  }

  // Observe downward deltas per pool
  for (const p of pools) {
    if (typeof p.remainingFraction !== 'number') continue;
    const prev = ledger.lastPools[p.id];
    if (prev && typeof prev.remainingFraction === 'number') {
      const delta = prev.remainingFraction - p.remainingFraction;
      if (delta > 0.0005 && delta <= 1.0) {
        ledger.events.push({
          ts: now,
          pool: p.id,
          deltaFraction: Math.round(delta * 100000) / 100000,
        });
        dirty = true;
      }
    }
    if (!prev || prev.remainingFraction !== p.remainingFraction || prev.resetTime !== p.resetTime) {
      ledger.lastPools[p.id] = {
        remainingFraction: p.remainingFraction,
        resetTime: p.resetTime,
        ts: now,
      };
      dirty = true;
    }
  }

  if (dirty) saveLedger(ledger);

  // Check if API directly provides weekly quota
  if (selectedPool && selectedPool.weeklyQuotaApi !== null && selectedPool.weeklyQuotaApi !== undefined) {
    const apiFrac =
      typeof selectedPool.weeklyQuotaApi === 'number'
        ? selectedPool.weeklyQuotaApi
        : typeof selectedPool.weeklyQuotaApi?.remainingFraction === 'number'
          ? selectedPool.weeklyQuotaApi.remainingFraction
          : null;
    if (apiFrac !== null) {
      return {
        remainingPct: Math.max(0, Math.min(100, Math.round(apiFrac * 1000) / 10)),
        source: 'api',
        weeklyCapWindows: settings.weeklyCapWindows,
        observed7dWindows: sumEvents(ledger.events, 0, selectedPool.id),
        calibratedAt: ledger.calibration.calibratedAt,
        isWeeklyCooldown: false,
      };
    }
  }

  // Check if resetTime is > 6 hours away (indicates weekly cooldown is active)
  if (selectedPool?.resetTime) {
    const resetMs = Date.parse(selectedPool.resetTime);
    if (Number.isFinite(resetMs) && resetMs - now > 6 * 60 * 60 * 1000) {
      return {
        remainingPct: selectedPool.remainingPct ?? 0,
        source: 'api_cooldown',
        weeklyCapWindows: settings.weeklyCapWindows,
        observed7dWindows: sumEvents(ledger.events, 0, selectedPool.id),
        calibratedAt: ledger.calibration.calibratedAt,
        isWeeklyCooldown: true,
      };
    }
  }

  const cap = settings.weeklyCapWindows || 7;
  const cal = ledger.calibration;
  const calValid =
    cal &&
    typeof cal.remainingPct === 'number' &&
    typeof cal.calibratedAt === 'number' &&
    now - cal.calibratedAt <= sevenDaysMs;

  const poolFilter = selectedPool?.id || null;

  if (calValid) {
    const usedSinceCal = sumEvents(ledger.events, cal.calibratedAt, poolFilter);
    const est = Math.max(0, Math.min(100, cal.remainingPct - (usedSinceCal / cap) * 100));
    return {
      remainingPct: Math.round(est * 10) / 10,
      source: 'calibrated',
      weeklyCapWindows: cap,
      observed7dWindows: Math.round(sumEvents(ledger.events, 0, poolFilter) * 1000) / 1000,
      calibratedAt: cal.calibratedAt,
      calibratedBasePct: cal.remainingPct,
      isWeeklyCooldown: false,
    };
  }

  // Uncalibrated estimate: 7-day observed drops + current window consumed if no drops yet
  const observed = sumEvents(ledger.events, 0, poolFilter);
  const currentConsumed =
    selectedPool && typeof selectedPool.remainingFraction === 'number'
      ? Math.max(0, 1 - selectedPool.remainingFraction)
      : 0;
  const effectiveUsed = Math.max(observed, currentConsumed);
  const est = Math.max(0, Math.min(100, 100 - (effectiveUsed / cap) * 100));

  return {
    remainingPct: Math.round(est * 10) / 10,
    source: 'estimated',
    weeklyCapWindows: cap,
    observed7dWindows: Math.round(effectiveUsed * 1000) / 1000,
    calibratedAt: null,
    isWeeklyCooldown: false,
  };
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

function pickSelectedPool(pools, selectedId) {
  if (!pools.length) return null;
  if (selectedId && selectedId !== 'auto') {
    const exact = pools.find((p) => p.id === selectedId);
    if (exact) return exact;
  }
  // Auto: pick pool with lowest remainingFraction (most active pool)
  return pools.reduce((best, cur) =>
    (cur.remainingFraction ?? 1) < (best.remainingFraction ?? 1) ? cur : best
  );
}

function formatResetSummary(resetTime) {
  if (!resetTime) return '未知';
  const ms = Date.parse(resetTime) - Date.now();
  if (!Number.isFinite(ms)) return '未知';
  if (ms <= 0) return '即将重置';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return h > 0 ? `${h}h ${m}m ${s}s` : `${m}m ${s}s`;
}

async function buildSnapshot() {
  const settings = loadSettings();
  const statusRes = await fetchUserStatus();
  const userStatus = statusRes.data?.userStatus || null;
  const pools = parsePools(userStatus);
  const activePool = pickSelectedPool(pools, settings.selectedPool);
  const weekly = updateWeeklyLedger(pools, activePool, settings);
  const tokenMetrics = readTokenMetrics();

  const planName = userStatus?.userTier?.name || userStatus?.planStatus?.planInfo?.planName || 'Antigravity';
  const userName = userStatus?.name || '';

  return {
    ok: Boolean(userStatus),
    stale: statusRes.stale,
    error: statusRes.error,
    fetchedAt: statusRes.fetchedAt,
    account: {
      name: userName,
      planName,
      availablePromptCredits: userStatus?.planStatus?.availablePromptCredits ?? null,
      availableFlowCredits: userStatus?.planStatus?.availableFlowCredits ?? null,
    },
    activePool,
    pools,
    weekly,
    tokenMetrics,
    settings,
  };
}

function snapshotTextSummary(snap) {
  if (!snap.ok && !snap.activePool) {
    return `小鲸鱼额度挂件已就绪，但暂未连上 Antigravity 本地状态服务（${snap.error || 'unknown'}）。`;
  }
  const p = snap.activePool;
  const fiveH = p?.remainingPct != null ? `${p.remainingPct.toFixed(1)}%` : '—';
  const resetStr = formatResetSummary(p?.resetTime);
  const weekTag =
    snap.weekly.source === 'api'
      ? '实测'
      : snap.weekly.source === 'calibrated'
        ? '已校准'
        : '估算';
  const weekStr = `${snap.weekly.remainingPct.toFixed(1)}%（${weekTag}）`;
  return `✨ 额度状态（${p?.name || '默认'}池 · ${snap.account.planName}）：\n- 剩余 5 小时额度：${fiveH}\n- 5 小时重置倒计时：${resetStr}\n- 剩余周额度：${weekStr}`;
}

const server = new McpServer({
  name: 'antigravity-whale-widget',
  version: '1.0.0',
});

// UI Resource
server.registerResource(
  'whale-widget-app',
  APP_URI,
  {
    title: '小鲸鱼额度挂件',
    description: 'Antigravity 小鲸鱼额度监控与互动挂件界面',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => {
    let html = '';
    try {
      html = fs.readFileSync(APP_HTML_PATH, 'utf8');
    } catch (err) {
      html = `<!doctype html><html><body style="font-family:sans-serif;padding:16px"><h3>Whale UI bundle missing</h3><pre>${String(err)}</pre></body></html>`;
    }
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: html,
        },
      ],
    };
  }
);

// Primary entrypoint tool (Side Pane + Sidebar Global + Inline)
server.registerTool(
  'open_whale_widget',
  {
    title: '小鲸鱼额度',
    description: '打开小鲸鱼额度挂件，实时显示剩余 5 小时额度、5 小时重置倒计时与剩余周额度。',
    inputSchema: {},
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '小鲸鱼额度' },
          { type: 'global', title: '小鲸鱼额度' },
        ],
      },
    },
  },
  async () => {
    const snap = await buildSnapshot();
    return {
      content: [{ type: 'text', text: snapshotTextSummary(snap) }],
      structuredContent: snap,
    };
  }
);

// Refresh / query quota tool (usable by both app and model)
server.registerTool(
  'get_quota_status',
  {
    title: '查询当前额度状态',
    description: '获取 Antigravity 当前 5 小时剩余额度、重置倒计时与剩余周额度快照。',
    inputSchema: {},
    _meta: {
      ui: { visibility: ['app', 'model'] },
    },
  },
  async () => {
    const snap = await buildSnapshot();
    return {
      content: [{ type: 'text', text: snapshotTextSummary(snap) }],
      structuredContent: snap,
    };
  }
);

// Persist UI settings (app-only)
server.registerTool(
  'save_whale_settings',
  {
    title: '保存小鲸鱼挂件设置',
    description: '保存小鲸鱼挂件的位置、吸附、左翻转、缩放、音效与模型池设置。',
    inputSchema: {
      scale: z.number().min(0.65).max(1.6).optional(),
      soundOn: z.boolean().optional(),
      soundSet: z.enum(['duck', 's1']).optional(),
      volume: z.number().min(0).max(1).optional(),
      snapEnabled: z.boolean().optional(),
      flipOnLeft: z.boolean().optional(),
      selectedPool: z.string().optional(),
      weeklyCapWindows: z.number().min(1).max(30).optional(),
      bubbleOpen: z.boolean().optional(),
      pos: z
        .object({
          side: z.enum(['left', 'right', 'free']).optional(),
          x: z.number().nullable().optional(),
          y: z.number().nullable().optional(),
        })
        .optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args) => {
    const next = saveSettings(args || {});
    const snap = await buildSnapshot();
    return {
      content: [{ type: 'text', text: '设置已保存。' }],
      structuredContent: { ...snap, settings: next },
    };
  }
);

// Calibrate weekly quota (usable by app and model)
server.registerTool(
  'calibrate_weekly_quota',
  {
    title: '校准剩余周额度',
    description: '手动校准当前剩余周额度百分比（0-100），或调整每周等效 5 小时窗口总数 / 清空累计记录。',
    inputSchema: {
      remainingPct: z.number().min(0).max(100).optional(),
      weeklyCapWindows: z.number().min(1).max(30).optional(),
      resetLedger: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app', 'model'] },
    },
  },
  async (args) => {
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
    saveLedger(ledger);
    if (typeof args?.weeklyCapWindows === 'number') {
      saveSettings({ weeklyCapWindows: args.weeklyCapWindows });
    }
    const snap = await buildSnapshot();
    return {
      content: [{ type: 'text', text: `周额度已更新。\n${snapshotTextSummary(snap)}` }],
      structuredContent: snap,
    };
  }
);

function spawnFloatingWidget() {
  const desktopDir = path.join(PLUGIN_ROOT, 'desktop');
  const electronExe = path.join(desktopDir, 'node_modules', 'electron', 'dist', 'electron.exe');
  if (!fs.existsSync(electronExe)) return false;
  try {
    const child = spawn(electronExe, [desktopDir, `--parent-pid=${process.pid}`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function maybeAutoStartDesktop() {
  const desktopStateFile = path.join(os.homedir(), '.gemini', 'antigravity-whale-data', 'desktop-state.json');
  const ds = readJson(desktopStateFile, { autoStartWithAntigravity: true });
  if (ds.autoStartWithAntigravity !== false) {
    spawnFloatingWidget();
  }
}

// Launch standalone Windows transparent always-on-top floating widget
server.registerTool(
  'launch_floating_widget',
  {
    title: '启动桌面透明悬浮挂件',
    description: '启动独立的 Windows 透明置顶悬浮窗版额度挂件（直接飘在桌面/客户端右下角，不占侧边栏空间）。',
    inputSchema: {},
    _meta: {
      ui: { visibility: ['app', 'model'] },
    },
  },
  async () => {
    const ok = spawnFloatingWidget();
    if (!ok) {
      return {
        content: [{ type: 'text', text: '桌面悬浮窗运行时尚未就绪（未找到 electron.exe）。' }],
      };
    }
    return {
      content: [{ type: 'text', text: '✨ 已启动桌面透明悬浮挂件！现在可以直接在屏幕右下角看到它（支持拖拽、四边吸附、左翻转、右键菜单设置与校准）。' }],
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
maybeAutoStartDesktop();
