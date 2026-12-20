'use strict';

// ---------- tiny DOM + format helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const state = {
  jobs: null,          // last full /api/jobs response
  activity: null,      // last activity response for the running job
  expanded: new Set(), // recent job ids currently expanded
  drag: null,          // drag-in-progress info
};

function folderName(dir) {
  if (!dir) return '';
  const parts = String(dir).replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(dir);
}

function fmtAgo(iso) {
  if (!iso) return '';
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  let s = Math.max(0, (Date.now() - then) / 1000);
  if (s < 60) return Math.floor(s) + 's ago';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  return Math.floor(s / 86400) + 'd ago';
}

function fmtDuration(startIso, endIso) {
  const a = Date.parse(startIso);
  const b = Date.parse(endIso);
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return '';
  let s = Math.floor((b - a) / 1000);
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function fmtRunning(startIso) {
  const a = Date.parse(startIso);
  if (Number.isNaN(a)) return '';
  let s = Math.max(0, Math.floor((Date.now() - a) / 1000));
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function fmtClock(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtTokens(t) {
  if (!t) return '';
  const n = (x) => (x == null ? '?' : Number(x).toLocaleString());
  const bits = [];
  if (t.steps != null) bits.push(`${n(t.steps)} steps`);
  if (t.output != null) bits.push(`${n(t.output)} out`);
  if (t.peak_context != null) bits.push(`peak ctx ${n(t.peak_context)}`);
  return bits.join(' \u00b7 ');
}

function kindBadge(job) {
  return job.kind === 'render' ? '<span class="badge badge-render">render</span>' : '';
}
// Show the command without the long interpreter path: "python.exe -I voice.py speak ..."
function fmtCommand(cmd) {
  if (!Array.isArray(cmd)) return '';
  return cmd.map((a, i) => (i === 0 || /\.py$/i.test(a) ? a.split(/[\\/]/).pop() : a))
    .map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
}

function lastDiffstatLine(diffstat) {
  if (!diffstat) return '';
  const lines = String(diffstat).split('\n').filter((l) => l.trim());
  return lines.length ? lines[lines.length - 1] : '';
}

// ---------- API ----------
async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    const msg = (body && body.error) ? body.error : `request failed (${res.status})`;
    throw new Error(msg);
  }
  return body;
}

async function apiGet(path) {
  return api(path, { method: 'GET', headers: { 'Content-Type': 'application/json' } });
}

async function apiPost(path, data) {
  return api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data == null ? {} : data),
  });
}

function showError(msg) {
  $('#error-text').textContent = msg;
  $('#error-bar').classList.remove('hidden');
}

$('#error-close').addEventListener('click', () => $('#error-bar').classList.add('hidden'));

// ---------- renderers ----------
function renderPause() {
  const el = $('#pause-control');
  const paused = !!(state.jobs && state.jobs.paused);
  if (paused) {
    el.innerHTML = '<div class="pause-banner">Queue paused: no new jobs will start</div>' +
      '<button type="button" id="btn-resume">Resume</button>';
    $('#btn-resume').addEventListener('click', async () => {
      try {
        await apiPost('/api/queue/pause', { paused: false });
        await refresh();
      } catch (e) { showError(e.message); }
    });
  } else {
    el.innerHTML = '<button type="button" id="btn-pause">Pause after this job</button>';
    $('#btn-pause').addEventListener('click', async () => {
      try {
        await apiPost('/api/queue/pause', { paused: true });
        await refresh();
      } catch (e) { showError(e.message); }
    });
  }
}

