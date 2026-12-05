/* Master Control: credit terms for Kostoma and InsureCredit. Customer interest (range, standard rate, days), shop rate
   variation requests, and working-capital advances for shops and hospitals (fee, days, HNN or a third-party financier).
   Loaded after platformchief.html's inline script (tab, H, esc, toast). */
'use strict';
(function () {
  const tabs = document.querySelector('.tabs:not(.subtabs)'); const first = document.getElementById('p-clients'); if (!tabs || !first) return;
  const q = (id) => document.getElementById(id);
  const call = async (method, path, body) => { const r = await fetch('/api/platform/credit-terms' + path, { method: method || 'GET', headers: H(), body: body ? JSON.stringify(body) : undefined }); const o = await r.json().catch(() => null); if (!r.ok) throw new Error((o && (o.error || o.message)) || 'HTTP ' + r.status); return o; };
  const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message); } };
  const b = document.createElement('button'); b.textContent = 'Credit terms'; b.onclick = () => { tab('cterms', b); load(); }; tabs.appendChild(b);
  const p = document.createElement('div'); p.className = 'panel'; p.id = 'p-cterms';
  const prod = (k, label, extra) => `<div class="card" style="margin-bottom:14px"><h2>${label}: customer interest</h2>
    <p class="muted" style="font-size:13px;margin-top:0">A flat rate for the whole term. New loans use the standard rate${k === 'kostoma' ? ' unless the shop has an approved rate inside the range' : ''}. Loans already made keep their rate.</p>
    <div class="row"><div class="field"><label>Lowest rate %</label><input id="ct_${k}_min" inputmode="decimal"/></div><div class="field"><label>Standard rate %</label><input id="ct_${k}_std" inputmode="decimal"/></div><div class="field"><label>Highest rate %</label><input id="ct_${k}_max" inputmode="decimal"/></div><div class="field"><label>Days to repay</label><input id="ct_${k}_days" inputmode="numeric"/></div></div>${extra || ''}
    <button class="primary" onclick="ctSave('${k}')">Save ${label} terms</button></div>`;
  p.innerHTML = prod('kostoma', 'Kostoma', '<label style="font-size:13px"><input type="checkbox" style="width:auto" id="ct_kostoma_var"/> Shops may apply for a different rate inside the range</label><br/>') + prod('insurecredit', 'InsureCredit') +
    `<div class="card" style="margin-bottom:14px"><h2>Rate requests from shops</h2><div id="ct_vars" class="muted">Loading</div></div>
    <div class="card" style="margin-bottom:14px"><h2>Working-capital advances (B2B)</h2>
    <p class="muted" style="font-size:13px;margin-top:0">Short advances to shops and hospitals at a flat fee. The money comes from HNN's financing partner or a third-party financier; HNN never holds it. With an address set, each request is sent to the financier, signed with the secret (header <code>x-hnn-signature</code>, HMAC-SHA256 of the body).</p>
    <div class="row"><div class="field"><label>Fee %</label><input id="ad_fee" inputmode="decimal"/></div><div class="field"><label>Days to repay</label><input id="ad_days" inputmode="numeric"/></div><div class="field"><label>Largest advance</label><input id="ad_max" inputmode="decimal"/></div></div>
    <div class="row"><div class="field"><label>Financed by</label><select id="ad_src"><option value="hnn">HNN's financing partner</option><option value="third_party">A third-party financier</option></select></div><div class="field"><label>Financier name</label><input id="ad_name"/></div><div class="field"><label>Financier address (https)</label><input id="ad_url" placeholder="https://"/></div><div class="field"><label>Signing secret</label><input id="ad_secret" placeholder="leave blank to keep"/></div></div>
    <label style="font-size:13px"><input type="checkbox" style="width:auto" id="ad_on"/> Advances open</label> <label style="font-size:13px"><input type="checkbox" style="width:auto" id="ad_shops"/> to shops</label> <label style="font-size:13px"><input type="checkbox" style="width:auto" id="ad_hosp"/> to hospitals</label><br/>
    <button class="primary" id="ad_save" style="margin-top:8px">Save advance terms</button><div id="ad_list" style="margin-top:12px"></div></div>`;
  first.parentNode.appendChild(p);
  let T = null;
  const fill = () => {
    for (const k of ['kostoma', 'insurecredit']) { const c = T.consumer[k]; q(`ct_${k}_min`).value = c.minPct; q(`ct_${k}_std`).value = c.standardPct; q(`ct_${k}_max`).value = c.maxPct; q(`ct_${k}_days`).value = c.tenorDays; }
    q('ct_kostoma_var').checked = !!T.consumer.kostoma.allowShopVariation;
    const a = T.b2b; q('ad_fee').value = a.feePct; q('ad_days').value = a.tenorDays; q('ad_max').value = a.maxAmount; q('ad_src').value = a.source; q('ad_name').value = a.financier.name; q('ad_url').value = a.financier.pushUrl; q('ad_secret').value = '';
    q('ad_on').checked = a.enabled; q('ad_shops').checked = a.eligible.shops; q('ad_hosp').checked = a.eligible.hospitals;
  };
  const load = guard(async () => {
    T = (await call('GET', '')).terms; fill();
    const V = (await call('GET', '/variations')).variations;
    q('ct_vars').innerHTML = V.length ? `<table><tr><th>Shop</th><th>Now</th><th>Asks for</th><th>Why</th><th>Status</th><th></th></tr>${V.map((v) => `<tr><td><b>${esc(v.shopName)}</b></td><td>${v.currentPct}%</td><td><b>${v.requestedPct}%</b></td><td class="muted">${esc(v.reason)}</td><td>${esc(v.status)}</td><td>${v.status === 'pending' ? `<button class="primary" onclick="ctDecide('${esc(v.id)}',true)">Approve</button> <button onclick="ctDecide('${esc(v.id)}',false)">Decline</button>` : ''}</td></tr>`).join('')}</table>` : '<span class="muted">No requests yet.</span>';
    const A = (await call('GET', '/advances')).advances; const nxt = { requested: ['approved', 'declined'], approved: ['funded', 'cancelled'], funded: ['repaid', 'overdue'], overdue: ['repaid'] };
    q('ad_list').innerHTML = A.length ? `<table><tr><th>Advance</th><th>Business</th><th>Amount</th><th>Fee</th><th>Repay</th><th>Status</th><th></th></tr>${A.map((x) => `<tr><td>${esc(x.no)}<br><span class="muted">${esc(x.purpose)}</span></td><td>${esc(x.institution.name)}<br><span class="muted">${esc(x.institution.kind)}</span></td><td>${esc(x.currency)} ${x.amount.toFixed(2)}</td><td>${x.feePct}% (${x.fee.toFixed(2)})</td><td>${x.totalRepay.toFixed(2)}${x.dueAt ? `<br><span class="muted">by ${esc(x.dueAt.slice(0, 10))}</span>` : ''}</td><td>${esc(x.status)}</td><td>${(nxt[x.status] || []).map((s) => `<button onclick="adStep('${esc(x.id)}','${s}')">${s[0].toUpperCase() + s.slice(1)}</button>`).join(' ')}</td></tr>`).join('')}</table>` : '<span class="muted">No advances yet.</span>';
  });
  window.ctSave = guard(async (k) => { const body = { consumer: { [k]: { minPct: q(`ct_${k}_min`).value, standardPct: q(`ct_${k}_std`).value, maxPct: q(`ct_${k}_max`).value, tenorDays: q(`ct_${k}_days`).value, ...(k === 'kostoma' ? { allowShopVariation: q('ct_kostoma_var').checked } : {}) } } }; await call('PUT', '', body); toast('Saved'); load(); });
  window.ctDecide = guard(async (id, yes) => { const note = yes ? '' : (prompt('Reason to give the shop (optional)') || ''); await call('POST', '/variations/' + encodeURIComponent(id) + '/decide', { approve: yes, note }); toast(yes ? 'Approved' : 'Declined'); load(); });
  window.adStep = guard(async (id, s) => { await call('POST', '/advances/' + encodeURIComponent(id) + '/status', { status: s }); toast('Marked ' + s); load(); });
  q('ad_save').onclick = guard(async () => { const fin = { name: q('ad_name').value, pushUrl: q('ad_url').value }; if (q('ad_secret').value) fin.secret = q('ad_secret').value;
    await call('PUT', '', { b2b: { enabled: q('ad_on').checked, feePct: q('ad_fee').value, tenorDays: q('ad_days').value, maxAmount: q('ad_max').value, source: q('ad_src').value, financier: fin, eligible: { shops: q('ad_shops').checked, hospitals: q('ad_hosp').checked } } }); toast('Saved'); load(); });
})();
