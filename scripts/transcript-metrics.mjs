import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function extractRecord(line) {
  if (!line || !line.trim()) return null;
  if (!line.includes('"PLANNER_RESPONSE"') && !line.includes('"USER_INPUT"')) {
    return null;
  }

  try {
    const obj = JSON.parse(line);
    if (obj.type === 'USER_INPUT') {
      return {
        type: 'USER_INPUT',
        stepIndex: Number(obj.step_index ?? -1),
        createdAt: obj.created_at || null,
      };
    }
    if (obj.type === 'PLANNER_RESPONSE') {
      return {
        type: 'PLANNER_RESPONSE',
        stepIndex: Number(obj.step_index ?? -1),
        model: obj.model || 'unknown',
        inputTokens: Number(obj.input_tokens || 0),
        cacheReadTokens: Number(obj.cache_read_tokens || 0),
        outputTokens: Number(obj.output_tokens || 0),
        createdAt: obj.created_at || null,
      };
    }
    return null;
  } catch {
    // Handle truncated JSON lines in compact transcript.jsonl
    const head = line.slice(0, 600);
    const typeMatch = head.match(/"type"\s*:\s*"(PLANNER_RESPONSE|USER_INPUT)"/);
    if (!typeMatch) return null;
    const type = typeMatch[1];
    const stepMatch = head.match(/"step_index"\s*:\s*(\d+)/);
    const createdMatch = head.match(/"created_at"\s*:\s*"([^"]+)"/);

    if (type === 'USER_INPUT') {
      return {
        type: 'USER_INPUT',
        stepIndex: stepMatch ? Number(stepMatch[1]) : -1,
        createdAt: createdMatch ? createdMatch[1] : null,
      };
    }

    const modelMatch = head.match(/"model"\s*:\s*"([^"]+)"/);
    const inMatch = head.match(/"input_tokens"\s*:\s*(\d+)/);
    const cacheMatch = head.match(/"cache_read_tokens"\s*:\s*(\d+)/);
    const outMatch = head.match(/"output_tokens"\s*:\s*(\d+)/);

    if (!inMatch && !cacheMatch && !outMatch) return null;
    return {
      type: 'PLANNER_RESPONSE',
      stepIndex: stepMatch ? Number(stepMatch[1]) : -1,
      model: modelMatch ? modelMatch[1] : 'unknown',
      inputTokens: inMatch ? Number(inMatch[1]) : 0,
      cacheReadTokens: cacheMatch ? Number(cacheMatch[1]) : 0,
      outputTokens: outMatch ? Number(outMatch[1]) : 0,
      createdAt: createdMatch ? createdMatch[1] : null,
    };
  }
}

function calcRate(cacheRead, inputNew) {
  const total = cacheRead + inputNew;
  if (total <= 0) return 0;
  return Number(((cacheRead / total) * 100).toFixed(1));
}

export function getContextWindowSize() {
  const envVal = Number(process.env.WHALE_CONTEXT_WINDOW || process.env.ACP_CONTEXT_WINDOW);
  if (Number.isFinite(envVal) && envVal >= 10000) return envVal;
  return 200000;
}

