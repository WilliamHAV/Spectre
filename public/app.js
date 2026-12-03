const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (iso) => (iso ? new Date(iso).toLocaleString() : '');

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  if (res.status === 401) {
    location.assign('/login');
    throw new Error('Signed out');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let templates = [];
let currentCampaignId = null;

// ---------- status ----------
async function loadStatus() {
  const s = await api('/api/status');
  $('#mode').textContent = s.dryRun ? 'DRY RUN: nothing is sent' : 'LIVE';
  $('#mode').className = 'badge' + (s.dryRun ? ' dry' : '');
  $('#used').textContent = s.contacted24h;
  $('#limit').textContent = s.dailyLimit === null || s.dailyLimit > 1e12 ? '∞' : s.dailyLimit;
  $('#meter-fill').style.width = `${Math.min(100, (s.contacted24h / (s.dailyLimit || 1)) * 100)}%`;
  $('#quality').textContent = s.qualityRating ?? 'unknown';
  $('#quality').style.color = { GREEN: 'var(--accent)', YELLOW: 'var(--warn)', RED: 'var(--danger)' }[s.qualityRating] ?? '';
  $('#optin').textContent = s.contacts.optedIn;
  $('#optout').textContent = s.contacts.optedOut;
  $('#window').textContent = `${s.sendWindow} ${s.inSendWindow ? '· open' : '· closed'}`;
  $('#rules').textContent = `${s.sendRatePerSecond} msg/s · max ${s.marketingCapPerWeek} marketing msgs per person per week` +
    (s.marketingHours ? ` · ${s.marketingHours} · marketing ${s.marketingAllowedNow ? 'allowed now' : 'paused until allowed'}` : '');
  if (document.activeElement !== $('#manual-limit')) $('#manual-limit').value = s.dailyLimitManual ?? '';
  $('#hold').hidden = !s.accountHold;
  $('#hold-reason').textContent = s.accountHold ?? '';
}

$('#save-limit').onclick = async () => {
  await api('/api/settings', { method: 'PUT', body: { dailyLimitManual: $('#manual-limit').value || null } }).catch((e) => alert(e.message));
  loadStatus();
};
$('#refresh-health').onclick = async () => { await api('/api/health/refresh', { method: 'POST' }); loadStatus(); };
$('#hold-clear').onclick = async () => {
  if (!confirm('Only clear the hold once you understand why it happened. Paused campaigns stay paused until you resume them. Continue?')) return;
  await api('/api/hold/clear', { method: 'POST' });
  loadStatus();
};

// ---------- contacts ----------
$('#import-form').onsubmit = async (e) => {
  e.preventDefault();
  const out = $('#import-result');
  const file = $('#csv-file').files[0];
  if (!file) return;
  const source = $('#att-source').value.trim();
  const confirmed = $('#att-confirm').checked;
  if ((source && !confirmed) || (!source && confirmed)) {
    out.innerHTML = '<p class="error">To use file-level consent, fill in where they opted in and tick the confirmation.</p>';
    return;
  }
  try {
    const r = await api('/api/contacts/import', {
      method: 'POST',
      body: {
        csv: await file.text(),
        fileName: file.name,
        defaultCountry: $('#country').value.trim() || undefined,
        tag: $('#tag').value.trim() || undefined,
        attestation: source ? { source, confirmed } : undefined,
      },
    });
    out.innerHTML = `<p class="ok">${r.inserted} added, ${r.updated} updated, ${r.rejected.length} rejected.</p>` +
      (r.rejected.length
        ? `<table><thead><tr><th>Row</th><th>Phone</th><th>Reason</th></tr></thead><tbody>${r.rejected.slice(0, 50).map((x) => `<tr><td>${x.row}</td><td>${esc(x.phone)}</td><td>${esc(x.reason)}</td></tr>`).join('')}</tbody></table>`
        : '');
    loadContacts();
    loadStatus();
  } catch (err) {
    out.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
};

async function loadContacts() {
  const { contacts } = await api('/api/contacts?limit=200');
  $('#contacts tbody').innerHTML = contacts.map((c) => `
    <tr>
      <td>${esc(c.phone)}</td><td>${esc(c.name)}</td><td>${esc(c.tags.join(', '))}</td>
      <td>${esc(c.opt_in_source)}<span class="reason">${fmt(c.opt_in_at)}</span></td>
      <td>${c.opted_out_at ? `<span class="pill out">opted out</span><span class="reason">${esc(c.opt_out_reason)}</span>` : '<span class="pill APPROVED">opted in</span>'}</td>
      <td>${c.opted_out_at ? '' : `<button class="ghost" data-optout="${c.id}">Opt out</button>`} <button class="danger ghost" data-delete="${c.id}">Delete</button></td>
    </tr>`).join('');
}
$('#contacts').onclick = async (e) => {
  const t = e.target;
  if (t.dataset.optout) await api(`/api/contacts/${t.dataset.optout}/opt-out`, { method: 'POST' });
  else if (t.dataset.delete && confirm('Delete this contact and their message history?')) await api(`/api/contacts/${t.dataset.delete}`, { method: 'DELETE' });
  else return;
  loadContacts();
  loadStatus();
};

// ---------- templates ----------
async function loadTemplates() {
  templates = await api('/api/templates');
  $('#templates').innerHTML = templates.length
    ? templates.map((t) => {
        const body = t.components.find((c) => c.type === 'BODY')?.text ?? '';
        return `<div class="tpl"><div class="meta"><strong>${esc(t.name)}</strong><span class="pill">${esc(t.language)}</span><span class="pill">${esc(t.category)}</span><span class="pill ${esc(t.status)}">${esc(t.status)}</span></div>
          <div class="bubble">${esc(body)}</div>
          ${t.shape.unsupported.length ? `<p class="error">Not supported yet: ${esc(t.shape.unsupported.join(', '))}</p>` : ''}</div>`;
      }).join('')
    : '<p class="hint">No templates yet. Click “Sync from Meta”.</p>';

  const usable = templates.filter((t) => t.status === 'APPROVED' && !t.shape.unsupported.length);
  $('#c-template').innerHTML = '<option value="">Choose…</option>' + usable.map((t) => `<option value="${esc(t.name)}|${esc(t.language)}">${esc(t.name)} (${esc(t.language)}, ${esc(t.category)})</option>`).join('');
  renderVarInputs();
}
$('#sync').onclick = async () => {
  try { await api('/api/templates/sync', { method: 'POST' }); await loadTemplates(); } catch (e) { alert(e.message); }
};

function selectedTemplate() {
  const [name, language] = ($('#c-template').value || '|').split('|');
  return templates.find((t) => t.name === name && t.language === language);
}

function renderVarInputs() {
  const t = selectedTemplate();
  $('#c-header').hidden = !t?.shape.headerMedia;
  $('#c-header-kind').textContent = t?.shape.headerMedia?.toLowerCase() ?? '';
  if (!t) { $('#c-vars').innerHTML = ''; return; }
  $('#c-vars').innerHTML = t.shape.bodyVariables.length
    ? '<p class="hint">Fill each variable from a contact field (name, phone, or any CSV column) or a fixed value.</p>' +
      t.shape.bodyVariables.map((k) => `
        <div class="var-row" data-key="${esc(k)}">
          <code>{{${esc(k)}}}</code>
          <select class="v-src"><option value="field">Contact field</option><option value="static">Fixed text</option></select>
          <input class="v-val" placeholder="field name, e.g. name" required />
          <input class="v-fallback" placeholder="fallback if empty (optional)" />
        </div>`).join('')
    : '<p class="hint">This template has no variables.</p>';
  $('#c-vars').querySelectorAll('.v-src').forEach((sel) => {
    sel.onchange = () => {
      const row = sel.closest('.var-row');
      row.querySelector('.v-val').placeholder = sel.value === 'field' ? 'field name, e.g. name' : 'text for everyone';
      row.querySelector('.v-fallback').hidden = sel.value !== 'field';
    };
  });
}
$('#c-template').onchange = renderVarInputs;

// ---------- campaigns ----------
$('#campaign-form').onsubmit = async (e) => {
  e.preventDefault();
  const t = selectedTemplate();
  if (!t) return;
  const variables = {};
  $('#c-vars').querySelectorAll('.var-row').forEach((row) => {
    const src = row.querySelector('.v-src').value;
    const val = row.querySelector('.v-val').value.trim();
    const fb = row.querySelector('.v-fallback').value.trim();
    variables[row.dataset.key] = src === 'field' ? { source: 'field', field: val, ...(fb ? { fallback: fb } : {}) } : { source: 'static', value: val };
  });
  try {
    const c = await api('/api/campaigns', {
      method: 'POST',
      body: { name: $('#c-name').value, templateName: t.name, templateLanguage: t.language, variables, headerMediaUrl: $('#c-media').value || null, tagFilter: $('#c-tag').value || null },
    });
    currentCampaignId = c.id;
    await showPreview(c.id);
    loadCampaigns();
  } catch (err) {
    alert(err.message);
  }
};

async function showPreview(id) {
  const p = await api(`/api/campaigns/${id}/preview`);
  $('#preview').hidden = false;
  $('#preview-body').innerHTML = `
    <p><strong>${p.sendable}</strong> of ${p.audience} opted-in contacts will receive it${p.missingVariables ? ` (${p.missingVariables} skipped: missing a variable value)` : ''}.
    At your current limit of ${p.dailyLimit} new people per 24h this takes about <strong>${p.estimatedDays} day${p.estimatedDays === 1 ? '' : 's'}</strong>.</p>
    ${p.samples.map((s) => `<p class="hint">${esc(s.name ?? '')} ${esc(s.phone)}</p><div class="bubble">${esc(s.preview)}</div>${s.missing.length ? `<p class="error">Missing: ${esc(s.missing.join(', '))}</p>` : ''}`).join('')}`;
}

$('#launch').onclick = async () => {
  if (!currentCampaignId) return;
  const when = $('#c-schedule').value;
  try {
    await api(`/api/campaigns/${currentCampaignId}/launch`, { method: 'POST', body: { scheduledAt: when ? new Date(when).toISOString() : null } });
    $('#preview').hidden = true;
    $('#campaign-form').reset();
    renderVarInputs();
    currentCampaignId = null;
    loadCampaigns();
  } catch (err) {
    alert(err.message);
  }
};

async function loadCampaigns() {
  const list = await api('/api/campaigns');
  $('#campaigns tbody').innerHTML = list.map((c) => {
    const s = c.stats;
    const done = s.total - s.queued;
    const pct = s.total ? Math.round((done / s.total) * 100) : 0;
    const delivered = s.delivered + s.read;
    const actions = [];
    if (c.status === 'draft') actions.push(`<button class="ghost" data-preview="${c.id}">Preview / launch</button>`);
    if (c.status === 'running' || c.status === 'scheduled') actions.push(`<button class="ghost" data-pause="${c.id}">Pause</button>`);
    if (c.status === 'paused') actions.push(`<button class="ghost" data-resume="${c.id}">Resume</button>`);
    return `<tr>
      <td><strong>${esc(c.name)}</strong><span class="reason">${fmt(c.created_at)}</span></td>
      <td>${esc(c.template_name)}<span class="reason">${esc(c.category)}</span></td>
      <td><span class="pill ${esc(c.status)}">${esc(c.status)}</span>${c.pause_reason ? `<span class="reason">${esc(c.pause_reason)}</span>` : ''}${c.status === 'scheduled' ? `<span class="reason">${fmt(c.scheduled_at)}</span>` : ''}</td>
      <td><span class="progress"><div style="width:${pct}%"></div></span>${done}/${s.total}</td>
      <td>${delivered}</td><td>${s.read}</td><td>${s.failed} / ${s.skipped}</td>
      <td>${actions.join(' ')}</td></tr>`;
  }).join('');
}
$('#campaigns').onclick = async (e) => {
  const d = e.target.dataset;
  try {
    if (d.preview) { currentCampaignId = Number(d.preview); await showPreview(currentCampaignId); $('#preview').scrollIntoView({ behavior: 'smooth' }); return; }
    if (d.pause) await api(`/api/campaigns/${d.pause}/pause`, { method: 'POST' });
    else if (d.resume) await api(`/api/campaigns/${d.resume}/resume`, { method: 'POST' });
    else return;
    loadCampaigns();
  } catch (err) {
    alert(err.message);
  }
};

async function loadInbound() {
  const rows = await api('/api/inbound');
  $('#inbound tbody').innerHTML = rows.length
    ? rows.map((m) => `<tr><td>${fmt(m.received_at)}</td><td>${esc(m.phone)}</td><td>${esc(m.text ?? `[${m.type}]`)}</td></tr>`).join('')
    : '<tr><td colspan="3" class="hint">No replies yet.</td></tr>';
}

async function loadAudit() {
  const rows = await api('/api/audit');
  $('#audit tbody').innerHTML = rows.map((r) => `<tr><td>${fmt(r.at)}</td><td>${esc(r.user_email ?? 'system')}</td><td><code>${esc(r.action)}</code></td><td>${esc(Object.entries(r.detail).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}`).join(' · '))}</td></tr>`).join('');
}

$('#logout').onclick = async () => {
  await fetch('/auth/logout', { method: 'POST' });
  location.assign('/login');
};

const me = await api('/api/me');
$('#me').textContent = me.email;
await Promise.all([loadStatus(), loadContacts(), loadTemplates(), loadCampaigns(), loadInbound(), loadAudit()]);
setInterval(() => { loadStatus(); loadCampaigns(); loadInbound(); loadContacts(); loadAudit(); }, 4000);