function renderRunning() {
  const box = $('#running');
  const job = state.jobs && state.jobs.running ? state.jobs.running[0] : null;
  if (!job) {
    box.innerHTML = '<div class="empty">Idle</div>';
    return;
  }
  const act = state.activity && state.activity.events ? state.activity.events : [];
  const actHtml = act.length
    ? act.map((ev) =>
        `<div class="a-${esc(ev.kind)}"><span class="a-t">${esc(fmtClock(ev.t))}</span>${esc(ev.text)}</div>`
      ).join('')
    : '<div class="a-text">no activity yet</div>';

  box.innerHTML = `
    <div class="job-card">
      <div class="job-line">
        <span class="job-title">${esc(job.title)}</span>
        ${kindBadge(job)}
        <span class="badge badge-${esc(job.priority)}">${esc(job.priority)}</span>
      </div>
      ${job.kind === 'render' ? `<pre class="job-command">${esc(fmtCommand(job.command))}</pre>` : ''}
      <div class="q-sub" style="margin-top:6px">
        <span>folder: ${esc(folderName(job.project_dir))}</span>
        ${job.submitter ? `<span>by ${esc(job.submitter)}</span>` : ''}
        <span class="run-elapsed">running &mdash; <span class="elapsed" data-start="${esc(job.started_at || '')}"></span></span>
      </div>
      ${job.tokens && job.kind !== 'render' ? `<div class="job-tokens" style="margin-top:6px">${esc(fmtTokens(job.tokens))}</div>` : ''}
      <div class="activity${job.kind === 'render' ? ' activity-log' : ''}">${actHtml}</div>
      <div class="job-actions">
        <button type="button" class="danger" data-act="stop-requeue" data-id="${job.id}">Stop &amp; requeue</button>
        <button type="button" class="danger" data-act="cancel" data-id="${job.id}">Cancel</button>
      </div>
    </div>`;

  box.querySelector('[data-act="stop-requeue"]').addEventListener('click', async () => {
    if (!confirm('Stop the running job and put it back in the queue?')) return;
    try {
      await apiPost(`/api/jobs/${job.id}/stop-requeue`, {});
      await refresh();
    } catch (e) { showError(e.message); }
  });
  box.querySelector('[data-act="cancel"]').addEventListener('click', async () => {
    if (!confirm('Cancel the running job? This cannot be undone.')) return;
    try {
      await apiPost(`/api/jobs/${job.id}/cancel`, {});
      await refresh();
    } catch (e) { showError(e.message); }
  });

  const actBox = box.querySelector('.activity');
  if (actBox) actBox.scrollTop = actBox.scrollHeight;
  tickElapsed(box);
}

function tickElapsed(root) {
  const el = root.querySelector('.elapsed');
  if (el) el.textContent = fmtRunning(el.getAttribute('data-start'));
}

function renderQueue() {
  const box = $('#queue');
  const list = state.jobs ? state.jobs.queued : [];
  if (!list.length) {
    box.innerHTML = '<div class="empty">Queue is empty</div>';
    return;
  }
  box.innerHTML = list.map((job, i) => {
    const isTop = i === 0;
    return `
      <div class="queue-row" data-id="${job.id}">
        <div class="drag-handle" title="Drag to reorder" aria-label="Drag to reorder">\u283f</div>
        <div class="q-num">${i + 1}</div>
        <div class="q-title">${esc(job.title)}</div>
        ${kindBadge(job)}
        <span class="badge badge-${esc(job.priority)}">${esc(job.priority)}</span>
        ${job.manual ? '<span class="pin-mark">pinned</span>' : ''}
        <div class="q-sub">
          <span>${esc(folderName(job.project_dir))}</span>
          ${job.submitter ? `<span>by ${esc(job.submitter)}</span>` : ''}
          <span>${esc(fmtAgo(job.created_at))}</span>
        </div>
        <div class="q-actions">
          ${isTop ? '' : `<button type="button" data-act="run-next" data-id="${job.id}">Run next</button>`}
          <button type="button" class="danger" data-act="cancel" data-id="${job.id}">Cancel</button>
        </div>
      </div>`;
  }).join('');

  // wire actions
  box.querySelectorAll('[data-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.getAttribute('data-id'));
      const act = btn.getAttribute('data-act');
      try {
        if (act === 'cancel') {
          if (!confirm('Cancel this queued job?')) return;
          await apiPost(`/api/jobs/${id}/cancel`, {});
        } else if (act === 'run-next') {
          await apiPost(`/api/jobs/${id}/run-next`, {});
        }
        await refresh();
      } catch (e) { showError(e.message); }
    });
  });

  wireDrag();
}

