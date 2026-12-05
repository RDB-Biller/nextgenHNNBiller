/* Master Control: payment partners (Paystack, Payaza) and credit partners (SeeSail, ShopAza) on Kostoma offers.
   Each partner is hidden, shown through preview links only, or shown to everyone; simulated or connected with its keys.
   Preview links are texted from here and listed here; each opens one offer with the chosen partners switched on.
   Loaded after platform.html's inline script (tab, H, esc, toast). */
'use strict';
(function () {
  const tabs = document.querySelector('.tabs:not(.subtabs)'); const first = document.getElementById('p-clients'); if (!tabs || !first) return;
  const q = (id) => document.getElementById(id);
  const call = async (method, path, body) => { const r = await fetch('/api/platform/kostoma' + path, { method: method || 'GET', headers: H(), body: body ? JSON.stringify(body) : undefined }); const o = await r.json().catch(() => null); if (!r.ok) throw new Error((o && (o.error || o.message)) || 'HTTP ' + r.status); return o; };
  const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message); } };
  const b = document.createElement('button'); b.textContent = 'Payment and credit partners'; b.onclick = () => { tab('paypartners', b); load(); }; tabs.appendChild(b);
  const p = document.createElement('div'); p.className = 'panel'; p.id = 'p-paypartners';
  p.innerHTML = `<div class="card" style="margin-bottom:14px"><h2>Payment and credit partners on offers</h2>
    <p class="muted" style="font-size:13px;margin-top:0">Paystack and Payaza appear under <b>Mobile money</b> on an offer (the customer pays from their wallet, no loan). SeeSail and ShopAza appear under <b>Credit</b> (they give the credit instead of the standard lender).
    Nobody sees a partner until you choose. <b>Preview links only</b> shows it just to people you send a link below. <b>Everyone</b> shows it on every open offer. <b>Simulated</b> moves no money; <b>Connected</b> uses the partner's keys.</p>
    <p style="font-size:13px"><b>Click to Pay uses by default:</b> <select id="pp_def" style="width:auto"><option value="paystack">Paystack</option><option value="payaza">Payaza</option></select> <button id="pp_defsave">Save</button> <span class="muted">A shop owner (Settings / edit, How customers pay) or Kostoma shops, Edit, can choose another for one shop.</span></p>
    <div id="pp_list">Loading</div></div>
  <div class="card" style="margin-bottom:14px"><h2>Send a preview link</h2>
    <p class="muted" style="font-size:13px;margin-top:0">Texts a link that opens an offer page with the partners you tick switched on, for that offer only. Leave the offer number blank to make a demo offer (Rice 5kg and 3 bar soaps at the HNN demo shop) that never counts towards anyone's limits.</p>
    <div id="pv_parts" style="margin-bottom:6px"></div>
    <div class="row"><div class="field"><label>Send to phone</label><input id="pv_ph" placeholder="0593845652"/></div><div class="field"><label>Offer number (optional)</label><input id="pv_no" placeholder="KST-123456"/></div><div class="field"><label>Valid for days</label><input id="pv_days" inputmode="numeric" value="7"/></div><div class="field"><label>Note for you</label><input id="pv_note" placeholder="For the Paystack team"/></div></div>
    <button class="primary" id="pv_send">Send link by SMS</button> <span id="pv_msg" style="font-size:13px"></span></div>
  <div class="card"><h2>Preview links</h2><div id="pv_list" class="muted">None yet</div></div>`;
  first.parentNode.appendChild(p);
  const VIS = { off: 'Off', preview: 'Preview links only', live: 'Everyone' }; const CONN = { simulate: 'Simulated (no money moves)', connected: 'Connected (real money)' };
  let C = null;
  const sel = (id, opts, v) => `<select id="${id}">${Object.entries(opts).map(([k, l]) => `<option value="${k}" ${k === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  const inp = (id, label, v, ph) => `<div class="field"><label>${esc(label)}</label><input id="${id}" value="${esc(v == null ? '' : String(v))}" placeholder="${esc(ph || '')}"/></div>`;
  const copyBtn = (text) => `<button onclick="navigator.clipboard.writeText('${esc(text)}').then(()=>toast('Copied'))">Copy</button>`;
  function card(x) {
    const id = x.id; const A = C.addresses; const kh = x.keyHints || {};
    let fields = '';
    if (id === 'paystack') fields = `<div class="row">${inp(`pp_${id}_sk`, 'Secret key', '', kh.secretKey || 'sk_live_… or sk_test_…')}${inp(`pp_${id}_pk`, 'Public key', '', kh.publicKey || 'pk_…')}${inp(`pp_${id}_base`, 'API address', x.apiBase, 'https://api.paystack.co')}</div>
      <p style="font-size:13px">Webhook address to enter in the Paystack dashboard: <code>${esc(A.paystackWebhook)}</code> ${copyBtn(A.paystackWebhook)}</p>`;
    else if (id === 'payaza') fields = `<div class="row">${inp(`pp_${id}_sk`, 'Secret key', '', kh.secretKey || '')}${inp(`pp_${id}_pk`, 'Public key', '', kh.publicKey || '')}${inp(`pp_${id}_base`, 'API address', x.apiBase, 'https://')}</div>
      <div class="row">${inp(`pp_${id}_cp`, 'Payment path', x.chargePath, '/mobile-money/charge')}${inp(`pp_${id}_spath`, 'Status path (use :reference)', x.statusPath, '/transactions/:reference')}</div>
      <p class="muted" style="font-size:12px">Payaza's API documents were not public: fill these from their documents. Callback address to give them: <code>${esc(A.payazaCallback)}</code> ${copyBtn(A.payazaCallback)}</p>`;
    else fields = `<div class="row">${inp(`pp_${id}_push`, 'Application address (https)', x.pushUrl, 'https://')}${inp(`pp_${id}_ss`, 'Signing secret', '', kh.signingSecret || 'leave blank to use the Kostoma lender secret')}</div>
      <div class="row">${inp(`pp_${id}_rate`, 'Interest % (blank: the shop\'s rate)', x.ratePct, '')}${inp(`pp_${id}_days`, 'Days to repay (blank: standard)', x.tenorDays, '')}${inp(`pp_${id}_max`, 'Largest amount (blank: no limit)', x.maxAmount, '')}</div>
      <label style="font-size:13px"><input type="checkbox" style="width:auto" id="pp_${id}_auto" ${x.autoApprove ? 'checked' : ''}/> When simulated, approve and fund at once (shows the whole journey in a preview)</label>
      <p class="muted" style="font-size:12px">${esc(x.name)} answers on the same addresses as the Kostoma lender: decision <code>${esc(A.creditCallbacks.decision)}</code>, funded <code>${esc(A.creditCallbacks.funded)}</code>, repayment <code>${esc(A.creditCallbacks.repayment)}</code>.</p>`;
    return `<div style="border:1px solid #dfe6e2;border-radius:12px;padding:12px 14px;margin:10px 0">
      <h3 style="margin:0 0 6px">${esc(x.name)} <span class="muted" style="font-weight:400;font-size:13px">${x.kind === 'payment' ? 'payment, under Mobile money' : 'credit, under Credit'}</span></h3>
      <div class="row"><div class="field"><label>Who sees it</label>${sel(`pp_${id}_vis`, VIS, x.visibility)}</div><div class="field"><label>Connection</label>${sel(`pp_${id}_conn`, CONN, x.connection)}</div>${x.kind === 'payment' ? inp(`pp_${id}_label`, 'Button text (optional)', x.label, `Pay now with ${x.name}`) : ''}</div>
      ${fields}
      <button class="primary" data-save="${id}">Save ${esc(x.name)}</button> ${x.hasKeys ? `<button data-clear="${id}">Remove keys</button>` : ''}</div>`;
  }
  const load = guard(async () => {
    C = await call('GET', '/partners'); const list = Object.values(C.partners);
    q('pp_def').value = C.defaultPayment || 'paystack';
    q('pp_list').innerHTML = list.map(card).join('');
    q('pv_parts').innerHTML = list.map((x) => `<label style="font-size:13px;margin-right:14px"><input type="checkbox" style="width:auto" id="pv_p_${x.id}" ${x.visibility === 'off' ? 'disabled' : ''}/> ${esc(x.name)}</label>`).join('');
    p.querySelectorAll('[data-save]').forEach((el) => { el.onclick = guard(() => save(el.dataset.save)); });
    p.querySelectorAll('[data-clear]').forEach((el) => { el.onclick = guard(async () => { if (!confirm('Remove the stored keys? The partner goes back to simulated.')) return; await call('PUT', '/partners', { partners: { [el.dataset.clear]: { connection: 'simulate', keys: { clear: true } } } }); toast('Keys removed'); load(); }); });
    loadLinks();
  });
  async function save(id) {
    const x = C.partners[id]; const v = (s) => { const el = q(`pp_${id}_${s}`); return el ? el.value.trim() : undefined; };
    const body = { visibility: v('vis'), connection: v('conn') };
    if (x.kind === 'payment') { body.label = v('label'); body.apiBase = v('base'); body.keys = { secretKey: v('sk'), publicKey: v('pk') }; if (id === 'payaza') { body.chargePath = v('cp'); body.statusPath = v('spath'); } }
    else { body.pushUrl = v('push'); body.keys = { signingSecret: v('ss') }; body.ratePct = v('rate'); body.tenorDays = v('days'); body.maxAmount = v('max'); body.autoApprove = q(`pp_${id}_auto`).checked; }
    if (body.visibility === 'live' && !confirm(`Show ${x.name} to every customer with an open offer?`)) return;
    await call('PUT', '/partners', { partners: { [id]: body } }); toast(`${x.name} saved`); load();
  }
  q('pp_defsave').onclick = guard(async () => { await call('PUT', '/partners', { defaultPayment: q('pp_def').value }); toast('Default saved'); load(); });
  const loadLinks = guard(async () => {
    const l = (await call('GET', '/previews')).previews;
    q('pv_list').innerHTML = !l.length ? 'None yet' : `<table style="width:100%;font-size:13px;border-collapse:collapse"><tr style="text-align:left"><th>Sent</th><th>Partners</th><th>To</th><th>Offer</th><th>Opened</th><th>State</th><th>Link</th><th></th></tr>${l.map((r) => `<tr style="border-top:1px solid #e5ece8">
      <td>${esc(r.createdAt.slice(0, 16).replace('T', ' '))}${r.note ? `<br/><span class="muted">${esc(r.note)}</span>` : ''}</td><td>${esc(r.partners.join(', '))}</td><td>${esc(r.phone)}${r.smsSent ? '' : ' <span class="muted">(text not sent)</span>'}</td>
      <td>${esc(r.voucherNo)}${r.demo ? ' <span class="muted">demo</span>' : ''}<br/><span class="muted">${esc(r.voucherStatus)}</span></td><td>${r.opens}${r.lastOpenedAt ? `<br/><span class="muted">${esc(r.lastOpenedAt.slice(0, 16).replace('T', ' '))}</span>` : ''}</td>
      <td>${esc(r.state)}<br/><span class="muted">until ${esc(r.expiresAt.slice(0, 10))}</span></td>
      <td><a href="${esc(r.url)}" target="_blank" rel="noopener">Open</a> ${copyBtn(r.url)}</td><td>${r.state === 'active' ? `<button data-revoke="${esc(r.token)}">Revoke</button>` : ''}</td></tr>`).join('')}</table>`;
    q('pv_list').querySelectorAll('[data-revoke]').forEach((el) => { el.onclick = guard(async () => { if (!confirm('Revoke this link? It stops showing the partners.')) return; await call('POST', `/previews/${el.dataset.revoke}/revoke`); loadLinks(); }); });
  });
  q('pv_send').onclick = guard(async () => {
    const partners = Object.keys(C.partners).filter((id) => q('pv_p_' + id).checked);
    const r = (await call('POST', '/previews', { partners, phone: q('pv_ph').value, voucherNo: q('pv_no').value, days: q('pv_days').value, note: q('pv_note').value })).preview;
    q('pv_msg').innerHTML = `${r.smsSent ? 'Texted' : 'Made (the text could not be sent)'} to ${esc(r.phone)}: <a href="${esc(r.url)}" target="_blank" rel="noopener">open the offer</a>`; q('pv_no').value = ''; loadLinks();
  });
})();
