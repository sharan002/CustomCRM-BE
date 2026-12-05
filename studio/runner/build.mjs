// Builds one workspace's AI Studio pages:  STUDIO_SRC_DIR=<…/src> STUDIO_OUT_DIR=<…/out> node build.mjs
//
// Runs in the build container with NO network (studio/README.md), or on the host in development. The whole build
// configuration lives here and in runtime/ — the agent only ever writes src/, so it cannot change how it is built.
// Prints one JSON line: {"ok":true,"pages":[…],"bytes":n} — or {"ok":false,"error":"…"} and exits 1.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from 'tailwindcss';
import autoprefixer from 'autoprefixer';

const here = path.dirname(fileURLToPath(import.meta.url));
const MAX_OUT_BYTES = 10 * 1024 * 1024;
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const fwd = (p) => p.split(path.sep).join('/');

function dirBytes(dir) {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    n += e.isDirectory() ? dirBytes(p) : fs.statSync(p).size;
  }
  return n;
}

async function main() {
  const srcDir = path.resolve(process.env.STUDIO_SRC_DIR || '');
  const outDir = path.resolve(process.env.STUDIO_OUT_DIR || '');
  if (!process.env.STUDIO_SRC_DIR || !fs.existsSync(path.join(srcDir, 'pages.json'))) throw new Error('STUDIO_SRC_DIR must point at a src/ folder with pages.json');
  if (!process.env.STUDIO_OUT_DIR) throw new Error('STUDIO_OUT_DIR is required');

  // A private copy: runtime + index.html from this folder, src from the workspace, node_modules linked (read-only use).
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-build-'));
  try {
    fs.copyFileSync(path.join(here, 'index.html'), path.join(work, 'index.html'));
    fs.cpSync(path.join(here, 'runtime'), path.join(work, 'runtime'), { recursive: true });
    fs.cpSync(srcDir, path.join(work, 'src'), { recursive: true, dereference: false, verbatimSymlinks: true });
    fs.symlinkSync(path.join(here, 'node_modules'), path.join(work, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const pages = JSON.parse(fs.readFileSync(path.join(work, 'src', 'pages.json'), 'utf8'));

    await build({
      root: work,
      configFile: false,
      logLevel: 'error',
      base: './',
      cacheDir: path.join(work, '.vite-cache'),
      plugins: [react()],
      resolve: { alias: { '@crm': path.join(work, 'runtime', 'crm.js') } },
      css: { postcss: { plugins: [tailwind({ content: [`${fwd(work)}/index.html`, `${fwd(work)}/runtime/**/*.{js,jsx}`, `${fwd(work)}/src/**/*.{js,jsx}`], theme: { extend: {} }, plugins: [] }), autoprefixer()] } },
      build: { outDir, emptyOutDir: true, sourcemap: false, modulePreload: false, assetsInlineLimit: 8192, chunkSizeWarningLimit: 4000, reportCompressedSize: false },
    });

    if (!fs.existsSync(path.join(outDir, 'index.html'))) throw new Error('The build produced no index.html');
    const bytes = dirBytes(outDir);
    if (bytes > MAX_OUT_BYTES) throw new Error(`The build is ${(bytes / 1048576).toFixed(1)} MB (limit 10 MB)`);
    fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify({ pages, builtAt: new Date().toISOString() }));
    out({ ok: true, pages, bytes });
  } finally {
    // remove the node_modules link itself first, so the clean-up can never follow it into the real dependencies
    try { fs.unlinkSync(path.join(work, 'node_modules')); } catch { try { fs.rmdirSync(path.join(work, 'node_modules')); } catch { /* not created */ } }
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((e) => {
  const msg = String(e?.message || e).replace(/\u001b\[[0-9;]*m/g, '').slice(0, 4000);
  out({ ok: false, error: msg });
  process.exit(1);
});
