// The single worker: runs one job at a time. opencode jobs run in their own git worktree;
// render jobs run one allowed program (checked by server.js) in their working folder.
// Between kinds it frees the GPU: Ollama's model is unloaded before a render job, and
// ComfyUI's models are unloaded before an opencode job.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile, execFileSync } = require('node:child_process');
const config = require('./config.js');

const HANG_MIN = config.hangMinutes;
const HANG_MS = HANG_MIN * 60 * 1000;  // no output at all within this time = hung session start
const MEM_POLL_MS = 15 * 1000;
const RUN_RULES = `

---
## Rules for this run (added by GPU Queue)
- This is an unattended run in a git worktree. Work only inside this folder: any read or write outside it is
  refused automatically and ends the run.
- Do not start servers, watchers or other background processes, and do not use /tmp or %TEMP%.
- Do not commit; GPU Queue commits your changes when you finish.
- When done, reply with a short summary of what you changed and how you checked it.
`;
const OLLAMA_URL = config.ollama.url;
const COMFY_URL = config.comfyUrl; // null = don't touch ComfyUI
const LOG_RING = 300;
const OLLAMA_ENV = config.ollama.env;

function findOpencode() {
  if (config.opencodePath) return config.opencodePath;
  const npm = path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe');
  if (fs.existsSync(npm)) return npm;
  return 'opencode.exe';
}
function findOllama() {
  if (config.ollama.path) return config.ollama.path;
  const p = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe');
  return fs.existsSync(p) ? p : 'ollama.exe';
}

const git = (cwd, args, opts = {}) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...opts }).trim();
const tryGit = (cwd, args) => { try { return git(cwd, args, { stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };

function killTree(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve();
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
  });
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Private bytes of a process and its descendants (for the soft cap and peak reporting).
function treeMemory(rootPid) {
  return new Promise((resolve) => {
    const cmd = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,PrivatePageCount | ConvertTo-Json -Compress';
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd],
      { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 20000 }, (err, out) => {
        if (err) return resolve(null);
        try {
          const procs = JSON.parse(out);
          const kids = new Map();
          for (const p of procs) {
            if (!kids.has(p.ParentProcessId)) kids.set(p.ParentProcessId, []);
            kids.get(p.ParentProcessId).push(p);
          }
          const byId = new Map(procs.map((p) => [p.ProcessId, p]));
          let total = 0; const stack = [rootPid]; const seen = new Set();
          while (stack.length) {
            const id = stack.pop();
            if (seen.has(id)) continue; seen.add(id);
            const p = byId.get(id); if (p) total += Number(p.PrivatePageCount || 0);
            for (const c of kids.get(id) || []) stack.push(c.ProcessId);
          }
          resolve(total);
        } catch { resolve(null); }
      });
  });
}

function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'job';
}

function summarise(e) {
  const t = e.timestamp ? new Date(e.timestamp).toISOString() : null;
  if (e.type === 'tool_use' && e.part) {
    const st = e.part.state || {};
    const inp = st.input || {};
    const target = inp.filePath || inp.command || inp.pattern || inp.path || inp.url || '';
    return { t, kind: 'tool', text: `${e.part.tool} ${String(target).slice(0, 200)}`.trim(), status: st.status };
  }
  if (e.type === 'text' && e.part) return { t, kind: 'text', text: String(e.part.text || '').slice(0, 500) };
  if (e.type === 'error') return { t, kind: 'error', text: JSON.stringify(e.error || e).slice(0, 500) };
  return null;
}

class Worker {
  constructor(ctx) {
    Object.assign(this, ctx);
    this.cur = null;        // { id, child, reason, ... }
    this.busy = false;
    this.opencode = findOpencode();
    this.ollama = findOllama();
  }

  currentId() { return this.cur ? this.cur.id : null; }
  start() { this.timer = setInterval(() => this.tick(), 3000); this.kick(); }
  kick() { setImmediate(() => this.tick()); }

  // After a crash or restart: jobs left "running" go back to the queue in place.
  recover() {
    const rows = this.db.prepare("SELECT * FROM jobs WHERE status='running'").all();
    for (const j of rows) {
      if (j.pid && pidAlive(j.pid)) killTree(j.pid);
      this.updateJob(j.id, { status: 'queued', pid: null, attempts: 0, error: 'requeued after GPU Queue restart' });
      this.log('recover: requeued', j.id);
    }
  }

