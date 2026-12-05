// AI Studio worker — run on the EC2 host next to the CRM backend (see README.md in this folder).
//
// Loop: claim the oldest queued request from the backend → reset that workspace's Studio source to the chosen starting
// point → run Claude on it (agent/run-agent.mjs) in a container that only has that workspace's src/ mounted → check
// the result (lib/validate.mjs) → build it with NO network (runner/build.mjs) → commit + tag it in the workspace's own
// git repository → copy the build to STUDIO_ROOT/public/<workspace>/<request>/ (served by nginx on the Studio host) →
// report back. One repair round: validation or build errors are handed back to Claude once.
//
// The worker holds only: the backend URL + shared secret, and the Anthropic API key. It has no database access and no
// workspace tokens. The agent's process gets only the API key and its job.
import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateSource } from './lib/validate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const C = {
  api: String(process.env.CRM_API_URL || 'http://127.0.0.1:4000').replace(/\/+$/, ''),
  secret: process.env.STUDIO_WORKER_SECRET || '',
  root: path.resolve(process.env.STUDIO_ROOT || '/srv/crm-studio'),
  sandbox: (process.env.STUDIO_SANDBOX || 'docker').toLowerCase(),   // docker | none (development only)
  image: process.env.STUDIO_DOCKER_IMAGE || 'crm-studio-runner:latest',
  agentNetwork: process.env.STUDIO_AGENT_NETWORK || 'bridge',        // needs to reach api.anthropic.com only
  agent: process.env.STUDIO_AGENT === 'fake' ? 'fake' : 'claude',
  model: process.env.STUDIO_MODEL || 'claude-opus-5-5',
  maxTurns: num(process.env.STUDIO_MAX_TURNS, 60),
  budgetUsd: num(process.env.STUDIO_MAX_BUDGET_USD, 3),               // per request, all rounds together
  repairRounds: Math.min(3, Math.max(0, Number(process.env.STUDIO_REPAIR_ROUNDS ?? 1))),
  pollMs: num(process.env.STUDIO_POLL_SECONDS, 5) * 1000,
  concurrency: Math.min(8, num(process.env.STUDIO_CONCURRENCY, 1)),
  agentTimeoutMs: num(process.env.STUDIO_AGENT_TIMEOUT_MIN, 20) * 60000,
  buildTimeoutMs: num(process.env.STUDIO_BUILD_TIMEOUT_MIN, 5) * 60000,
  workerId: `${os.hostname()}:${process.pid}`,
};
const ID = /^[a-f0-9]{24}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (...a) => console.log(new Date().toISOString(), ...a);

if (C.secret.length < 32) { console.error('STUDIO_WORKER_SECRET must be set (32+ characters, the same value as in the backend .env).'); process.exit(1); }
if (C.agent === 'claude' && !process.env.ANTHROPIC_API_KEY) { console.error('ANTHROPIC_API_KEY is required (a Claude API key from the Claude Console).'); process.exit(1); }
if (!['docker', 'none'].includes(C.sandbox)) { console.error('STUDIO_SANDBOX must be "docker" or "none".'); process.exit(1); }
if (C.sandbox === 'none') console.warn('⚠️  STUDIO_SANDBOX=none: the agent runs WITHOUT a container. Use this only on a development machine.');

