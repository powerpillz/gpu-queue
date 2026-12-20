// MCP server (stdio) for GPU Queue. Thin wrapper over the HTTP API on 127.0.0.1:<port>.
// If the queue server isn't running, the first tool call starts it in the background.
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const config = require('./config.js');

const PORT = config.port;
const L = config.limits;
const BASE = `http://127.0.0.1:${PORT}`;

async function api(method, p, body, timeoutMs = 15000) {
  const r = await fetch(BASE + p, {
    method, signal: AbortSignal.timeout(timeoutMs),
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

async function healthy() {
  try { await api('GET', '/api/health', null, 1500); return true; } catch { return false; }
}

async function ensureServer() {
  if (await healthy()) return;
  const data = config.dataDir;
  fs.mkdirSync(data, { recursive: true });
  const out = fs.openSync(path.join(data, 'server.out.log'), 'a');
  const p = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    cwd: __dirname, detached: true, windowsHide: true, stdio: ['ignore', out, out],
  });
  p.unref();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await healthy()) return;
  }
  throw new Error(`GPU Queue server did not start (see ${path.join(data, 'server.out.log')} and server.log)`);
}

const TOOLS = [
  {
    name: 'submit',
    description: 'Queue a job for the local GPU (one job at a time). Two kinds. ' +
      'kind "render": run a GPU script (e.g. text-to-speech, Whisper, a ComfyUI workflow) — give command ' +
      '[program, flags..., script.py, args...] and project_dir as the working folder. Only programs, script folders and working folders listed in ' +
      `the queue's render allowlist (${config.renderConfig}) are accepted, a .py script only (no -c/-m), and only from this machine. ` +
      'The queue unloads Ollama\'s models first. No git: outputs land wherever the script writes them; result gives exit code and log_tail. ' +
      `Defaults: ${L.render.timeoutMin} min, ${L.render.memCapGb} GB RAM cap. Long-lived servers (e.g. ComfyUI itself) should be started outside the queue: a job's processes are killed when it ends. ` +
      'kind "opencode" (default): an opencode coding job on the model opencode is set up to use (e.g. a local Ollama model). ' +
      'Returns at once with the job id; then call wait or status. The job runs in a fresh git worktree on branch gpuq/<id>-..., ' +
      'branched from the project\'s current HEAD (uncommitted changes are NOT included, so commit first). Changes are committed on that branch ' +
      'and never merged: review the diff with result, then merge or cherry-pick it yourself. ' +
      'Write briefs that are small and self-contained: goal, exact files, function signatures, behaviour and edge cases, tests to write, acceptance check. ' +
      'Keep each brief to about 3 files.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['opencode', 'render'], description: 'Default opencode.' },
        project_dir: { type: 'string', description: 'opencode: absolute path to the project (must be inside a git repo). render: the working folder (must be inside one of the allowlist\'s cwd_roots).' },
        command: { type: 'array', items: { type: 'string' }, description: 'render only: [program, flags..., script.py, args...], e.g. ["C:\\\\ai\\\\venv\\\\Scripts\\\\python.exe", "-I", "C:\\\\ai\\\\scripts\\\\tts.py", "--text", "hello"]. Relative paths resolve against project_dir.' },
        brief: { type: 'string', description: 'opencode (required): the full task brief in markdown, written to .tasks/<id>.md in the worktree. render (optional): a note on what the step is for.' },
        title: { type: 'string', description: 'Short title for the queue page (default: first line of the brief).' },
        priority: { type: 'string', enum: ['urgent', 'normal', 'background'], description: 'Default normal. The user can reorder the queue by hand on the queue page, and their order wins.' },
        variant: { type: 'string', enum: ['none', 'low', 'high'], description: 'Thinking level. Default none (best for implementation briefs). high only for hard debugging.' },
        timeout_min: { type: 'number', description: `Time limit in minutes once running. opencode 1-${L.opencode.maxTimeoutMin}, default ${L.opencode.timeoutMin}; render 1-${L.render.maxTimeoutMin}, default ${L.render.timeoutMin}.` },
        mem_cap_gb: { type: 'number', description: `System RAM cap in GB for the job and everything it spawns. opencode 1-${L.opencode.maxMemCapGb}, default ${L.opencode.memCapGb}; render 1-${L.render.maxMemCapGb}, default ${L.render.memCapGb}.` },
        model: { type: 'string', description: 'Optional opencode model id, e.g. ollama/qwen3:32b. Leave unset for the default.' },
        submitter: { type: 'string', description: 'Who is submitting, e.g. the project or session name, shown on the queue page.' },
      },
      required: ['project_dir'],
    },
  },
  {
    name: 'status',
    description: 'Status of one job: queued (with queue position), running, done, failed or cancelled, plus tokens and recent activity.',
    inputSchema: { type: 'object', properties: { job_id: { type: 'number' } }, required: ['job_id'] },
  },
  {
    name: 'list',
    description: 'The whole queue: the running job, queued jobs in run order, and recent finished jobs.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'result',
    description: 'Full result of a job. opencode: status, error, branch, worktree path, commit, diffstat, diff (truncated at 60K chars), final message and token use. render: status, error, exit_code, log_tail (last 8K of output) and log_file.',
    inputSchema: { type: 'object', properties: { job_id: { type: 'number' } }, required: ['job_id'] },
  },
  {
    name: 'cancel',
    description: 'Cancel a job. A queued job is removed; a running job is killed (its partial changes stay on its branch).',
    inputSchema: { type: 'object', properties: { job_id: { type: 'number' } }, required: ['job_id'] },
  },
  {
    name: 'wait',
    description: 'Block until a job finishes or the timeout passes, then return the same as result. Call again if it is still queued or running.',
    inputSchema: {
      type: 'object',
      properties: { job_id: { type: 'number' }, timeout_s: { type: 'number', description: 'Max seconds to wait (default 300, max 900).' } },
      required: ['job_id'],
    },
  },
];