  async tick() {
    if (this.busy || this.cur) return;
    if (this.getSetting('paused', false)) return;
    const next = this.queued()[0];
    if (!next) return;
    this.busy = true;
    try { await this.run(next); } catch (e) { this.log('worker error', e.stack); }
    finally { this.busy = false; this.cur = null; this.kick(); }
  }

  stop(reason) {
    if (!this.cur) return;
    this.cur.reason = reason;
    this.log('stop', this.cur.id, reason);
    killTree(this.cur.child && this.cur.child.pid);
  }

  shutdown() {
    if (this.cur && this.cur.child) {
      this.cur.reason = 'shutdown';
      try { execFileSync('taskkill', ['/PID', String(this.cur.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {}
      this.updateJob(this.cur.id, { status: 'queued', pid: null, attempts: 0, error: 'requeued: GPU Queue was shut down mid-job' });
    }
  }

  // Last `bytes` of a render job's output.log ('' if none).
  logTail(id, bytes = 8000) {
    const f = path.join(this.DATA, 'jobs', String(id), 'output.log');
    if (!fs.existsSync(f)) return '';
    const size = fs.statSync(f).size;
    const start = Math.max(0, size - bytes);
    const fd = fs.openSync(f, 'r');
    try {
      const b = Buffer.alloc(size - start);
      fs.readSync(fd, b, 0, b.length, start);
      let s = b.toString('utf8');
      if (start > 0) s = s.slice(s.indexOf('\n') + 1);
      return s;
    } finally { fs.closeSync(fd); }
  }

  activity(id, n) {
    if (this.cur && this.cur.id === id) return { id, live: true, events: this.cur.activity.slice(-n) };
    const job = this.getJob(id);
    if (job && job.kind === 'render') {
      const lines = this.logTail(id, 16000).split(/\r?\n|\r/).filter((l) => l.trim());
      return { id, live: false, events: lines.slice(-n).map((text) => ({ t: null, kind: 'log', text: text.slice(0, 500) })) };
    }
    const f = path.join(this.DATA, 'jobs', String(id), 'events.jsonl');
    if (!fs.existsSync(f)) return { id, live: false, events: [] };
    const out = [];
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const s = summarise(JSON.parse(line)); if (s) out.push(s); } catch {}
    }
    return { id, live: false, events: out.slice(-n) };
  }

  async ensureOllama() {
    if (!config.ollama.startIfDown) return;
    const up = async () => {
      try { const r = await fetch(`${OLLAMA_URL}/api/version`, { signal: AbortSignal.timeout(2000) }); return r.ok; }
      catch { return false; }
    };
    if (await up()) return;
    this.log('starting ollama serve');
    const out = fs.openSync(path.join(this.DATA, 'ollama.log'), 'a');
    const p = spawn(this.ollama, ['serve'], {
      detached: true, windowsHide: true, stdio: ['ignore', out, out], env: { ...process.env, ...OLLAMA_ENV },
    });
    p.unref();
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (await up()) return;
    }
    throw new Error('Ollama did not start within 60 s (see data/ollama.log)');
  }

  note(text) {
    this.log('note', this.cur ? this.cur.id : '-', text);
    if (this.cur) this.cur.activity.push({ t: this.now(), kind: 'note', text });
  }

  // Before a render job: unload every model Ollama has loaded (a large coding model can fill the GPU).
  async unloadOllama() {
    if (!config.ollama.unloadBeforeRender) return;
    let ps;
    try {
      const r = await fetch(`${OLLAMA_URL}/api/ps`, { signal: AbortSignal.timeout(3000) });
      if (!r.ok) return;
      ps = await r.json();
    } catch { return; } // Ollama isn't running: nothing to free
    const models = (ps.models || []).map((m) => m.name || m.model).filter(Boolean);
    if (!models.length) return;
    for (const model of models) {
      try {
        await fetch(`${OLLAMA_URL}/api/generate`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, keep_alive: 0 }), signal: AbortSignal.timeout(30000),
        });
      } catch (e) { this.note(`could not unload Ollama model ${model}: ${e.message}`); }
    }
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`${OLLAMA_URL}/api/ps`, { signal: AbortSignal.timeout(3000) });
        const j = await r.json();
        if (!(j.models || []).length) { this.note(`unloaded Ollama ${models.join(', ')} to free the GPU`); return; }
      } catch { return; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    this.note(`Ollama still lists ${models.join(', ')} after 30 s; the GPU may be short of memory`);
  }

  // Before an opencode job: if ComfyUI is running, have it unload its models and free VRAM.
  async freeComfy() {
    if (!COMFY_URL) return;
    try {
      const r = await fetch(`${COMFY_URL}/system_stats`, { signal: AbortSignal.timeout(2000) });
      if (!r.ok) return;
    } catch { return; } // ComfyUI isn't running
    try {
      await fetch(`${COMFY_URL}/free`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unload_models: true, free_memory: true }), signal: AbortSignal.timeout(10000),
      });
      await new Promise((r) => setTimeout(r, 3000)); // ComfyUI frees on its own loop
      this.note('asked ComfyUI to unload its models to free the GPU');
    } catch (e) { this.note(`could not free ComfyUI's models: ${e.message}`); }
  }

  prepareWorktree(job) {
    const top = job.project_dir;
    const base = git(top, ['rev-parse', 'HEAD']);
    const wt = path.join(this.DATA, 'worktrees', `${slug(path.basename(top))}-${job.id}`);
    const branch = `gpuq/${job.id}-${slug(job.title)}`;
    if (fs.existsSync(wt)) {
      tryGit(top, ['worktree', 'remove', '--force', wt]);
      fs.rmSync(wt, { recursive: true, force: true });
    }
    tryGit(top, ['worktree', 'prune']);
    tryGit(top, ['branch', '-D', branch]);
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    git(top, ['worktree', 'add', '-b', branch, wt, base], { stdio: ['ignore', 'pipe', 'pipe'] });
    // Keep briefs out of git: .tasks/ goes in the repo's shared info/exclude.
    const common = path.resolve(wt, git(wt, ['rev-parse', '--git-common-dir']));
    const ex = path.join(common, 'info', 'exclude');
    fs.mkdirSync(path.dirname(ex), { recursive: true });
    const cur = fs.existsSync(ex) ? fs.readFileSync(ex, 'utf8') : '';
    if (!/^\.tasks\/?\s*$/m.test(cur)) fs.appendFileSync(ex, `${cur && !cur.endsWith('\n') ? '\n' : ''}.tasks/\n`);
    fs.mkdirSync(path.join(wt, '.tasks'), { recursive: true });
    fs.writeFileSync(path.join(wt, '.tasks', `${job.id}.md`), job.brief + RUN_RULES);
    return { base, wt, branch };
  }

  // One opencode process. Resolves with { code, reason, stats }.
  runOpencode(job, wt, jobDir, attempt) {
    return new Promise((resolve) => {
      const args = ['run', `Do the task described in .tasks/${job.id}.md (read it first).`,
        '--dir', wt, '--title', `gpuq-${job.id} ${job.title}`.slice(0, 100), '--format', 'json'];
      if (job.variant !== 'low') args.push('--variant', job.variant);
      if (job.model) args.push('--model', job.model);
      const evOut = fs.createWriteStream(path.join(jobDir, attempt > 1 ? `events.attempt${attempt}.jsonl` : 'events.jsonl'));
      const errOut = fs.createWriteStream(path.join(jobDir, 'stderr.txt'), { flags: 'a' });
      // run-in-job.ps1 puts opencode in a Windows Job Object: everything it starts dies with the run,
      // and the job has a hard memory limit (cap + 2 GB; the 15 s poll below kills at the cap with a clear error).
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'run-in-job.ps1')], {
        cwd: wt, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GPUQ_EXE: this.opencode, GPUQ_ARGS: JSON.stringify(args), GPUQ_JOB_MEM_MB: String((job.mem_cap_gb + 2) * 1024) },
      });
      const cur = this.cur;
      cur.child = child; cur.reason = cur.reason || null;
      this.updateJob(job.id, { pid: child.pid });
      this.log('spawn', job.id, 'attempt', attempt, 'pid', child.pid);

      const stats = { steps: 0, output: 0, reasoning: 0, peak_context: 0, finish: null, errors: [], peak_mem_mb: 0 };
      let gotOutput = false; let buf = ''; let lastDbWrite = 0; let finalText = null; let sessionId = null;

      child.stdout.on('data', (chunk) => {
        evOut.write(chunk);
        gotOutput = true;
        buf += chunk.toString('utf8');
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line) continue;
          let e; try { e = JSON.parse(line); } catch { continue; }
          if (e.sessionID && !sessionId) { sessionId = e.sessionID; this.updateJob(job.id, { session_id: sessionId }); }
          if (e.type === 'step_finish' && e.part) {
            stats.steps++;
            const tk = e.part.tokens || {};
            stats.output += tk.output || 0; stats.reasoning += tk.reasoning || 0;
            stats.peak_context = Math.max(stats.peak_context, tk.total || 0);
            stats.finish = e.part.reason || null;
          }
          if (e.type === 'text' && e.part && e.part.text) finalText = e.part.text;
          if (e.type === 'error') stats.errors.push(JSON.stringify(e.error || e).slice(0, 1000));
          const s = summarise(e);
          if (s) { cur.activity.push(s); if (cur.activity.length > 300) cur.activity.shift(); }
          if (Date.now() - lastDbWrite > 5000) {
            lastDbWrite = Date.now();
            this.updateJob(job.id, { last_event_at: this.now(), tokens: JSON.stringify(stats) });
          }
        }
      });
      child.stderr.on('data', (c) => errOut.write(c));

      const hang = setTimeout(() => { if (!gotOutput) { cur.reason = 'hang'; killTree(child.pid); } }, HANG_MS);
      const limit = setTimeout(() => { cur.reason = cur.reason || 'timeout'; killTree(child.pid); }, job.timeout_min * 60 * 1000);
      const memTimer = setInterval(async () => {
        const bytes = await treeMemory(child.pid);
        if (bytes == null) return;
        const mb = Math.round(bytes / 1048576);
        stats.peak_mem_mb = Math.max(stats.peak_mem_mb, mb);
        if (mb > job.mem_cap_gb * 1024) {
          this.log('memory cap hit', job.id, `${mb} MB`);
          cur.reason = cur.reason || 'memory';
          killTree(child.pid);
        }
      }, MEM_POLL_MS);
      // Permission auto-rejects end a headless run quietly; catch them for a clear error.
      child.stderr.on('data', (c) => {
        const m = /permission requested: ([^;\n]+); auto-rejecting/.exec(c.toString('utf8'));
        if (m) stats.errors.push(`opencode asked for permission (${m[1].trim()}) and headless runs refuse it, which ends the run. Keep the task inside the project folder.`);
      });

      let settled = false;
      const finish = (code) => {
        if (settled) return; settled = true;
        clearTimeout(hang); clearTimeout(limit); clearInterval(memTimer);
        evOut.end(); errOut.end();
        resolve({ code, reason: cur.reason, stats, finalText });
      };
      child.on('error', (e) => { stats.errors.push(`spawn failed: ${e.message}`); finish(-1); });
      child.on('exit', (code) => finish(code));
    });
  }

  commitResult(job, wt, base) {
    tryGit(wt, ['add', '-A', '--', '.', ':(exclude).tasks']);
    let changed = false;
    try { git(wt, ['diff', '--cached', '--quiet'], { stdio: 'ignore' }); } catch { changed = true; }
    if (changed) {
      const env = { ...process.env, GIT_AUTHOR_NAME: 'opencode (GPU Queue)', GIT_AUTHOR_EMAIL: 'gpu-queue@localhost',
        GIT_COMMITTER_NAME: 'opencode (GPU Queue)', GIT_COMMITTER_EMAIL: 'gpu-queue@localhost' };
      git(wt, ['commit', '--no-verify', '-q', '-m', `gpuq job ${job.id}: ${job.title}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    }
    const head = git(wt, ['rev-parse', 'HEAD']);
    if (head === base) return { commit_sha: null, diffstat: 'no changes' };
    return { commit_sha: head, diffstat: git(wt, ['diff', '--stat', `${base}..${head}`]) };
  }

  // One render command inside the same Job Object launcher. Resolves with { code, reason, stats }.
  runCommand(job, jobDir) {
    return new Promise((resolve) => {
      const [exe, ...args] = JSON.parse(job.command);
      const out = fs.createWriteStream(path.join(jobDir, 'output.log'), { flags: 'a' });
      out.write(`---- ${this.now()} GPU Queue job ${job.id}: ${[exe, ...args].join(' ')}\n---- in ${job.project_dir}\n`);
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'run-in-job.ps1')], {
        cwd: job.project_dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', GPUQ_JOB_ID: String(job.id),
          GPUQ_EXE: exe, GPUQ_ARGS: JSON.stringify(args), GPUQ_JOB_MEM_MB: String((job.mem_cap_gb + 2) * 1024) },
      });
      const cur = this.cur;
      cur.child = child;
      this.updateJob(job.id, { pid: child.pid, attempts: 1 });
      this.log('spawn', job.id, 'render pid', child.pid);

      const stats = { peak_mem_mb: 0, lines: 0 };
      let lastDbWrite = 0;
      const bufs = { out: '', err: '' };
      const onData = (key) => (chunk) => {
        out.write(chunk);
        bufs[key] += chunk.toString('utf8');
        const parts = bufs[key].split(/\r?\n|\r/);
        bufs[key] = parts.pop();
        for (const line of parts) {
          if (!line.trim()) continue;
          stats.lines++;
          cur.activity.push({ t: this.now(), kind: 'log', text: line.slice(0, 500) });
          if (cur.activity.length > LOG_RING) cur.activity.shift();
        }
        if (Date.now() - lastDbWrite > 5000) {
          lastDbWrite = Date.now();
          this.updateJob(job.id, { last_event_at: this.now(), tokens: JSON.stringify(stats) });
        }
      };
      child.stdout.on('data', onData('out'));
      child.stderr.on('data', onData('err'));

      const limit = setTimeout(() => { cur.reason = cur.reason || 'timeout'; killTree(child.pid); }, job.timeout_min * 60 * 1000);
      const memTimer = setInterval(async () => {
        const bytes = await treeMemory(child.pid);
        if (bytes == null) return;
        const mb = Math.round(bytes / 1048576);
        stats.peak_mem_mb = Math.max(stats.peak_mem_mb, mb);
        if (mb > job.mem_cap_gb * 1024) {
          this.log('memory cap hit', job.id, `${mb} MB`);
          cur.reason = cur.reason || 'memory';
          killTree(child.pid);
        }
      }, MEM_POLL_MS);

      let settled = false;
      const finish = (code, spawnError) => {
        if (settled) return; settled = true;
        clearTimeout(limit); clearInterval(memTimer);
        for (const k of ['out', 'err']) if (bufs[k].trim()) cur.activity.push({ t: this.now(), kind: 'log', text: bufs[k].slice(0, 500) });
        out.end(`\n---- ${this.now()} exit code ${code}\n`);
        resolve({ code, reason: cur.reason, stats, spawnError });
      };
      child.on('error', (e) => finish(-1, `spawn failed: ${e.message}`));
      child.on('exit', (code) => finish(code));
    });
  }

  async runRender(job, jobDir) {
    try {
      await this.unloadOllama();
      if (this.cur.reason) throw new Error('stopped before start');
    } catch (e) {
      return this.finishWith(job, null, null, { reason: this.cur.reason, setupError: e.message });
    }
    const outcome = await this.runCommand(job, jobDir);
    return this.finishWith(job, null, outcome, {});
  }

  async run(job) {
    const jobDir = path.join(this.DATA, 'jobs', String(job.id));
    fs.mkdirSync(jobDir, { recursive: true });
    this.cur = { id: job.id, child: null, reason: null, activity: [] };
    this.updateJob(job.id, { status: 'running', started_at: this.now(), finished_at: null, error: null, exit_code: null });
    this.log('start', job.id, job.kind || 'opencode', job.title);
    if (job.kind === 'render') return this.runRender(job, jobDir);

    let wtInfo;
    try {
      await this.freeComfy();
      await this.ensureOllama();
      if (this.cur.reason) throw new Error('stopped before start');
    } catch (e) {
      return this.finishWith(job, null, null, { reason: this.cur.reason, setupError: e.message });
    }

    let outcome;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try { wtInfo = this.prepareWorktree(job); }
      catch (e) { return this.finishWith(job, null, null, { reason: this.cur.reason, setupError: `worktree setup failed: ${e.stderr || e.message}` }); }
      this.updateJob(job.id, { attempts: attempt, base_commit: wtInfo.base, branch: wtInfo.branch, worktree: wtInfo.wt });
      outcome = await this.runOpencode(job, wtInfo.wt, jobDir, attempt);
      if (outcome.reason === 'hang' && attempt === 1) {
        this.log(`hang: no output in ${HANG_MIN} min, retrying`, job.id);
        this.cur.reason = null; this.cur.activity = [];
        continue;
      }
      break;
    }
    return this.finishWith(job, wtInfo, outcome, {});
  }

  finishWith(job, wtInfo, outcome, { reason, setupError }) {
    reason = reason || (outcome && outcome.reason);
    const base = { pid: null, finished_at: this.now() };
    if (reason === 'requeue' || reason === 'shutdown') {
      const rest = this.queued().filter((q) => q.id !== job.id).map((q) => q.id);
      this.updateJob(job.id, { status: 'queued', pid: null, attempts: 0, finished_at: null, manual: reason === 'requeue' ? 1 : job.manual,
        error: reason === 'requeue' ? 'stopped by hand and requeued; will restart from scratch' : 'requeued: shutdown' });
      // Second place: whatever is next (e.g. a job just given "Run next") goes first.
      if (reason === 'requeue') this.renumber([...rest.slice(0, 1), job.id, ...rest.slice(1)]);
      this.log('requeued', job.id);
      return;
    }
    if (setupError) {
      this.updateJob(job.id, { ...base, status: reason === 'cancel' ? 'cancelled' : 'failed', error: setupError });
      this.log('failed', job.id, setupError);
      return;
    }
    if (job.kind === 'render') {
      const { code, stats, spawnError } = outcome;
      const lastLine = (this.logTail(job.id, 4000).split(/\r?\n|\r/).filter((l) => l.trim() && !l.startsWith('---- ')).pop() || '').slice(0, 300);
      let status = 'done'; let error = null;
      if (reason === 'cancel') { status = 'cancelled'; error = 'cancelled while running'; }
      else if (reason === 'timeout') { status = 'failed'; error = `timed out after ${job.timeout_min} min`; }
      else if (reason === 'memory') { status = 'failed'; error = `memory cap of ${job.mem_cap_gb} GB exceeded (peak ${stats.peak_mem_mb} MB)`; }
      else if (spawnError) { status = 'failed'; error = spawnError; }
      else if (code !== 0) { status = 'failed'; error = `exited with code ${code}${lastLine ? `: ${lastLine}` : ''}`; }
      this.updateJob(job.id, { ...base, status, error, exit_code: code, tokens: JSON.stringify(stats) });
      this.log('finished', job.id, status, error || '');
      return;
    }
    const { code, stats, finalText } = outcome;
    let commit = { commit_sha: null, diffstat: null };
    try { commit = this.commitResult(job, wtInfo.wt, wtInfo.base); }
    catch (e) { stats.errors.push(`commit failed: ${e.stderr || e.message}`); }

    let status = 'done'; let error = null;
    if (reason === 'cancel') { status = 'cancelled'; error = 'cancelled while running'; }
    else if (reason === 'hang') { status = 'failed'; error = `opencode produced no output in ${HANG_MIN} min, twice (hung at session start)`; }
    else if (reason === 'timeout') { status = 'failed'; error = `timed out after ${job.timeout_min} min`; }
    else if (reason === 'memory') { status = 'failed'; error = `memory cap of ${job.mem_cap_gb} GB exceeded (peak ${stats.peak_mem_mb} MB)`; }
    else if (code !== 0) { status = 'failed'; error = `opencode exited with code ${code}`; }
    else if (stats.errors.length) { status = 'failed'; error = stats.errors[0]; }
    else if (stats.finish === 'length') { status = 'failed'; error = 'model hit its output limit (finish=length); try --variant none or a smaller brief'; }
    else if (stats.finish && stats.finish !== 'stop') { status = 'failed'; error = `last step ended with finish=${stats.finish}`; }

    this.updateJob(job.id, {
      ...base, status, error, exit_code: code, tokens: JSON.stringify(stats), final_text: finalText,
      commit_sha: commit.commit_sha, diffstat: commit.diffstat,
    });
    this.log('finished', job.id, status, error || '', commit.diffstat ? commit.diffstat.split('\n').pop() : '');
  }
}

module.exports = { Worker };
