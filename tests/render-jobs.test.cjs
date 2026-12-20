// Run with `npm test` (or `node --test tests/`). Starts a separate queue instance (temp data folder,
// port 18089, test allowlist, no config.json) with fake Ollama and ComfyUI servers, so a real queue and
// the GPU are untouched. Render tests need a Python 3 (found on PATH, or set GPUQ_TEST_PYTHON); without one
// they are skipped. No GPU, opencode or Ollama is needed.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

// A real python.exe (not the Microsoft Store alias in WindowsApps, which only opens the Store).
function findPython() {
  if (process.env.GPUQ_TEST_PYTHON) return process.env.GPUQ_TEST_PYTHON;
  const tries = [['py', ['-3', '-c', 'import sys; print(sys.executable)']], ['python', ['-c', 'import sys; print(sys.executable)']]];
  for (const [cmd, args] of tries) {
    try {
      const exe = execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim();
      if (exe && fs.existsSync(exe) && !/WindowsApps/i.test(exe)) return exe;
    } catch {}
  }
  return null;
}
const PY = findPython();
const skipRender = PY ? false : 'no Python 3 found (install one or set GPUQ_TEST_PYTHON)';
const PORT = 18089;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = path.join(__dirname, '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gpuq-test-'));
const DATA = path.join(tmp, 'data');
const WORK = path.join(tmp, 'work');      // allowed working folder + script root
const OUTSIDE = path.join(tmp, 'outside'); // not allowed
for (const d of [DATA, WORK, OUTSIDE]) fs.mkdirSync(d, { recursive: true });

fs.writeFileSync(path.join(WORK, 'ok.py'), [
  'import sys, os, time',
  'print("hello from render", flush=True)',
  'print("args:", " ".join(sys.argv[1:]), flush=True)',
  'print("job:", os.environ.get("GPUQ_JOB_ID"), flush=True)',
  'open("out.txt", "w").write("made")',
  'print("done", flush=True)',
].join('\n'));
fs.writeFileSync(path.join(WORK, 'fail.py'), 'import sys\nprint("about to fail", flush=True)\nprint("boom: bad input", file=sys.stderr, flush=True)\nsys.exit(3)\n');
fs.writeFileSync(path.join(WORK, 'slow.py'), 'import time\nprint("sleeping", flush=True)\ntime.sleep(120)\n');
fs.writeFileSync(path.join(OUTSIDE, 'evil.py'), 'print("x")\n');
const CONFIG = path.join(tmp, 'render-commands.json');
fs.writeFileSync(CONFIG, JSON.stringify({ cwd_roots: [WORK], programs: [{ name: 'test-python', exe: PY || path.join(tmp, 'no-python.exe'), script_roots: [WORK] }] }));