async function callTool(name, a) {
  await ensureServer();
  const id = Number(a.job_id);
  switch (name) {
    case 'submit': {
      const j = await api('POST', '/api/jobs', a);
      return { ...j, note: `Queued as job ${j.id} at position ${j.queue_position}. Queue page: ${BASE}/` };
    }
    case 'status': {
      const j = await api('GET', `/api/jobs/${id}`);
      delete j.brief;
      const act = await api('GET', `/api/jobs/${id}/activity?n=8`);
      return { ...j, recent_activity: act.events };
    }
    case 'list': return api('GET', '/api/jobs?recent=10');
    case 'result': return api('GET', `/api/jobs/${id}/result`);
    case 'cancel': return api('POST', `/api/jobs/${id}/cancel`, {});
    case 'wait': {
      const t = Math.min(Math.max(Number(a.timeout_s || 300), 1), 900);
      return api('GET', `/api/jobs/${id}/wait?timeout=${t}`, null, (t + 30) * 1000);
    }
    default: throw new Error(`unknown tool ${name}`);
  }
}

// ---------- JSON-RPC over stdio ----------
function reply(id, result, error) {
  const msg = { jsonrpc: '2.0', id };
  if (error) msg.error = error; else msg.result = result;
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notification
  try {
    if (method === 'initialize') {
      return reply(id, {
        protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'gpu-queue', version: '0.1.0' },
        instructions: 'GPU Queue runs jobs on this machine\'s GPU, one at a time: opencode coding jobs and render jobs (allowlisted GPU scripts such as TTS, Whisper or ComfyUI workflows). Use it instead of running opencode or a GPU render step directly, so jobs never fight over the GPU. submit returns at once; then wait (repeat if still running). For opencode jobs, review the diff with result before merging the job\'s branch; for render jobs, check exit status and log_tail, then the files the script wrote.',
      });
    }
    if (method === 'ping') return reply(id, {});
    if (method === 'tools/list') return reply(id, { tools: TOOLS });
    if (method === 'tools/call') {
      try {
        const out = await callTool(params.name, params.arguments || {});
        return reply(id, { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
      } catch (e) {
        return reply(id, { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
      }
    }
    reply(id, null, { code: -32601, message: `Method not found: ${method}` });
  } catch (e) {
    reply(id, null, { code: -32603, message: e.message });
  }
}

let buf = '';
process.stdin.on('data', (c) => {
  buf += c.toString('utf8');
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
});
process.stdin.on('end', () => process.exit(0));
