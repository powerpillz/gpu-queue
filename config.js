// Settings for GPU Queue. Order of precedence: built-in defaults < config.json < environment variables.
// Copy config.example.json to config.json to change anything; every key is optional.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const env = process.env;
const CONFIG_FILE = env.GPUQ_CONFIG || path.join(ROOT, 'config.json');

let file = {};
if (fs.existsSync(CONFIG_FILE)) {
  try { file = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
  catch (e) { throw new Error(`could not read ${CONFIG_FILE}: ${e.message}`); }
}

const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== '');
const abs = (p) => (p ? path.resolve(ROOT, p) : p);
const lim = (kind, key, d) => Number(pick(file.limits && file.limits[kind] && file.limits[kind][key], d));
const ollama = file.ollama || {};

module.exports = {
  configFile: CONFIG_FILE,
  port: Number(pick(env.GPUQ_PORT, file.port, 8089)),
  dataDir: abs(pick(env.GPUQ_DATA, file.dataDir, 'data')),
  renderConfig: abs(pick(env.GPUQ_RENDER_CONFIG, file.renderConfig, 'render-commands.json')),

  // opencode: path to opencode(.exe); found on PATH or in the global npm folder when unset.
  opencodePath: pick(env.GPUQ_OPENCODE, file.opencodePath) || null,
  // Default opencode model for jobs that don't name one (e.g. "ollama/qwen3:32b"); unset = opencode's own default.
  defaultModel: pick(file.defaultModel) || null,

  ollama: {
    url: pick(env.GPUQ_OLLAMA_URL, ollama.url, 'http://127.0.0.1:11434'),
    path: pick(env.GPUQ_OLLAMA, ollama.path) || null,
    // Start `ollama serve` before an opencode job if it isn't running. Set false if you use a remote or
    // non-Ollama model provider, or run Ollama as a service.
    startIfDown: pick(ollama.startIfDown, true) !== false,
    // Environment for the `ollama serve` the queue starts (only used when it starts one).
    env: pick(ollama.env, { OLLAMA_FLASH_ATTENTION: '1', OLLAMA_KV_CACHE_TYPE: 'q8_0', OLLAMA_CONTEXT_LENGTH: '65536' }),
    // Unload Ollama's models before a render job, so the render gets the whole GPU.
    unloadBeforeRender: pick(ollama.unloadBeforeRender, true) !== false,
  },

  // ComfyUI: if it answers at this URL, it is asked to unload its models before an opencode job.
  // Set to "" or false in config.json to turn this off.
  comfyUrl: file.comfyUrl === false || file.comfyUrl === '' ? null : pick(env.GPUQ_COMFY_URL, file.comfyUrl, 'http://127.0.0.1:8188'),

  // First line of the queue page's boot-sequence header (decoration only), e.g. your GPU's name.
  bootBanner: String(pick(file.bootBanner, 'GPU-Q BIOS v4.20  (C) 1996 GPU Queue Systems')).slice(0, 120),

  // No output at all from opencode within this many minutes = hung start: kill and retry once.
  hangMinutes: Number(pick(file.hangMinutes, 3)),

  limits: {
    opencode: {
      timeoutMin: lim('opencode', 'timeoutMin', 30), maxTimeoutMin: lim('opencode', 'maxTimeoutMin', 240),
      memCapGb: lim('opencode', 'memCapGb', 8), maxMemCapGb: lim('opencode', 'maxMemCapGb', 64),
    },
    render: {
      timeoutMin: lim('render', 'timeoutMin', 60), maxTimeoutMin: lim('render', 'maxTimeoutMin', 720),
      memCapGb: lim('render', 'memCapGb', 16), maxMemCapGb: lim('render', 'maxMemCapGb', 64),
    },
  },
};