// ── Backend API ──────────────────────────────────────────────────────────────
async function api(pathname, body) {
  const res = await fetch(`${C.api}${pathname}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-studio-secret': C.secret }, body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) throw new Error(`${pathname}: ${data.message || res.status}`);
  return data;
}

// ── Processes ───────────────────────────────────────────────────────────────
function run(cmd, args, { cwd, env, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(new Error(`${cmd} ${args[0] || ''}: ${String(stderr || err.message).trim().slice(0, 1500)}`), { stdout, stderr }));
      else resolve(String(stdout).trim());
    });
  });
}
const git = (dir, ...args) => run('git', ['-c', 'user.name=CRM Studio', '-c', 'user.email=studio@localhost', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-C', dir, ...args],
  { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

// Runs a command that prints JSON lines. Returns the last {type:"result"} (or {ok:…} for the build).
function runJsonLines(cmd, args, { env, timeoutMs, onLog, killName, isCancelled }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '', errTail = '', result = null, done = false;
    const stop = (why) => {
      if (done) return;
      onLog?.(why);
      if (killName) execFile('docker', ['kill', killName], () => {});
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    };
    const timer = setTimeout(() => stop('Time limit reached — stopping.'), timeoutMs);
    const poll = setInterval(async () => { if (await isCancelled?.()) stop('Cancelled — stopping.'); }, 5000);
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.type === 'log') onLog?.(m.text);
        else if (m.type === 'result' || 'ok' in m) result = m;
      }
    });
    child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-3000); });
    child.on('close', (code) => {
      done = true; clearTimeout(timer); clearInterval(poll);
      resolve(result || { ok: false, error: `Process ended (code ${code}). ${errTail.replace(/\s+/g, ' ').trim().slice(-800)}` });
    });
    child.on('error', (e) => { done = true; clearTimeout(timer); clearInterval(poll); resolve({ ok: false, error: e.message }); });
  });
}

const dockerBase = (name, network) => [
  'run', '--rm', '--name', name, '--network', network,
  '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
  '--pids-limit', '512', '--memory', '2g', '--cpus', '1.5',
  ...(typeof process.getuid === 'function' ? ['--user', `${process.getuid()}:${process.getgid()}`] : []),
];

// What the docker CLI itself needs (the containers get only the variables passed with -e).
const dockerCliEnv = () => Object.fromEntries(['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));

// ── Workspace source (one git repository per workspace) ─────────────────────
const dirs = (tenantId, jobId) => {
  if (!ID.test(tenantId) || !ID.test(jobId)) throw new Error('Invalid id');
  const ws = path.join(C.root, 'tenants', tenantId, 'workspace');
  return { ws, src: path.join(ws, 'src'), runtime: path.join(ws, 'runtime'), home: path.join(C.root, 'tmp', `home-${jobId}`),
    out: path.join(C.root, 'tmp', `out-${jobId}`), publicDir: path.join(C.root, 'public', tenantId, jobId) };
};

async function ensureRepo(ws) {
  if (fs.existsSync(path.join(ws, '.git'))) return;
  fs.mkdirSync(ws, { recursive: true });
  await git(ws, 'init', '-q');
  fs.cpSync(path.join(here, 'starter', 'src'), path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.git', 'info', 'exclude'), 'runtime/\n');
  await git(ws, 'add', '-A', 'src');
  await git(ws, 'commit', '-q', '-m', 'Starter');
  await git(ws, 'tag', 'starter');
}

async function resetTo(ws, commit) {
  let rev = 'starter';
  if (/^[a-f0-9]{7,64}$/.test(commit || '')) {
    try { await git(ws, 'cat-file', '-e', `${commit}^{commit}`); rev = commit; } catch { /* unknown → starter */ }
  }
  await git(ws, 'reset', '-q', '--hard', rev);
  await git(ws, 'clean', '-q', '-fdx', '--', 'src');
  return rev;
}

// ── One request ─────────────────────────────────────────────────────────────
async function handle(job) {
  const { ws, src, runtime, home, out, publicDir } = dirs(job.tenantId, job.id);
  const pending = [];
  let cancelled = false;
  const log = (t) => { say(`[${job.id}]`, t); pending.push(String(t)); };
  const flush = async () => {
    const lines = pending.splice(0, pending.length);
    try { const r = await api(`/internal/studio/jobs/${job.id}/progress`, { lines }); if (r.cancel) cancelled = true; } catch (e) { say('progress failed:', e.message); }
    return cancelled;
  };
  const ticker = setInterval(flush, 3000);
  const finish = async (body) => { clearInterval(ticker); await flush(); await api(`/internal/studio/jobs/${job.id}/finish`, body).catch((e) => say('finish failed:', e.message)); };

  try {
    await ensureRepo(ws);
    const base = await resetTo(ws, job.baseCommit);
    log(base === 'starter' ? 'Starting from the starter template' : `Starting from build ${base.slice(0, 8)}`);
    // the read-only runtime (guide, bridge, entry point) — a fresh copy for every request
    fs.rmSync(runtime, { recursive: true, force: true });
    fs.cpSync(path.join(here, 'runner', 'runtime'), runtime, { recursive: true });
    fs.mkdirSync(home, { recursive: true });

    let feedback = '', cost = 0, turns = 0, summary = '';
    for (let round = 0; round <= C.repairRounds; round++) {
      if (cancelled || (await flush())) return finish({ ok: false, error: 'Cancelled.' });
      const remaining = C.budgetUsd - cost;
      if (remaining < 0.2) return fail('The request reached its cost limit.');
      log(round === 0 ? 'Claude is writing your pages…' : 'Fixing the problems found…');

      const jobEnv = {
        STUDIO_JOB: JSON.stringify({ id: job.id, request: job.request, feedback, round, workspace: job.workspace }),
        STUDIO_AGENT: C.agent, STUDIO_MODEL: C.model, STUDIO_MAX_TURNS: String(C.maxTurns), STUDIO_MAX_BUDGET_USD: remaining.toFixed(2),
        ...(process.env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY } : {}),
        // optional egress proxy that only lets the agent reach api.anthropic.com (README → Hardening)
        ...(process.env.STUDIO_AGENT_HTTPS_PROXY ? { HTTPS_PROXY: process.env.STUDIO_AGENT_HTTPS_PROXY } : {}),
      };
      let agent;
      if (C.sandbox === 'docker') {
        const name = `studio-agent-${job.id}-${round}`;
        agent = await runJsonLines('docker', [
          ...dockerBase(name, C.agentNetwork), '--tmpfs', '/tmp:rw,exec,size=512m',
          '-e', 'HOME=/tmp/home', '-e', 'STUDIO_WORKDIR=/workspace', ...Object.keys(jobEnv).flatMap((k) => ['-e', k]),
          '-v', `${src}:/workspace/src:rw`, '-v', `${runtime}:/workspace/runtime:ro`,
          '-w', '/workspace', C.image, 'node', '/opt/studio/agent/run-agent.mjs',
        ], { env: { ...dockerCliEnv(), ...jobEnv }, timeoutMs: C.agentTimeoutMs, onLog: log, killName: name, isCancelled: () => cancelled });
      } else {
        agent = await runJsonLines(process.execPath, [path.join(here, 'agent', 'run-agent.mjs')], {
          env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, STUDIO_WORKDIR: ws, ...jobEnv },
          timeoutMs: C.agentTimeoutMs, onLog: log, isCancelled: () => cancelled,
        });
      }
      cost += Number(agent.costUsd) || 0;
      turns += Number(agent.turns) || 0;
      if (agent.summary) summary = agent.summary;
      if (cancelled) return finish({ ok: false, error: 'Cancelled.' });
      if (!agent.ok) return fail(agent.error || 'The AI run failed.');

      const check = validateSource(src);
      if (check.problems.length) {
        log(`Check found ${check.problems.length} problem(s)`);
        feedback = check.problems.join('\n');
        continue;
      }

      log('Building…');
      fs.rmSync(out, { recursive: true, force: true });
      fs.mkdirSync(out, { recursive: true });
      const build = C.sandbox === 'docker'
        ? await runJsonLines('docker', [
          ...dockerBase(`studio-build-${job.id}-${round}`, 'none'), '--tmpfs', '/tmp:rw,exec,size=1g',
          '-e', 'HOME=/tmp', '-e', 'STUDIO_SRC_DIR=/in/src', '-e', 'STUDIO_OUT_DIR=/out',
          '-v', `${src}:/in/src:ro`, '-v', `${out}:/out:rw`, C.image, 'node', '/opt/studio/runner/build.mjs',
        ], { env: dockerCliEnv(), timeoutMs: C.buildTimeoutMs, killName: `studio-build-${job.id}-${round}`, isCancelled: () => cancelled })
        : await runJsonLines(process.execPath, [path.join(here, 'runner', 'build.mjs')], {
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, STUDIO_SRC_DIR: src, STUDIO_OUT_DIR: out },
          timeoutMs: C.buildTimeoutMs, isCancelled: () => cancelled,
        });
      if (cancelled) return finish({ ok: false, error: 'Cancelled.' });
      if (!build.ok) {
        log('The build failed');
        feedback = `The build (Vite + React) failed with:\n${String(build.error || '').slice(0, 3000)}`;
        continue;
      }

      await git(ws, 'add', '-A', 'src');
      await git(ws, 'commit', '-q', '--allow-empty', '-m', `Studio request ${job.id}\n\n${job.request.slice(0, 2000)}`);
      await git(ws, 'tag', '-f', `job-${job.id}`);
      const commit = await git(ws, 'rev-parse', 'HEAD');
      fs.rmSync(publicDir, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(publicDir), { recursive: true });
      fs.renameSync(out, publicDir);
      log(`Build ready (${(Number(build.bytes) / 1024).toFixed(0)} KB, ${check.pages.length} page(s))`);
      return finish({ ok: true, summary, pages: check.pages, files: check.files, commit, costUsd: cost, turns });
    }
    return fail(`Could not produce a working build:\n${feedback}`.slice(0, 2000));

    async function fail(error) {
      // leave the workspace source exactly as the starting point was
      await resetTo(ws, job.baseCommit).catch(() => {});
      return finish({ ok: false, error, summary, costUsd: cost, turns });
    }
  } catch (e) {
    say(`[${job.id}] error:`, e);
    await resetTo(ws, job.baseCommit).catch(() => {});
    await finish({ ok: false, error: `Worker error: ${String(e.message || e).slice(0, 500)}` });
  } finally {
    clearInterval(ticker);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
}

// ── Main loop ───────────────────────────────────────────────────────────────
let active = 0;
let stopping = false;
process.on('SIGTERM', () => { stopping = true; say('Stopping after the running request(s)…'); });
process.on('SIGINT', () => { stopping = true; say('Stopping after the running request(s)…'); });

async function main() {
  for (const d of ['tenants', 'public', 'tmp']) fs.mkdirSync(path.join(C.root, d), { recursive: true });
  // workspace sources and scratch space: this user only (nginx needs public/ alone)
  if (process.platform !== 'win32') for (const d of ['tenants', 'tmp']) fs.chmodSync(path.join(C.root, d), 0o700);
  say(`AI Studio worker ${C.workerId} — backend ${C.api}, root ${C.root}, sandbox ${C.sandbox}, agent ${C.agent} (${C.model})`);
  while (!stopping || active > 0) {
    if (stopping || active >= C.concurrency) { await sleep(1000); continue; }
    let job = null;
    try { ({ job } = await api('/internal/studio/claim', { workerId: C.workerId })); }
    catch (e) { say('claim failed:', e.message); await sleep(C.pollMs * 2); continue; }
    if (!job) { await sleep(C.pollMs); continue; }
    if (!ID.test(job.id) || !ID.test(job.tenantId)) { say('ignoring a job with an invalid id'); continue; }
    active++;
    say(`[${job.id}] workspace ${job.tenantId}: ${job.request.slice(0, 120)}`);
    handle(job).finally(() => { active--; });
  }
  say('Stopped.');
}

main().catch((e) => { console.error(e); process.exit(1); });