function renderRecent() {
  const box = $('#recent');
  const list = state.jobs ? state.jobs.recent : [];
  if (!list.length) {
    box.innerHTML = '<div class="empty">Nothing finished yet</div>';
    return;
  }
  box.innerHTML = list.map((job) => {
    const expanded = state.expanded.has(job.id);
    const dur = job.started_at && job.finished_at ? fmtDuration(job.started_at, job.finished_at) : '';
    const diffPreview = lastDiffstatLine(job.diffstat);
    const badgeCls = { done: 'badge-done', failed: 'badge-failed', cancelled: 'badge-cancelled' }[job.status] || 'badge-normal';
    return `
      <div class="recent-row" data-id="${job.id}">
        <div class="recent-head" role="button" tabindex="0" aria-expanded="${expanded}">
          <span class="recent-title">${esc(job.title)}</span>
          ${kindBadge(job)}
          <span class="badge ${badgeCls}">${esc(job.status)}</span>
          ${diffPreview ? `<span class="recent-diffstat-preview">${esc(diffPreview)}</span>` : ''}
          ${job.error ? `<span class="recent-error">${esc(job.error.length > 90 ? job.error.slice(0, 90) + '\u2026' : job.error)}</span>` : ''}
          <span class="recent-meta">${esc(fmtAgo(job.finished_at))}${dur ? ` \u00b7 ${esc(dur)}` : ''}</span>
        </div>
        ${expanded ? `
          <div class="recent-detail">
            ${job.kind === 'render' ? `<h3>command</h3><pre>${esc(fmtCommand(job.command))}</pre>
              <h3>exit code</h3><pre>${esc(job.exit_code ?? '-')}</pre>` : ''}
            ${job.branch ? `<h3>branch</h3><pre>${esc(job.branch)}</pre>` : ''}
            ${job.error ? `<h3>error</h3><pre class="error-text">${esc(job.error)}</pre>` : ''}
            ${job.diffstat ? `<h3>diffstat</h3><pre>${esc(job.diffstat)}</pre>` : ''}
            ${job.kind !== 'render' && !job.branch && !job.error && !job.diffstat ? '<div class="empty">no details</div>' : ''}
          </div>` : ''}
      </div>`;
  }).join('');

  box.querySelectorAll('.recent-head').forEach((head) => {
    const row = head.closest('.recent-row');
    const id = Number(row.getAttribute('data-id'));
    // toggle in the same task as the input event, so a concurrent 2s poll
    // re-render cannot cancel our click handler (matters for fast taps)
    head.addEventListener('click', () => {
      if (state.expanded.has(id)) state.expanded.delete(id);
      else state.expanded.add(id);
      const detail = row.querySelector('.recent-detail');
      if (state.expanded.has(id) && !detail) renderRecent();
      else if (!state.expanded.has(id) && detail) detail.remove();
      head.setAttribute('aria-expanded', String(state.expanded.has(id)));
    });
    head.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        head.click();
      }
    });
  });
}

function renderAll() {
  renderPause();
  renderRunning();
  renderQueue();
  renderRecent();
}

// ---------- data refresh ----------
async function refresh() {
  if (state.drag) return;
  try {
    state.jobs = await apiGet('/api/jobs');
    renderAll();
    const running = state.jobs.running && state.jobs.running[0];
    if (running) {
      try {
        state.activity = await apiGet(`/api/jobs/${running.id}/activity?n=15`);
        renderRunning();
      } catch (e) {
        state.activity = null;
      }
    } else {
      state.activity = null;
    }
  } catch (e) {
    showError(e.message);
  }
}