export function parseTranscriptMetrics(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return null;
  }

  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const lines = raw.split(/\r?\n/);

  const turns = [];
  let currentTurn = null;
  let totalCalls = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let peakContext = 0;
  let maxStepIndex = 0;
  let latest = null;

  const ensureTurn = (stepIndex, createdAt) => {
    if (!currentTurn) {
      currentTurn = {
        turnNum: turns.length + 1,
        startStepIndex: stepIndex,
        startedAt: createdAt,
        calls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        peakContextTokens: 0,
      };
      turns.push(currentTurn);
    }
    return currentTurn;
  };

  for (const line of lines) {
    const rec = extractRecord(line);
    if (!rec) continue;
    if (rec.stepIndex > maxStepIndex) maxStepIndex = rec.stepIndex;

    if (rec.type === 'USER_INPUT') {
      currentTurn = {
        turnNum: turns.length + 1,
        startStepIndex: rec.stepIndex,
        startedAt: rec.createdAt,
        calls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        peakContextTokens: 0,
      };
      turns.push(currentTurn);
      continue;
    }

    if (rec.type === 'PLANNER_RESPONSE') {
      if (rec.inputTokens === 0 && rec.cacheReadTokens === 0 && rec.outputTokens === 0) {
        continue;
      }
      const turn = ensureTurn(rec.stepIndex, rec.createdAt);
      const promptTokens = rec.inputTokens + rec.cacheReadTokens;

      turn.calls += 1;
      turn.inputTokens += rec.inputTokens;
      turn.cacheReadTokens += rec.cacheReadTokens;
      turn.outputTokens += rec.outputTokens;
      if (promptTokens > turn.peakContextTokens) {
        turn.peakContextTokens = promptTokens;
      }

      totalCalls += 1;
      totalInput += rec.inputTokens;
      totalCacheRead += rec.cacheReadTokens;
      totalOutput += rec.outputTokens;
      if (promptTokens > peakContext) {
        peakContext = promptTokens;
      }

      latest = {
        stepIndex: rec.stepIndex,
        turnNum: turn.turnNum,
        callInTurn: turn.calls,
        model: rec.model,
        inputTokens: rec.inputTokens,
        cacheReadTokens: rec.cacheReadTokens,
        totalPromptTokens: promptTokens,
        outputTokens: rec.outputTokens,
        cacheHitRate: calcRate(rec.cacheReadTokens, rec.inputTokens),
        createdAt: rec.createdAt,
      };
    }
  }

  if (!latest) return null;

  const enrichedTurns = turns
    .filter((t) => t.calls > 0)
    .map((t) => ({
      ...t,
      totalPromptTokens: t.inputTokens + t.cacheReadTokens,
      cacheHitRate: calcRate(t.cacheReadTokens, t.inputTokens),
    }));

  const activeTurn = enrichedTurns[enrichedTurns.length - 1];
  const windowSize = getContextWindowSize();
  const contextPct = Math.min(100, Math.round((latest.totalPromptTokens / windowSize) * 100));

  return {
    transcriptPath,
    steps: maxStepIndex + 1,
    contextWindow: windowSize,
    contextPct,
    latest,
    currentTurn: activeTurn,
    session: {
      turns: enrichedTurns.length,
      calls: totalCalls,
      inputTokens: totalInput,
      cacheReadTokens: totalCacheRead,
      totalPromptTokens: totalInput + totalCacheRead,
      outputTokens: totalOutput,
      totalTokens: totalInput + totalCacheRead + totalOutput,
      peakContextTokens: peakContext,
      cacheHitRate: calcRate(totalCacheRead, totalInput),
    },
  };
}

export function formatCompactNum(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 10_000) return `${(v / 1_000).toFixed(1)}K`;
  return v.toLocaleString('en-US');
}

export function hitBadge(rate, cacheRead) {
  if (cacheRead === 0) return '⚪';
  if (rate >= 85) return '🟢';
  if (rate >= 50) return '🟡';
  return '🟠';
}

export function formatTokenStatusBar(metrics) {
  const { latest, currentTurn, session, steps, contextPct } = metrics;
  const icon = hitBadge(latest.cacheHitRate, latest.cacheReadTokens);
  const stepHit = `${latest.cacheHitRate.toFixed(1)}%`;
  const sessHit = `${session.cacheHitRate.toFixed(1)}%`;

  return (
    `> ${icon} **Token 监控** · \`${session.turns} 轮 ${steps} 步\` · ` +
    `本轮 \`+${formatCompactNum(currentTurn.inputTokens)} 新 / ${formatCompactNum(currentTurn.outputTokens)} 出\` · ` +
    `累计 \`${formatCompactNum(session.totalTokens)} tok\` · ` +
    `缓存命中 **${stepHit}** (累计 **${sessHit}**) · ` +
    `上下文 \`${formatCompactNum(latest.totalPromptTokens)}\` (**${contextPct}%**)`
  );
}

export function summarizeForWidget(metrics, conversationId = null) {
  if (!metrics) return null;
  const { latest, currentTurn, session, steps, contextPct } = metrics;
  return {
    conversationId,
    updatedAt: Date.now(),
    turns: session.turns,
    steps,
    totalTokens: session.totalTokens,
    totalTokensText: formatCompactNum(session.totalTokens),
    cacheHitRate: latest.cacheHitRate,
    sessionCacheHitRate: session.cacheHitRate,
    cacheReadTokens: latest.cacheReadTokens,
    badge: hitBadge(latest.cacheHitRate, latest.cacheReadTokens),
    contextTokens: latest.totalPromptTokens,
    contextTokensText: formatCompactNum(latest.totalPromptTokens),
    contextPct,
    turnInputTokens: currentTurn.inputTokens,
    turnOutputTokens: currentTurn.outputTokens,
  };
}

export function findLatestTranscriptPath() {
  const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  if (!fs.existsSync(brainDir)) return null;
  let bestPath = null;
  let bestMtime = 0;
  try {
    for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(candidate)) {
        const mtime = fs.statSync(candidate).mtimeMs;
        if (mtime > bestMtime) {
          bestMtime = mtime;
          bestPath = candidate;
        }
      }
    }
  } catch {}
  return bestPath;
}
