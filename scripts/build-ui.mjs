import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function toDataUri(relPath, mime) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) return '';
  const b64 = fs.readFileSync(full).toString('base64');
  return `data:${mime};base64,${b64}`;
}

const assets = {
  whalePng: toDataUri('assets/character.png', 'image/png'),
  ya1: toDataUri('assets/Ya1.mp3', 'audio/mpeg'),
  ya2: toDataUri('assets/Ya2.mp3', 'audio/mpeg'),
  d1: toDataUri('assets/D1.mp3', 'audio/mpeg'),
  d2: toDataUri('assets/D2.mp3', 'audio/mpeg'),
};

const result = await esbuild.build({
  entryPoints: [path.join(ROOT, 'ui', 'app.js')],
  bundle: true,
  format: 'iife',
  target: ['es2020'],
  minify: true,
  write: false,
});

const bundleJs = result.outputFiles[0].text;
const tpl = fs.readFileSync(path.join(ROOT, 'ui', 'template.html'), 'utf8');

const html = tpl
  .replace('__WHALE_ASSETS_JSON__', () => JSON.stringify(assets))
  .replace('__WHALE_APP_BUNDLE__', () => bundleJs);

const outDir = path.join(ROOT, 'dist');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'app.html');
fs.writeFileSync(outPath, html, 'utf8');

// Also keep assets/logo.svg in sync with assets/character.png
if (assets.whalePng) {
  const logoSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><defs><clipPath id="r"><rect width="128" height="128" rx="26"/></clipPath></defs><rect width="128" height="128" rx="26" fill="#f0f2ff"/><image href="${assets.whalePng}" width="128" height="128" clip-path="url(#r)" preserveAspectRatio="xMidYMid slice"/></svg>`;
  fs.writeFileSync(path.join(ROOT, 'assets', 'logo.svg'), logoSvg, 'utf8');
}

const kb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
console.log(`Built ${outPath} (${kb} KiB)`);
