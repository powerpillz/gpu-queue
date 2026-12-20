// GPU Queue: a one-at-a-time queue for jobs on a local GPU: opencode coding jobs and render jobs.
// Zero dependencies: Node 24 + node:sqlite. Listens on 127.0.0.1 only.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { EventEmitter } = require('node:events');
const { Worker } = require('./worker.js');
const config = require('./config.js');

const ROOT = __dirname;
const DATA = config.dataDir;
const PORT = config.port;
const LIMITS = config.limits;
fs.mkdirSync(DATA, { recursive: true });

const LOG = path.join(DATA, 'server.log');
function log(...a) {
  const line = `${new Date().toISOString()} ${a.join(' ')}\n`;
  fs.appendFileSync(LOG, line);
  if (process.stdout.isTTY) process.stdout.write(line);
}

// ---------- database ----------
const db = new DatabaseSync(path.join(DATA, 'queue.db'));
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  project_dir TEXT NOT NULL,
  brief TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal',
  variant TEXT NOT NULL DEFAULT 'none',
  model TEXT,
  timeout_min INTEGER NOT NULL DEFAULT 30,
  mem_cap_gb INTEGER NOT NULL DEFAULT 8,
  submitter TEXT,
  status TEXT NOT NULL DEFAULT 'queued',  -- queued | running | done | failed | cancelled
  position REAL,
  manual INTEGER NOT NULL DEFAULT 0,      -- 1 = placed by hand on the page; new jobs never jump above it
  attempts INTEGER NOT NULL DEFAULT 0,
  pid INTEGER,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  base_commit TEXT,
  branch TEXT,
  worktree TEXT,
  commit_sha TEXT,
  exit_code INTEGER,
  error TEXT,
  session_id TEXT,
  tokens TEXT,          -- JSON
  final_text TEXT,
  diffstat TEXT,
  last_event_at TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