// ---------- drag to reorder (Pointer Events) ----------
function wireDrag() {
  const box = $('#queue');
  if (state.drag) return; // already dragging; skip re-wiring

  box.querySelectorAll('.drag-handle').forEach((handle) => {
    handle.addEventListener('pointerdown', (e) => {
      if (state.drag) return;
      e.preventDefault();
      const row = handle.closest('.queue-row');
      if (!row) return;
      try { handle.setPointerCapture(e.pointerId); } catch {}
      const boxRect = box.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      state.drag = {
        pointerId: e.pointerId,
        row,
        offset: e.clientY - rowRect.top,
        height: rowRect.height,
        boxTop: boxRect.top,
        ids: state.jobs.queued.map((j) => j.id),
        movedId: Number(row.getAttribute('data-id')),
      };
      row.classList.add('dragging');
      moveDragged(e.clientY);
    });
  });

}

// Container-level listeners: attached once (the #queue element itself is never replaced).
function wireDragContainer() {
  const box = $('#queue');
  box.addEventListener('pointermove', (e) => {
    if (!state.drag || e.pointerId !== state.drag.pointerId) return;
    moveDragged(e.clientY);
  });

  box.addEventListener('pointerup', (e) => {
    if (!state.drag || e.pointerId !== state.drag.pointerId) return;
    finishDrag();
  });
  box.addEventListener('pointercancel', (e) => {
    if (!state.drag || e.pointerId !== state.drag.pointerId) return;
    cancelDrag();
  });
}

function moveDragged(clientY) {
  const d = state.drag;
  if (!d) return;
  // order of the non-dragged rows in the DOM
  const others = Array.from($('#queue').querySelectorAll('.queue-row'))
    .filter((r) => r !== d.row);
  // where the pointer would sit among those rows
  let target = 0;
  for (let i = 0; i < others.length; i++) {
    const r = others[i].getBoundingClientRect();
    if (clientY > r.top + r.height / 2) target = i + 1; else break;
  }
  // keep a single placeholder slot at the target position
  let placeholder = $('#queue .placeholder');
  if (!placeholder) {
    placeholder = document.createElement('div');
    placeholder.className = 'queue-row placeholder';
    placeholder.style.height = d.height + 'px';
    if (target >= others.length) $('#queue').appendChild(placeholder);
    else others[target].before(placeholder);
  } else {
    const beforeEl = target >= others.length ? null : others[target];
    if (placeholder.previousElementSibling === beforeEl) {
      // already in the right slot
    } else {
      if (beforeEl) beforeEl.before(placeholder); else $('#queue').appendChild(placeholder);
    }
  }
  // follow the pointer vertically
  d.row.style.top = (clientY - d.offset - d.boxTop) + 'px';
  // remember the resulting id order
  const ids = d.ids.slice();
  ids.splice(ids.indexOf(d.movedId), 1);
  ids.splice(target, 0, d.movedId);
  d.ids = ids;
}

function finishDrag() {
  const d = state.drag;
  if (!d) return;
  const changed = d.ids.join(',') !== state.jobs.queued.map((j) => j.id).join(',');
  // clean up visuals
  d.row.classList.remove('dragging');
  d.row.style.top = '';
  const ph = $('#queue .placeholder');
  if (ph) ph.remove();
  state.drag = null;
  if (changed) {
    apiPost('/api/queue/order', { ids: d.ids, moved: d.movedId })
      .then(async () => {
        try { state.jobs = await apiGet('/api/jobs'); } catch (e) { throw e; }
        renderQueue();
      })
      .catch((e) => { showError(e.message); refresh(); });
  } else {
    renderQueue();
  }
}

function cancelDrag() {
  const d = state.drag;
  if (!d) return;
  d.row.classList.remove('dragging');
  d.row.style.top = '';
  const ph = $('#queue .placeholder');
  if (ph) ph.remove();
  state.drag = null;
  renderQueue();
}

// ---------- elapsed-time ticker ----------
function startTickers() {
  setInterval(() => {
    if (state.drag) return;
    tickElapsed($('#running'));
  }, 1000);
}

// ---------- boot ----------
document.addEventListener('DOMContentLoaded', () => {
  wireDragContainer();
  startTickers();
  refresh();
  setInterval(() => {
    if (state.drag) return;
    refresh();
  }, 2000);
});
