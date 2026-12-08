#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  parseTranscriptMetrics,
  summarizeForWidget,
  findLatestTranscriptPath,
} from './transcript-metrics.mjs';

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function getSharedDataDir() {
  return path.join(os.homedir(), '.gemini', 'antigravity-whale-data');
}

function saveJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

async function main() {
  const raw = await readStdin();
  let payload = {};
  if (raw.trim()) {
    try { payload = JSON.parse(raw) || {}; } catch {}
  }

  try {
    const transcriptPath = payload.transcriptPath || findLatestTranscriptPath();
    const conversationId = payload.conversationId || 'latest';
    if (transcriptPath) {
      const metrics = parseTranscriptMetrics(transcriptPath);
      const summary = summarizeForWidget(metrics, conversationId);
      if (summary) {
        summary.turnEndAt = Date.now();
        saveJsonAtomic(path.join(getSharedDataDir(), 'token-metrics.json'), summary);
      }
    }
  } catch {}

  // Zero model token overhead — never inject systemMessage into chat
  process.stdout.write('{}');
}

main().catch(() => {
  process.stdout.write('{}');
});