`);
// Render jobs (one allowed program run on the GPU, no git) came after opencode jobs: migrate older databases.
{
  const cols = new Set(db.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name));
  if (!cols.has('kind')) db.exec("ALTER TABLE jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'opencode'");
  if (!cols.has('command')) db.exec('ALTER TABLE jobs ADD COLUMN command TEXT'); // JSON array [exe, ...args]
}

const PRIORITY_RANK = { urgent: 0, normal: 1, background: 2 };
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const now = () => new Date().toISOString();
const events = new EventEmitter();
events.setMaxListeners(200);

function getSetting(k, d) {
  const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k);
  return r ? JSON.parse(r.value) : d;
}
function setSetting(k, v) {
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(k, JSON.stringify(v));
}

const getJob = (id) => db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
const queued = () => db.prepare("SELECT * FROM jobs WHERE status='queued' ORDER BY position, id").all();

function updateJob(id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  db.prepare(`UPDATE jobs SET ${keys.map((k) => `${k}=?`).join(',')} WHERE id=?`)
    .run(...keys.map((k) => fields[k]), id);
  events.emit('change', id);
}

// Where a new job goes: after the last queued job that is manually placed or has
// the same or higher priority; otherwise at the top.
function insertPosition(rank) {
  const q = queued();
  let after = -1;
  q.forEach((j, i) => { if (j.manual || PRIORITY_RANK[j.priority] <= rank) after = i; });
  if (q.length === 0) return 1;
  if (after === -1) return q[0].position - 1;
  if (after === q.length - 1) return q[after].position + 1;
  return (q[after].position + q[after + 1].position) / 2;
}

function renumber(ids) {
  const st = db.prepare('UPDATE jobs SET position=? WHERE id=?');
  ids.forEach((id, i) => st.run(i + 1, id));
}

// ---------- job API logic ----------
const { execFileSync } = require('node:child_process');
function gitTop(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', windowsHide: true }).trim();
  } catch { return null; }
}

// ---------- render jobs ----------
// A render job runs one allowed program (render-commands.json) on a .py script inside allowed folders.
const RENDER_CONFIG = config.renderConfig;
const PY_FLAGS = new Set(['-I', '-s', '-S', '-u', '-B', '-E']);
const norm = (p) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
const isUnder = (p, root) => { const a = norm(p); const r = norm(root); return a === r || a.startsWith(r + path.sep); };
function realOrSelf(p) { try { return fs.realpathSync.native(p); } catch { return p; } }

function loadRenderConfig() {
  try { return JSON.parse(fs.readFileSync(RENDER_CONFIG, 'utf8')); }
  catch (e) {
    const x = new Error(`render jobs are not set up: copy render-commands.example.json to ${RENDER_CONFIG} and list the programs a job may run (${e.message})`);
    x.status = 400; throw x;
  }
}

// Returns { command, cwd } with absolute paths, or throws a 400 that says what is allowed.
function checkRenderCommand(command, dir) {
  const err = (m) => { const e = new Error(m); e.status = 400; throw e; };
  const cfg = loadRenderConfig();
  const roots = cfg.cwd_roots || [];
  if (!Array.isArray(command) || !command.length || command.some((a) => typeof a !== 'string'))
    err('command must be an array of strings: [program, ...args]');
  if (command.length > 200 || command.join(' ').length > 20_000) err('command is too long');
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) err(`project_dir (the working folder) not found: ${dir}`);
  const cwd = realOrSelf(path.resolve(dir));
  if (!roots.some((r) => isUnder(cwd, r))) err(`working folder must be inside ${roots.join(' or ')}`);
  const exe = path.resolve(cwd, command[0]);
  const prog = (cfg.programs || []).find((p) => norm(p.exe) === norm(exe));
  if (!prog) err(`program not allowed: ${command[0]}. Allowed: ${(cfg.programs || []).map((p) => `${p.name} (${p.exe})`).join(', ')}`);
  if (!fs.existsSync(prog.exe)) err(`allowed program is missing on disk: ${prog.exe}`);
  // Python: interpreter flags from a short list only, then a .py script inside the program's script roots.
  let i = 1;
  while (i < command.length && command[i].startsWith('-')) {
    if (!PY_FLAGS.has(command[i])) err(`interpreter option not allowed: ${command[i]} (allowed: ${[...PY_FLAGS].join(' ')}; give a script, not -c or -m)`);
    i++;
  }
  if (i >= command.length) err('give the script to run after the program');
  const script = realOrSelf(path.resolve(cwd, command[i]));
  if (!/\.py$/i.test(script)) err(`script must be a .py file: ${command[i]}`);
  if (!fs.existsSync(script) || !fs.statSync(script).isFile()) err(`script not found: ${script}`);
  if (!(prog.script_roots || []).some((r) => isUnder(script, r)))
    err(`script must be inside ${(prog.script_roots || []).join(' or ')}`);
  return { command: [prog.exe, ...command.slice(1, i), script, ...command.slice(i + 1)], cwd, scriptIndex: i };
}

// Render jobs run programs on this machine, so they are only accepted from this machine itself, never
// through a reverse proxy (e.g. tailscale serve, nginx), which adds forwarding headers or another Host.
function isLocalRequest(req) {
  if (!req) return true;
  const host = String(req.headers.host || '').toLowerCase();
  const okHost = host === `127.0.0.1:${PORT}` || host === `localhost:${PORT}`;
  const forwarded = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'tailscale-user-login', 'tailscale-user-name']
    .some((h) => req.headers[h] != null);
  const addr = req.socket && req.socket.remoteAddress;
  const loop = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  return okHost && !forwarded && loop;
}

function submitRender(b, req) {
  const err = (m, status = 400) => { const e = new Error(m); e.status = status; throw e; };
  if (!isLocalRequest(req)) err(`render jobs can only be submitted from this machine itself (http://127.0.0.1:${PORT}), not through a proxy or remote address`, 403);
  const { command, cwd, scriptIndex } = checkRenderCommand(b.command, String(b.project_dir || '').trim());
  const priority = b.priority || 'normal';
  if (!(priority in PRIORITY_RANK)) err('priority must be urgent, normal or background');
  const L = LIMITS.render;
  const timeout = Number(b.timeout_min ?? L.timeoutMin);
  if (!(timeout >= 1 && timeout <= L.maxTimeoutMin)) err(`timeout_min must be 1-${L.maxTimeoutMin} for render jobs`);
  const mem = Number(b.mem_cap_gb ?? L.memCapGb);
  if (!(mem >= 1 && mem <= L.maxMemCapGb)) err(`mem_cap_gb must be 1-${L.maxMemCapGb} for render jobs`);
  const brief = String(b.brief || '').trim() || command.slice(1).join(' ');
  if (brief.length > 100_000) err('brief is over 100,000 characters');
  const title = String(b.title || [path.basename(command[scriptIndex]), ...command.slice(scriptIndex + 1)].join(' '))
    .replace(/^#+\s*/, '').trim().slice(0, 80) || 'render';
  const r = db.prepare(`INSERT INTO jobs (kind, command, title, project_dir, brief, priority, variant, timeout_min, mem_cap_gb,
      submitter, status, position, created_at) VALUES ('render',?,?,?,?,?,'none',?,?,?,'queued',?,?)`)
    .run(JSON.stringify(command), title, cwd, brief, priority, Math.round(timeout), Math.round(mem),
      b.submitter ? String(b.submitter).slice(0, 120) : null, insertPosition(PRIORITY_RANK[priority]), now());
  const id = Number(r.lastInsertRowid);
  log('submit', id, 'render', priority, title);
  events.emit('change', id);
  worker.kick();
  return publicJob(getJob(id));
}

function submit(b, req) {
  const err = (m) => { const e = new Error(m); e.status = 400; throw e; };
  if (!b || typeof b !== 'object') err('JSON body required');
  const kind = b.kind || 'opencode';
  if (kind === 'render') return submitRender(b, req);
  if (kind !== 'opencode') err('kind must be opencode or render');
  const brief = String(b.brief || '').trim();
  if (!brief) err('brief is required');
  if (brief.length > 100_000) err('brief is over 100,000 characters');
  const dir = String(b.project_dir || '').trim();
  if (!dir || !fs.existsSync(dir)) err(`project_dir not found: ${dir}`);
  const top = gitTop(dir);
  if (!top) err(`project_dir is not inside a git repo: ${dir}`);
  const priority = b.priority || 'normal';
  if (!(priority in PRIORITY_RANK)) err('priority must be urgent, normal or background');
  const variant = b.variant || 'none';
  if (!['none', 'low', 'high'].includes(variant)) err('variant must be none, low or high');
  const L = LIMITS.opencode;
  const timeout = Number(b.timeout_min ?? L.timeoutMin);
  if (!(timeout >= 1 && timeout <= L.maxTimeoutMin)) err(`timeout_min must be 1-${L.maxTimeoutMin}`);
  const mem = Number(b.mem_cap_gb ?? L.memCapGb);
  if (!(mem >= 1 && mem <= L.maxMemCapGb)) err(`mem_cap_gb must be 1-${L.maxMemCapGb}`);
  const title = String(b.title || brief.split('\n').find((l) => l.trim()) || 'job')
    .replace(/^#+\s*/, '').slice(0, 80);
  const r = db.prepare(`INSERT INTO jobs (title, project_dir, brief, priority, variant, model, timeout_min, mem_cap_gb,
      submitter, status, position, created_at) VALUES (?,?,?,?,?,?,?,?,?,'queued',?,?)`)
    .run(title, path.resolve(top), brief, priority, variant, b.model || config.defaultModel || null, Math.round(timeout), Math.round(mem),
      b.submitter ? String(b.submitter).slice(0, 120) : null, insertPosition(PRIORITY_RANK[priority]), now());
  const id = Number(r.lastInsertRowid);
  log('submit', id, priority, title);
  events.emit('change', id);
  worker.kick();
  return publicJob(getJob(id));
}

function queuePosition(job) {
  if (job.status !== 'queued') return null;
  return queued().findIndex((j) => j.id === job.id) + 1;
}

function publicJob(j, full = false) {
  if (!j) return null;
  const o = {
    id: j.id, kind: j.kind || 'opencode', command: j.command ? JSON.parse(j.command) : null, title: j.title, status: j.status, priority: j.priority, manual: !!j.manual,
    queue_position: queuePosition(j), project_dir: j.project_dir, variant: j.variant, model: j.model,
    timeout_min: j.timeout_min, mem_cap_gb: j.mem_cap_gb, submitter: j.submitter, attempts: j.attempts,
    created_at: j.created_at, started_at: j.started_at, finished_at: j.finished_at,
    branch: j.branch, worktree: j.worktree, base_commit: j.base_commit, commit: j.commit_sha,
    exit_code: j.exit_code, error: j.error, session_id: j.session_id,
    tokens: j.tokens ? JSON.parse(j.tokens) : null, diffstat: j.diffstat, last_event_at: j.last_event_at,
  };
  if (full) { o.brief = j.brief; o.final_text = j.final_text; }
  return o;
}

function listJobs(limitDone = 30) {
  const running = db.prepare("SELECT * FROM jobs WHERE status='running'").all();
  const recent = db.prepare("SELECT * FROM jobs WHERE status IN ('done','failed','cancelled') ORDER BY finished_at DESC LIMIT ?").all(limitDone);
  return {
    paused: getSetting('paused', false),
    running: running.map((j) => publicJob(j)),
    queued: queued().map((j) => publicJob(j)),
    recent: recent.map((j) => publicJob(j)),
  };
}

function result(id) {
  const j = getJob(id);
  if (!j) return null;
  const o = publicJob(j, true);
  o.diff = null;
  if (j.commit_sha && j.base_commit && j.worktree && fs.existsSync(j.worktree)) {
    try {
      let d = execFileSync('git', ['-C', j.worktree, 'diff', `${j.base_commit}..${j.commit_sha}`],
        { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
      if (d.length > 60_000) d = d.slice(0, 60_000) + `\n... diff truncated (${d.length} chars total); run git diff ${j.base_commit}..${j.branch} in the worktree for the rest`;
      o.diff = d;
    } catch (e) { o.diff = `(could not read diff: ${e.message})`; }
  }
  if (j.kind === 'render') {
    o.log_file = path.join(DATA, 'jobs', String(j.id), 'output.log');
    o.log_tail = worker.logTail(j.id, 8000);
    delete o.final_text;
  } else o.log_file = path.join(DATA, 'jobs', String(j.id), 'events.jsonl');
  return o;
}

function waitFor(id, timeoutS) {
  return new Promise((resolve) => {
    const check = () => { const j = getJob(id); return !j || TERMINAL.has(j.status) ? j : null; };
    const done = check();
    if (done !== null) return resolve(done);
    const onChange = (cid) => { if (cid === id) { const d = check(); if (d !== null) finish(d); } };
    const timer = setTimeout(() => finish(getJob(id)), timeoutS * 1000);
    function finish(j) { clearTimeout(timer); events.off('change', onChange); resolve(j); }
    events.on('change', onChange);
  });
}

function cancel(id) {
  const j = getJob(id);
  if (!j) return null;
  if (j.status === 'queued') updateJob(id, { status: 'cancelled', finished_at: now(), error: 'cancelled before start' });
  else if (j.status === 'running') worker.stop('cancel');
  return publicJob(getJob(id));
}

function runNext(id) {
  const j = getJob(id);
  if (!j || j.status !== 'queued') return publicJob(j);
  const rest = queued().filter((q) => q.id !== id).map((q) => q.id);
  renumber([id, ...rest]);
  updateJob(id, { manual: 1 });
  return publicJob(getJob(id));
}

function reorder(ids, moved) {
  const current = queued().map((j) => j.id);
  const want = ids.map(Number).filter((id) => current.includes(id));
  // Jobs that arrived since the page loaded keep their place at the end.
  const order = [...want, ...current.filter((id) => !want.includes(id))];
  renumber(order);
  if (moved != null && current.includes(Number(moved))) updateJob(Number(moved), { manual: 1 });
  else events.emit('change', null);
  return listJobs();
}

// ---------- worker ----------
const worker = new Worker({ db, DATA, config, log, getJob, updateJob, queued, getSetting, now, renumber });

// ---------- HTTP ----------
function send(res, code, body, type = 'application/json') {
  const data = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 2_000_000) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); } });
    req.on('end', () => {
      if (!s) return resolve({});
      try { resolve(JSON.parse(s)); } catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); }
    });
  });
}