// A database in the old schema (no kind/command columns), to check the migration.
{
  const db = new DatabaseSync(path.join(DATA, 'queue.db'));
  db.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, project_dir TEXT NOT NULL, brief TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'normal', variant TEXT NOT NULL DEFAULT 'none', model TEXT, timeout_min INTEGER NOT NULL DEFAULT 30,
    mem_cap_gb INTEGER NOT NULL DEFAULT 8, submitter TEXT, status TEXT NOT NULL DEFAULT 'queued', position REAL, manual INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0, pid INTEGER, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, base_commit TEXT, branch TEXT,
    worktree TEXT, commit_sha TEXT, exit_code INTEGER, error TEXT, session_id TEXT, tokens TEXT, final_text TEXT, diffstat TEXT, last_event_at TEXT);
    INSERT INTO jobs (title, project_dir, brief, status, created_at, finished_at) VALUES ('old job', 'C:\\x', 'b', 'done', '2026-12-01T00:00:00Z', '2026-12-01T00:01:00Z');`);
  db.close();
}

// Fake Ollama (one model loaded until keep_alive:0 arrives) and fake ComfyUI.
const hits = { ollamaUnload: [], comfyFree: 0 };
let ollamaModels = [{ name: 'test-model:7b' }];
const fakeOllama = http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: ollamaModels }));
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: 'fake' }));
    if (req.url === '/api/generate') {
      const b = JSON.parse(body || '{}');
      if (b.keep_alive === 0) { hits.ollamaUnload.push(b.model); ollamaModels = ollamaModels.filter((m) => m.name !== b.model); }
      return res.end('{}');
    }
    res.statusCode = 404; res.end('{}');
  });
});
const fakeComfy = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    if (req.url === '/system_stats') return res.end('{}');
    if (req.url === '/free' && req.method === 'POST') { hits.comfyFree++; return res.end('{}'); }
    res.statusCode = 404; res.end('{}');
  });
});

let server;
async function api(method, p, body, headers = {}) {
  const r = await fetch(BASE + p, {
    method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const submit = (b, headers) => api('POST', '/api/jobs', { kind: 'render', project_dir: WORK, ...b }, headers);
const waitJob = async (id) => (await api('GET', `/api/jobs/${id}/wait?timeout=120`)).body;

test.before(async () => {
  await new Promise((r) => fakeOllama.listen(0, '127.0.0.1', r));
  await new Promise((r) => fakeComfy.listen(0, '127.0.0.1', r));
  server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, GPUQ_CONFIG: path.join(tmp, 'no-config.json'), GPUQ_DATA: DATA, GPUQ_PORT: String(PORT), GPUQ_RENDER_CONFIG: CONFIG,
      GPUQ_OLLAMA_URL: `http://127.0.0.1:${fakeOllama.address().port}`, GPUQ_COMFY_URL: `http://127.0.0.1:${fakeComfy.address().port}`,
      GPUQ_OPENCODE: path.join(tmp, 'no-such-opencode.exe') },
  });
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('test server did not start');
});

