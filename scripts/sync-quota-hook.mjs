#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const CACHE_DIR = path.join(os.homedir(), '.gemini', 'antigravity-whale-data');
const CACHE_FILE = path.join(CACHE_DIR, 'quota-cache.json');
const STATUS_FILE = path.join(CACHE_DIR, 'hook-status.json');

const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';

function writeStatus(info) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(STATUS_FILE, JSON.stringify({ ts: Date.now(), ...info }, null, 2), 'utf8');
  } catch {}
}

if (!addr) {
  writeStatus({ ok: false, hasAddr: false, reason: 'no_ls_address' });
  console.error('SYNC_FAILED: ANTIGRAVITY_LS_ADDRESS is not set');
  process.exit(1);
}

try {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  const res = await fetch(
    `http://${addr}/exa.language_server_pb.LanguageServerService/GetUserStatus`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': csrf,
      },
      body: '{}',
      signal: controller.signal,
    }
  );
  clearTimeout(timer);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const json = await res.json();
  const us = json?.userStatus;
  if (!us) {
    throw new Error('empty userStatus');
  }

  // Strip large profilePicture and store only non-sensitive quota & plan fields
  const sanitized = {
    fetchedAt: Date.now(),
    userStatus: {
      name: us.name || '',
      planStatus: us.planStatus || null,
      userTier: us.userTier ? { name: us.userTier.name, id: us.userTier.id } : null,
      cascadeModelConfigData: {
        clientModelConfigs: (us.cascadeModelConfigData?.clientModelConfigs || []).map((c) => ({
          label: c.label,
          modelId: c.modelId,
          quotaInfo: c.quotaInfo || null,
          weeklyQuota: c.weeklyQuota ?? null,
        })),
      },
    },
  };

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const tmp = `${CACHE_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(sanitized, null, 2), 'utf8');
  fs.renameSync(tmp, CACHE_FILE);
  writeStatus({ ok: true, hasAddr: true, addr });
  process.exit(0);
} catch (err) {
  const msg = String(err?.message || err);
  writeStatus({ ok: false, hasAddr: true, err: msg });
  console.error(`SYNC_FAILED: ${msg} (if running in sandbox, retry with BypassSandbox: true)`);
  process.exit(1);
}