const STATIC = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (req.method === 'GET' && STATIC[p]) {
      const f = path.join(ROOT, 'public', STATIC[p]);
      if (!fs.existsSync(f)) return send(res, 404, 'not found', 'text/plain');
      return send(res, 200, fs.readFileSync(f), MIME[path.extname(f)]);
    }
    if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });

    if (req.method === 'POST') {
      // Block cross-site requests from web pages: require JSON (forces a CORS preflight,
      // which we never answer) and, if the browser sends an Origin, it must be this host.
      const ct = req.headers['content-type'] || '';
      if (!ct.startsWith('application/json')) return send(res, 415, { error: 'Content-Type must be application/json' });
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, { error: 'cross-origin request refused' });
    }

    let m;
    if (req.method === 'GET' && p === '/api/health') {
      const cur = worker.currentId() ? getJob(worker.currentId()) : null;
      return send(res, 200, { ok: true, pid: process.pid, paused: getSetting('paused', false), running: worker.currentId(),
        now: cur ? `#${cur.id} ${cur.title}` : 'idle', queued: queued().length, boot_banner: config.bootBanner });
    }
    if (req.method === 'GET' && p === '/api/jobs') return send(res, 200, listJobs(Number(url.searchParams.get('recent') || 30)));
    if (req.method === 'POST' && p === '/api/jobs') return send(res, 201, submit(await readBody(req), req));
    if (req.method === 'POST' && p === '/api/queue/order') {
      const b = await readBody(req);
      if (!Array.isArray(b.ids)) return send(res, 400, { error: 'ids array required' });
      return send(res, 200, reorder(b.ids, b.moved));
    }
    if (req.method === 'POST' && p === '/api/queue/pause') {
      const b = await readBody(req);
      setSetting('paused', !!b.paused);
      log('paused', !!b.paused);
      events.emit('change', null);
      worker.kick();
      return send(res, 200, { paused: !!b.paused });
    }
    if (req.method === 'POST' && p === '/api/shutdown') {
      send(res, 200, { ok: true });
      return setTimeout(() => shutdown('api'), 100);
    }
    if ((m = p.match(/^\/api\/jobs\/(\d+)(?:\/([a-z-]+))?$/))) {
      const id = Number(m[1]); const action = m[2];
      if (!getJob(id)) return send(res, 404, { error: `no job ${id}` });
      if (req.method === 'GET' && !action) return send(res, 200, publicJob(getJob(id), true));
      if (req.method === 'GET' && action === 'result') return send(res, 200, result(id));
      if (req.method === 'GET' && action === 'activity') return send(res, 200, worker.activity(id, Number(url.searchParams.get('n') || 30)));
      if (req.method === 'GET' && action === 'wait') {
        const t = Math.min(Math.max(Number(url.searchParams.get('timeout') || 300), 1), 900);
        req.socket.setTimeout(0);
        await waitFor(id, t);
        return send(res, 200, result(id));
      }
      if (req.method === 'POST' && action === 'cancel') return send(res, 200, cancel(id));
      if (req.method === 'POST' && action === 'run-next') return send(res, 200, runNext(id));
      if (req.method === 'POST' && action === 'stop-requeue') {
        const j = getJob(id);
        if (j.status !== 'running') return send(res, 409, { error: 'job is not running' });
        worker.stop('requeue');
        return send(res, 200, publicJob(getJob(id)));
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    if (!e.status) log('error', e.stack);
    send(res, e.status || 500, { error: e.message });
  }
});
server.requestTimeout = 0;
server.headersTimeout = 60_000;

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { log(`port ${PORT} in use; another GPU Queue is probably running. Exiting.`); process.exit(0); }
  throw e;
});

server.listen(PORT, '127.0.0.1', () => {
  fs.writeFileSync(path.join(DATA, 'server.pid'), String(process.pid));
  log(`GPU Queue listening on http://127.0.0.1:${PORT} (pid ${process.pid})`);
  worker.recover();
  worker.start();
});

function shutdown(sig) {
  log('shutdown', sig);
  worker.shutdown();
  try { fs.unlinkSync(path.join(DATA, 'server.pid')); } catch {}
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (e) => { log('uncaught', e.stack); });