test.after(async () => {
  try { await api('POST', '/api/shutdown', {}); } catch {}
  await new Promise((r) => setTimeout(r, 500));
  if (server && server.exitCode == null) server.kill();
  fakeOllama.close(); fakeComfy.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test('old database is migrated; old jobs read as opencode', async () => {
  const { body } = await api('GET', '/api/jobs');
  const old = body.recent.find((j) => j.title === 'old job');
  assert.ok(old);
  assert.strictEqual(old.kind, 'opencode');
  assert.strictEqual(old.command, null);
});

test('refuses programs, options, scripts and folders outside the allowlist', { skip: skipRender }, async () => {
  const node = await submit({ command: [process.execPath, path.join(WORK, 'ok.py')] });
  assert.strictEqual(node.status, 400); assert.match(node.body.error, /program not allowed/);
  const c = await submit({ command: [PY, '-c', 'print(1)'] });
  assert.strictEqual(c.status, 400); assert.match(c.body.error, /option not allowed/);
  const m = await submit({ command: [PY, '-m', 'http.server'] });
  assert.strictEqual(m.status, 400); assert.match(m.body.error, /option not allowed/);
  const out = await submit({ command: [PY, path.join(OUTSIDE, 'evil.py')] });
  assert.strictEqual(out.status, 400); assert.match(out.body.error, /script must be inside/);
  const dots = await submit({ command: [PY, '..\\outside\\evil.py'] });
  assert.strictEqual(dots.status, 400); assert.match(dots.body.error, /script must be inside/);
  const cwd = await submit({ project_dir: OUTSIDE, command: [PY, path.join(WORK, 'ok.py')] });
  assert.strictEqual(cwd.status, 400); assert.match(cwd.body.error, /working folder must be inside/);
  const none = await submit({ command: [PY, '-I'] });
  assert.strictEqual(none.status, 400); assert.match(none.body.error, /give the script/);
  const notpy = await submit({ command: [PY, CONFIG] });
  assert.strictEqual(notpy.status, 400);
  const bad = await submit({ command: 'python ok.py' });
  assert.strictEqual(bad.status, 400);
});

test('refuses render jobs that come through a proxy or another Host', { skip: skipRender }, async () => {
  const cmd = { command: [PY, 'ok.py'] };
  for (const h of [{ 'X-Forwarded-For': '100.64.0.5' }, { 'Tailscale-User-Login': 'someone@example.com' }]) {
    const r = await submit(cmd, h);
    assert.strictEqual(r.status, 403, JSON.stringify(h));
    assert.match(r.body.error, /only be submitted from this machine itself/);
  }
  // fetch() replaces a Host header, so send this one with http.request.
  const status = await new Promise((resolve, reject) => {
    const body = JSON.stringify({ kind: 'render', project_dir: WORK, ...cmd });
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/jobs', method: 'POST',
      headers: { Host: 'my-pc.example-tailnet.ts.net:8089', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
    (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end(body);
  });
  assert.strictEqual(status, 403, 'remote Host');
});

test('runs an allowed script: unloads Ollama first, logs output, exit 0', { skip: skipRender }, async () => {
  const r = await submit({ command: [PY, '-I', 'ok.py', 'speak', '--line', '3'], submitter: 'test' });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.strictEqual(r.body.kind, 'render');
  assert.strictEqual(r.body.title, 'ok.py speak --line 3');
  assert.ok(path.isAbsolute(r.body.command[2]), 'script path stored absolute');
  const j = await waitJob(r.body.id);
  assert.strictEqual(j.status, 'done', j.error);
  assert.strictEqual(j.exit_code, 0);
  assert.match(j.log_tail, /hello from render/);
  assert.match(j.log_tail, /args: speak --line 3/);
  assert.match(j.log_tail, new RegExp(`job: ${r.body.id}`));
  assert.strictEqual(j.diff, null);
  assert.ok(fs.existsSync(path.join(WORK, 'out.txt')), 'ran in the working folder');
  assert.deepStrictEqual(hits.ollamaUnload, ['test-model:7b']);
  const act = (await api('GET', `/api/jobs/${r.body.id}/activity?n=50`)).body;
  assert.ok(act.events.some((e) => e.kind === 'log' && /done/.test(e.text)));
});

test('a failing script is marked failed with its last output line', { skip: skipRender }, async () => {
  const r = await submit({ command: [PY, 'fail.py'] });
  const j = await waitJob(r.body.id);
  assert.strictEqual(j.status, 'failed');
  assert.strictEqual(j.exit_code, 3);
  assert.match(j.error, /exited with code 3: boom: bad input/);
});

test('cancel kills a running render job', { skip: skipRender }, async () => {
  const r = await submit({ command: [PY, 'slow.py'] });
  // Wait until python itself is running (its "sleeping" line is in the activity).
  for (let i = 0; i < 60; i++) {
    const a = (await api('GET', `/api/jobs/${r.body.id}/activity?n=10`)).body;
    if (a.events.some((e) => /sleeping/.test(e.text))) break;
    await new Promise((res) => setTimeout(res, 250));
  }
  const slowProcs = () => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `@(Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -like '*${WORK.replace(/'/g, "''")}*slow.py*' }).Count`],
  { encoding: 'utf8', windowsHide: true }).trim();
  // The venv's python.exe is a launcher that starts the real python, so expect 1 or 2.
  assert.ok(Number(slowProcs()) >= 1, 'python is running before cancel');
  const t0 = Date.now();
  await api('POST', `/api/jobs/${r.body.id}/cancel`, {});
  const j = await waitJob(r.body.id);
  assert.strictEqual(j.status, 'cancelled');
  assert.ok(Date.now() - t0 < 10000, `cancel took ${Date.now() - t0} ms`);
  assert.strictEqual(slowProcs(), '0', 'python is gone after cancel');
});

test('an opencode job frees ComfyUI first; opencode jobs still need a brief', async () => {
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
  const nobrief = await api('POST', '/api/jobs', { project_dir: repo });
  assert.strictEqual(nobrief.status, 400);
  const before = hits.comfyFree;
  const r = await api('POST', '/api/jobs', { project_dir: repo, brief: 'do nothing' });
  assert.strictEqual(r.status, 201);
  assert.strictEqual(r.body.kind, 'opencode');
  const j = await waitJob(r.body.id);
  assert.strictEqual(j.status, 'failed'); // opencode path points nowhere in this test
  assert.strictEqual(hits.comfyFree, before + 1);
});
