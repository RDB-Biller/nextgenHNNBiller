/* Master Control: Security by Design. Predetermined destination of funds for TrimesterSave / BirthPrep savings:
   locked channels, hospital withdrawals through a partner bank's ATMs, an ATM switch or the hospital cashier,
   optional deposits, and an offline switch for when digital payments are down. Uses tab, H, esc, toast. */
'use strict';
(function () {
  const tabs = document.querySelector('.tabs:not(.subtabs)'); const first = document.getElementById('p-clients'); if (!tabs || !first) return;
  const q = (id) => document.getElementById(id);
  const call = async (method, path, body) => { const r = await fetch('/api/platform/secure-funds' + path, { method: method || 'GET', headers: H(), body: body ? JSON.stringify(body) : undefined }); const o = await r.json().catch(() => null); if (!r.ok) throw new Error((o && (o.error || o.message)) || 'HTTP ' + r.status); return o; };
  const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message); } };
  const b = document.createElement('button'); b.textContent = 'Security by Design'; b.onclick = () => { tab('secfunds', b); load(); }; tabs.appendChild(b);
  const p = document.createElement('div'); p.className = 'panel'; p.id = 'p-secfunds';
  const chk = (id, label) => `<label style="font-size:13px;display:block;margin:4px 0"><input type="checkbox" style="width:auto" id="${id}"/> ${label}</label>`;
  p.innerHTML = `<div class="card" style="margin-bottom:14px;border-top:4px solid #b3261e"><h2>Security by Design: predetermined destination of funds</h2>
    <p class="muted" style="font-size:13px;margin-top:0">Health savings may only go to the hospital and pharmacy network. Cash is reached at the hospital with a one-time code and the saver's PIN. HNN never holds the money.</p>
    ${chk('sf_on', '<b>Hospital withdrawals on</b>')}${chk('sf_off', '<b>Offline mode</b>: digital payments are down; apps tell savers to withdraw cash at their hospital, and the offline cash limit applies')}</div>
  <div class="card" style="margin-bottom:14px;border-left:4px solid #b3261e"><h2>State of emergency (edge computing)</h2>
    <p class="muted" style="font-size:13px;margin-top:0">Before systems go down, each hospital's ATMs and cash office download a signed list of their own savers, each with an emergency allowance. While offline, a saver withdraws or deposits at her own hospital only, by PIN. No other ATM holds her allowance, so nobody can over-withdraw across sites while nothing is reconciled. When systems return, devices sync their transactions; anything over the allowance is flagged.</p>
    ${chk('sf_em', '<b>State of emergency</b>: pause online withdrawals; only hospital edge devices pay out')}
    <div class="row"><div class="field"><label>Emergency cash per saver (GHS)</label><input id="sf_cap"/></div><div class="field"><label>Reason (shown in the log)</label><input id="sf_why"/></div></div>
    <div id="sf_edge" class="muted" style="font-size:13px"></div></div>
  <div class="card" style="margin-bottom:14px"><h2>Locked channels</h2>
    ${chk('sf_hn', 'Health savings can only go to hospitals and pharmacies on the HNN network')}${chk('sf_wb', 'Wallet to bank only on the saver\'s own locked path')}${chk('sf_bw', 'Bank to wallet only on the saver\'s own locked path')}
    <p class="muted" style="font-size:13px">Banks and mobile money operators ask HNN before moving tagged money (check-transfer, addresses below). Try a transfer:</p>
    <div class="row"><div class="field"><label>Plan number or phone</label><input id="sf_tp"/></div><div class="field"><label>From</label><select id="sf_tf"><option>wallet</option><option>bank</option></select></div><div class="field"><label>To</label><select id="sf_tt"><option>bank</option><option>wallet</option><option>hospital</option><option>pharmacy</option><option>merchant</option><option>person</option></select></div><div class="field"><label>Destination id</label><input id="sf_ti" placeholder="account, phone, hospital or shop id"/></div></div>
    <button id="sf_try">Check</button> <span id="sf_tr" class="muted"></span></div>
  <div class="card" style="margin-bottom:14px"><h2>Withdrawal channels</h2><div id="sf_ch"></div>
    <div class="row"><div class="field"><label>Code life (hours)</label><input id="sf_ttl"/></div><div class="field"><label>Most per withdrawal</label><input id="sf_max"/></div><div class="field"><label>Most per withdrawal, offline</label><input id="sf_omax"/></div><div class="field"><label>Most per day</label><input id="sf_day"/></div></div>
    <h3 style="margin:10px 0 4px">Deposits (optional)</h3>${chk('sf_dep', 'Savers may pay cash in at their hospital')}${chk('sf_depc', 'at the cashier')}${chk('sf_depa', 'at ATMs')}
    <h3 style="margin:10px 0 4px">ATM terminals in hospitals</h3><p class="muted" style="font-size:13px;margin:0">One line each: terminal id, channel (bank_atm or atm_switch), hospital id, label.</p><textarea id="sf_terms" rows="4" style="width:100%;font-family:monospace"></textarea>
    <p><button class="primary" id="sf_save">Save</button></p><div id="sf_hooks" class="muted" style="font-size:12px"></div></div>
  <div class="card"><h2>Withdrawals</h2><div id="sf_list" class="muted">Loading</div></div>`;
  first.parentNode.appendChild(p);
  let C = null;
  const load = guard(async () => {
    const o = await call('GET', ''); C = o.config;
    q('sf_on').checked = C.enabled; q('sf_off').checked = C.offlineMode; q('sf_hn').checked = C.locks.healthNetworkOnly; q('sf_wb').checked = C.locks.walletToBank; q('sf_bw').checked = C.locks.bankToWallet;
    q('sf_ch').innerHTML = Object.entries(C.channels).map(([k, v]) => `<div style="margin:6px 0"><label style="font-size:13px"><input type="checkbox" style="width:auto" id="sf_c_${k}" ${v.enabled ? 'checked' : ''}/> <b>${esc(v.label)}</b></label> <input id="sf_n_${k}" value="${esc(v.name)}" style="width:220px;display:inline-block" aria-label="Name"/>${v.secret ? ` <button onclick="sfRotate('${k}')">New secret</button>` : ''}</div>`).join('');
    q('sf_ttl').value = C.withdrawal.codeTtlHours; q('sf_max').value = C.withdrawal.maxPerWithdrawal; q('sf_omax').value = C.withdrawal.offlineMaxPerWithdrawal; q('sf_day').value = C.withdrawal.dailyMax;
    q('sf_em').checked = C.emergency.active; q('sf_cap').value = C.emergency.perSaverCap; q('sf_why').value = C.emergency.reason || '';
    const E = (await call('GET', '/edge')).edge; q('sf_edge').innerHTML = E.length ? `<table><tr><th>Edge list</th><th>Hospital</th><th>Device</th><th>Savers</th><th>Synced</th><th>Flags</th></tr>${E.map((x) => `<tr><td>${esc(x.issuedAt.slice(0, 16).replace('T', ' '))}</td><td>${esc(x.tenantId)}</td><td>${esc(x.device || '')}</td><td>${x.savers}</td><td>${x.synced}</td><td>${x.flags ? '<b style="color:#b3261e">' + x.flags + '</b>' : 0}</td></tr>`).join('')}</table>` : 'No edge lists issued yet.';
    q('sf_dep').checked = C.deposits.enabled; q('sf_depc').checked = C.deposits.cashier; q('sf_depa').checked = C.deposits.atm;
    q('sf_terms').value = C.terminals.map((t) => [t.id, t.channel, t.tenantId, t.label].join(', ')).join('\n');
    q('sf_hooks').innerHTML = Object.entries(o.hookUrls).map(([k, u]) => `<div style="margin:4px 0"><b>${esc(C.channels[k].label)}</b>: <code>${esc(u.redeem)}</code><br>edge list <code>${esc(u.redeem.replace(/redeem$/, 'edge-snapshot'))}</code>, edge sync <code>${esc(u.redeem.replace(/redeem$/, 'edge-sync'))}</code><br>deposit <code>${esc(u.deposit)}</code><br>check-transfer <code>${esc(u.checkTransfer)}</code></div>`).join('');
    const W = (await call('GET', '/withdrawals')).withdrawals;
    q('sf_list').innerHTML = W.length ? `<table><tr><th>Ref</th><th>Plan</th><th>Hospital</th><th>Amount</th><th>Status</th><th>Paid via</th><th>When</th></tr>${W.map((w) => `<tr><td>${esc(w.ref)}</td><td>${esc(w.planNo)}</td><td>${esc(w.facility)}</td><td>${w.amount.toFixed(2)}</td><td>${esc(w.status)}${w.attempts ? ` (${w.attempts} wrong PIN)` : ''}</td><td>${esc(w.paidVia || '')}${w.terminalId ? ' ' + esc(w.terminalId) : ''}</td><td>${esc((w.paidAt || w.createdAt).slice(0, 16).replace('T', ' '))}</td></tr>`).join('')}</table>` : '<span class="muted">No withdrawals yet.</span>';
  });
  window.sfRotate = guard(async (k) => { if (!confirm('Make a new secret? The partner must use the new address.')) return; await call('POST', '/rotate/' + k); toast('New secret made'); load(); });
  q('sf_try').onclick = guard(async () => { const v = q('sf_tp').value.trim(); const o = await call('POST', '/check-transfer', { ...(/^\+?\d{10,}$/.test(v) && v.length > 9 && !/^\d{8}$/.test(v) ? { phone: v } : { planNo: v }), from: { kind: q('sf_tf').value }, to: { kind: q('sf_tt').value, id: q('sf_ti').value.trim() || undefined } }); q('sf_tr').innerHTML = `<b style="color:${o.allowed ? '#1f7a4a' : '#b3261e'}">${o.allowed ? 'Allowed' : 'Refused'}</b>: ${esc(o.reason)}`; });
  q('sf_save').onclick = guard(async () => {
    const terminals = q('sf_terms').value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const [id, channel, tenantId, ...rest] = l.split(',').map((x) => x.trim()); return { id, channel, tenantId, label: rest.join(', ') }; });
    const channels = {}; for (const k of Object.keys(C.channels)) channels[k] = { enabled: q('sf_c_' + k).checked, name: q('sf_n_' + k).value };
    await call('PUT', '', { enabled: q('sf_on').checked, offlineMode: q('sf_off').checked, locks: { healthNetworkOnly: q('sf_hn').checked, walletToBank: q('sf_wb').checked, bankToWallet: q('sf_bw').checked }, channels,
      withdrawal: { codeTtlHours: q('sf_ttl').value, maxPerWithdrawal: q('sf_max').value, offlineMaxPerWithdrawal: q('sf_omax').value, dailyMax: q('sf_day').value }, deposits: { enabled: q('sf_dep').checked, cashier: q('sf_depc').checked, atm: q('sf_depa').checked }, terminals, emergency: { active: q('sf_em').checked, perSaverCap: q('sf_cap').value, reason: q('sf_why').value } });
    toast('Saved'); load();
  });
  q('sf_em').onchange = guard(async () => { if (q('sf_em').checked && !confirm('Declare a state of emergency? Online withdrawals pause and only hospital edge devices pay out.')) { q('sf_em').checked = false; return; } await call('PUT', '', { emergency: { active: q('sf_em').checked } }); toast(q('sf_em').checked ? 'State of emergency declared' : 'Emergency ended'); });
  [q('sf_on'), q('sf_off')].forEach((x) => { x.onchange = guard(async () => { await call('PUT', '', { enabled: q('sf_on').checked, offlineMode: q('sf_off').checked }); toast(q('sf_off').checked ? 'Offline mode on' : 'Saved'); }); });
})();
