# GPU Queue

**A one-at-a-time job queue for the GPU in your Windows PC, built for AI coding agents.**

If you run a large local model (for example a 27–32B coding model in Ollama with a long context), it fills a
24 GB card on its own. Start a second GPU job (another agent's model, a ComfyUI render, text-to-speech, Whisper)
and something runs out of VRAM. GPU Queue puts every GPU job in one line and runs them one at a time:

- **opencode coding jobs.** An agent (Claude Code, or anything else that speaks MCP or HTTP) hands a task brief
  to [opencode](https://opencode.ai) running on your local model. Each job runs in its own **git worktree and
  branch**. The queue commits the result there and never merges it: the agent that submitted the job reviews the
  diff and merges it itself.
- **Render jobs.** Run allowlisted Python scripts that use the GPU (ComfyUI workflows, TTS, Whisper, upscaling),
  in the same line as the coding jobs.
- **It frees the GPU between kinds of job.** It unloads Ollama's models before a render job, and asks ComfyUI to
  unload its models before a coding job.
- **A queue page you can use from your phone.** Drag to reorder, "Run next", pause after the current job,
  "Stop & requeue", cancel, live activity. It works with touch, and it looks like a 90s hacker terminal.
- **Containment.** Every job runs inside a Windows Job Object, so everything it starts is killed when the job
  ends. Each job also has a hard memory cap, a time limit, and hang detection.
- **No dependencies.** Plain Node.js 24 (built-in `node:sqlite`), a few hundred lines per file, nothing to
  `npm install`.

![Queue page](docs/screenshot.png)

## Contents
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Connect an AI agent (MCP)](#connect-an-ai-agent-mcp)
- [Configuration](#configuration)
- [Render jobs](#render-jobs)
- [Using it from another device](#using-it-from-another-device)
- [How a coding job runs](#how-a-coding-job-runs)
- [Queue order](#queue-order)
- [HTTP API](#http-api)
- [Security](#security)
- [Tests](#tests)
- [Troubleshooting](#troubleshooting)
- [Limitations](#limitations)

## Requirements
- **Windows 10 or 11.** The job containment uses Windows Job Objects, `taskkill` and PowerShell 5.1, which
  ships with Windows. Linux and macOS are not supported (see [Limitations](#limitations)).
- **Node.js 24 or newer** ([nodejs.org](https://nodejs.org)). GPU Queue uses the built-in `node:sqlite`.
- **Git** on PATH.
- For coding jobs:
  - **[opencode](https://opencode.ai)** (`npm install -g opencode-ai`), set up with the model you want jobs to
    use. With Ollama, add it as a provider in your opencode config and pick a default model. Run
    `opencode run "say hi"` in any folder once to check it works headless.
  - **[Ollama](https://ollama.com)**, if your model runs there. The queue starts `ollama serve` itself when a
    job needs it and Ollama isn't running.
- For render jobs: the Python environments your GPU scripts already use.
- Optional: **[ComfyUI](https://github.com/comfyanonymous/ComfyUI)**. If it is running, the queue frees its
  VRAM before coding jobs.

## Quick start
```powershell
git clone https://github.com/powerpillz/gpu-queue.git
cd gpu-queue
.\start.ps1
```
Open **http://127.0.0.1:8089**. `start.ps1` runs the server in the background and does nothing if it is already
running. `.\stop.ps1` stops it; a job that is running when you stop it goes back to the queue and restarts from
scratch next time. You can also run it in the foreground with `npm start` (or `node server.js`).

If PowerShell refuses to run the scripts, allow local scripts for your user once:
`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

Try a job from PowerShell. Any git repo will do; the job works on its **committed** HEAD:
```powershell
$body = @{ project_dir = 'C:\code\my-project'; brief = 'Add a README section that explains how to run the tests.' } | ConvertTo-Json
Invoke-RestMethod http://127.0.0.1:8089/api/jobs -Method Post -ContentType 'application/json' -Body $body
```
Watch it on the queue page. When it finishes, the changes are on branch `gpuq/<id>-...` in the project (the
worktree is under `data\worktrees`). Review and merge it like any other branch.

Nothing starts GPU Queue at logon. Either run `start.ps1` when you want it (for example, before using the page
from your phone), or let the MCP server start it on the first tool call (below).

## Connect an AI agent (MCP)
`mcp.js` is a stdio [MCP](https://modelcontextprotocol.io) server with six tools: `submit`, `status`, `list`,
`result`, `cancel` and `wait`. It starts the queue server in the background if it isn't running.

**Claude Code** (available in every project, for your user):
```powershell
claude mcp add --scope user gpu-queue -- node "C:\path\to\gpu-queue\mcp.js"
```
Remove it with `claude mcp remove gpu-queue -s user`. Sessions that were already open need `/mcp` to reconnect,
or a restart, before they see it.

**Other MCP clients** (Claude Desktop, Cursor, VS Code, etc.) use the usual JSON entry:
```json
{
  "mcpServers": {
    "gpu-queue": { "command": "node", "args": ["C:\\path\\to\\gpu-queue\\mcp.js"] }
  }
}
```

**Tell your agents to use it.** Put something like this in your global `CLAUDE.md` or `AGENTS.md`:
```markdown
## GPU work goes through GPU Queue
- Never run opencode, Ollama models or GPU render scripts directly. Submit them with the gpu-queue MCP tools,
  then `wait` (call it again while the job is still queued or running).
- Coding jobs: commit first (the job starts from the committed HEAD). Write a small, self-contained brief: the
  goal, the exact files, behaviour and edge cases, the tests to write, and how to check the result. Keep it to
  about 3 files. When it is done, review the diff with `result` and merge the `gpuq/...` branch yourself.
- Render jobs: `kind: "render"`, `command: [python.exe, script.py, args...]`, `project_dir` = working folder.
  Check `exit_code` and `log_tail`, then the files the script wrote.
```

## Configuration
Everything works without configuration. To change something, copy `config.example.json` to `config.json` and
keep only the keys you change. Environment variables override the file. Restart the queue after a change.

| Key | Env var | Default | What it does |
|---|---|---|---|
| `port` | `GPUQ_PORT` | `8089` | Port for the page and API (always bound to 127.0.0.1) |
| `dataDir` | `GPUQ_DATA` | `data` | Database, logs and job worktrees |
| `renderConfig` | `GPUQ_RENDER_CONFIG` | `render-commands.json` | The render allowlist (see below) |
| `opencodePath` | `GPUQ_OPENCODE` | found automatically | Path to `opencode.exe` if the global npm folder and PATH don't have it |
| `defaultModel` | | opencode's default | Model for jobs that don't name one, e.g. `ollama/qwen3:32b` |
| `ollama.url` | `GPUQ_OLLAMA_URL` | `http://127.0.0.1:11434` | Where Ollama listens |
| `ollama.path` | `GPUQ_OLLAMA` | found automatically | Path to `ollama.exe` |
| `ollama.startIfDown` | | `true` | Start `ollama serve` before a coding job if it isn't running. Set `false` if you don't use Ollama, or run it as a service |
| `ollama.env` | | flash attention, q8_0 KV cache, 64K context | Environment for the `ollama serve` the queue starts |
| `ollama.unloadBeforeRender` | | `true` | Unload Ollama's models before a render job |
| `comfyUrl` | `GPUQ_COMFY_URL` | `http://127.0.0.1:8188` | ComfyUI to free before coding jobs; `false` turns this off |
| `bootBanner` | | `GPU-Q BIOS v4.20 ...` | First line of the queue page's boot-sequence header, e.g. your PC and GPU name (decoration only) |
| `hangMinutes` | | `3` | No output from opencode in this time = hung start: kill it and retry once |
| `limits.opencode` | | 30 min (max 240), 8 GB RAM (max 64) | Default and maximum time limit and RAM cap for coding jobs |
| `limits.render` | | 60 min (max 720), 16 GB RAM (max 64) | The same for render jobs |

The RAM cap is system memory for the job and every process it starts, not VRAM. The queue checks it every 15 s
and kills the job at the cap with a clear error. The Job Object adds a hard limit 2 GB above it as a backstop.

## Render jobs
Render jobs run a program on your PC, so they are **off until you list exactly what may run**. Copy
`render-commands.example.json` to `render-commands.json` and edit it:

```json
{
  "cwd_roots": ["C:\\ai\\projects"],
  "programs": [
    { "name": "tts-python", "exe": "C:\\ai\\tts-env\\Scripts\\python.exe", "script_roots": ["C:\\ai\\scripts"] }
  ]
}
```

A render job is accepted only if all of these hold:
- the program is one of `programs[].exe` (exact path);
- interpreter flags are only `-I -s -S -u -B -E`, so `-c` and `-m` are refused;
- the script is a `.py` file inside that program's `script_roots` (symlinks and `..` are resolved first);
- the working folder (`project_dir`) is inside `cwd_roots`;
- the request comes from this machine. A render submit through a proxy or a remote address gets 403.

Submit one:
```json
{ "kind": "render", "project_dir": "C:\\ai\\projects\\audiobook",
  "command": ["C:\\ai\\tts-env\\Scripts\\python.exe", "-I", "C:\\ai\\scripts\\tts.py", "--voice", "narrator", "chapter-03.txt"] }
```
There is no git involved: the script writes its files wherever it normally does. Output (stdout and stderr) streams
to the page and to `data\jobs\<id>\output.log`. `result` returns `exit_code` and `log_tail` (the last 8 KB).
Exit code 0 means done; anything else is failed, with the last output line as the error.
`PYTHONUNBUFFERED`, `PYTHONUTF8` and `GPUQ_JOB_ID` are set for the script.

Start long-lived servers such as ComfyUI yourself, not as a job: everything a job starts is killed when it ends.
ComfyUI uses little VRAM until a workflow loads models, and the queue frees them before coding jobs.

## Using it from another device
The server only listens on 127.0.0.1. To use the page from your phone or laptop, put a private proxy in front of
it, for example [Tailscale Serve](https://tailscale.com/kb/1312/serve) (HTTPS inside your tailnet only):
```powershell
tailscale serve --bg --https=8089 http://127.0.0.1:8089
```
Turn it off with `tailscale serve --https=8089 off`. From another device you can watch, reorder, pause and
cancel jobs, and submit coding jobs through the API. **Render jobs are refused through any proxy**, because they
run programs on the PC.

Don't expose it to the public internet: the queue has no login (see [Security](#security)).

## How a coding job runs
1. If ComfyUI is running, it is asked to unload its models. If Ollama isn't running, it is started.
2. A git worktree `data\worktrees\<repo>-<id>` is made on branch `gpuq/<id>-<title>`, from the project's
   **committed** HEAD. Uncommitted changes are not included.
3. The brief is written to `.tasks\<id>.md` in the worktree, with a short "Rules for this run" footer: stay in
   the folder, don't start servers or background processes, don't commit. `.tasks/` is added to the repo's
   `.git/info/exclude`, so it never shows up in `git status`.
4. `opencode run "Do the task described in .tasks/<id>.md" --format json` runs headless inside a Job Object
   (`run-in-job.ps1`).
5. Checks while it runs: hang (no output within `hangMinutes`: kill and retry once), time limit, RAM cap.
   Headless opencode refuses permission requests (for example a path outside the project). That ends the run
   quietly, so the queue reports it as the job's error.
6. When opencode finishes, the changes are committed on the job branch as `opencode (GPU Queue)`, and the queue
   records the diffstat, token use, final message and exit status. **It never merges.**

A job is marked failed if opencode exits non-zero, a permission was refused, the model hit its output limit, or
the last step didn't finish normally. Per-job logs are in `data\jobs\<id>\` (`events.jsonl`, `stderr.txt`);
the server log is `data\server.log`.

## Queue order
- Submitters choose `urgent`, `normal` or `background`. A new job goes after the last queued job of the same or
  higher priority, and **never above a job you placed by hand** (by dragging it or with "Run next").
- **Run next** moves a job to the top and pins it there.
- **Pause after this job** stops new jobs from starting; the running job finishes.
- **Stop & requeue** kills the running job and puts it back in **second** place, so whatever is next runs first.
  It restarts from scratch later. To rush a job: "Run next" on it, then "Stop & requeue" on the running one.
- **Cancel** removes a queued job or kills a running one. Partial changes stay on the job's branch.

## HTTP API
Base URL `http://127.0.0.1:8089`. POSTs need `Content-Type: application/json`, and cross-origin POSTs are refused.

| Method | Path | |
|---|---|---|
| GET | `/api/health` | `{ok, pid, paused, running, now, queued}` |
| GET | `/api/jobs?recent=30` | `{paused, running[], queued[] (in run order), recent[]}` |
| POST | `/api/jobs` | Submit. Coding: `project_dir`, `brief`, `title?`, `priority?`, `variant?` (`none`/`low`/`high`), `timeout_min?`, `mem_cap_gb?`, `model?`, `submitter?`. Render: `kind: "render"`, `command`, `project_dir`, `brief?`, `title?`, `priority?`, `timeout_min?`, `mem_cap_gb?` |
| GET | `/api/jobs/:id` | The job, with its brief and final message |
| GET | `/api/jobs/:id/result` | The same plus the diff (cut at 60K characters), or `exit_code` / `log_tail` for render jobs |
| GET | `/api/jobs/:id/wait?timeout=300` | Long-poll until the job finishes (max 900 s), then the result |
| GET | `/api/jobs/:id/activity?n=30` | Recent tool calls and messages, or output lines for render jobs |
| POST | `/api/jobs/:id/cancel` | Cancel |
| POST | `/api/jobs/:id/run-next` | Move to the top (pinned) |
| POST | `/api/jobs/:id/stop-requeue` | Kill the running job and requeue it in second place |
| POST | `/api/queue/order` | `{ids: [...], moved: id}`: the full queued order after a drag |
| POST | `/api/queue/pause` | `{paused: true\|false}` |
| POST | `/api/shutdown` | Stop the server (used by `stop.ps1`) |

## Security
- **No login.** Anyone who can reach the port can queue coding jobs and reorder or cancel jobs. The server binds
  to 127.0.0.1 only. If you add remote access, keep it private (a tailnet, a VPN), never public.
- **Coding jobs** run opencode, which can run commands in the job's worktree. They are as safe as your opencode
  permission settings and your model. Review every diff before merging.
- **Render jobs** can only run the exact programs, script folders and working folders you allowlist, and only
  from this machine. There's no `-c`/`-m`, and the script must be a `.py` file.
- **Cross-site requests:** POSTs must be JSON (which forces a CORS preflight that is never answered), and a
  browser `Origin` must match the host. So a web page you visit can't drive the queue.
- `config.json`, `render-commands.json` and `data/` are git-ignored. They hold your local paths and job history.

## Tests
```powershell
npm test
```
The tests start a separate queue instance (port 18089, a temporary data folder, a test allowlist, fake Ollama
and ComfyUI servers), so your real queue and GPU are untouched. No GPU, opencode or Ollama is needed. Render
tests need a Python 3 on PATH (or set `GPUQ_TEST_PYTHON`); without one they are skipped.

## Troubleshooting
- **The page doesn't load:** run `.\start.ps1` and read what it prints, then `data\server.log` and
  `data\server.err.log`. If another program uses port 8089, set `port` in `config.json`.
- **A coding job fails at once with "spawn failed" or exit code 1:** set `opencodePath`, then check that
  `opencode run "say hi"` works in a terminal.
- **"Ollama did not start within 60 s":** check `data\ollama.log`. If you don't use Ollama, set
  `"ollama": { "startIfDown": false }`.
- **"opencode asked for permission ... headless runs refuse it":** the task tried to touch something outside the
  project folder. Keep briefs inside the project.
- **"render jobs are not set up":** create `render-commands.json` (see [Render jobs](#render-jobs)).
- **Worktrees and branches pile up:** finished jobs leave `data\worktrees\*` and `gpuq/*` branches in your repos.
  Remove the ones you're done with: `git worktree remove <path>`, then `git branch -D gpuq/...`.

## Limitations
- Windows only. A Linux port would need cgroups (or `systemd-run --scope`) in place of the Job Object, and
  `/proc` in place of the CIM process listing. Contributions welcome.
- One GPU, one job at a time, by design.
- Coding jobs need opencode. Another headless agent CLI could be added in `worker.js` (`runOpencode`).
- A requeued or restarted job starts again from scratch.

## License
[MIT](LICENSE)
