/* Master Control: USSD and SMS for every solution (Kostoma, InsureCredit, sponsor help, BirthPrep, shop owners).
   Provider, service code, credentials, callback address, which menus are on, SMS commands, and a phone simulator. */
'use strict';
(function () {
  const tabs = document.querySelector('.tabs:not(.subtabs)'); const first = document.getElementById('p-clients'); if (!tabs || !first) return;
  const q = (id) => document.getElementById(id);
  const call = async (method, path, body) => { const r = await fetch('/api/platform/ussd' + path, { method: method || 'GET', headers: H(), body: body ? JSON.stringify(body) : undefined }); const o = await r.json().catch(() => null); if (!r.ok) throw new Error((o && (o.error || o.message)) || 'HTTP ' + r.status); return o; };
  const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message); } };
  const b = document.createElement('button'); b.textContent = 'USSD and SMS'; b.onclick = () => { tab('ussdhub', b); load(); }; tabs.appendChild(b);
  const p = document.createElement('div'); p.className = 'panel'; p.id = 'p-ussdhub';
  p.innerHTML = `<div class="card" style="margin-bottom:14px"><h2>USSD and SMS: every solution without data</h2>
    <p class="muted" style="font-size:13px;margin-top:0">One USSD code serves shop offers, hospital bill loans, sponsor requests, BirthPrep savings and shop owners. The network supplies the caller's number. Get the service code from your USSD provider, paste the callback address below into their dashboard, and switch it on.</p>
    <label style="font-size:13px"><input type="checkbox" style="width:auto" id="us_on"/> <b>USSD on</b></label>
    <div class="row"><div class="field"><label>Provider</label><select id="us_pv"><option value="africastalking">Africa's Talking</option><option value="hubtel">Hubtel</option><option value="generic">Other (JSON: sessionId, phone, input, newSession)</option></select></div><div class="field"><label>Service code</label><input id="us_sc" placeholder="*713*55#"/></div><div class="field"><label>Menu title</label><input id="us_ti"/></div></div>
    <div class="row"><div class="field"><label>Provider username or client id</label><input id="us_un"/></div><div class="field"><label>Provider API key or secret</label><input id="us_key" placeholder="leave blank to keep"/></div></div>
    <p style="font-size:13px">Callback address: <code id="us_url"></code> <button id="us_rot">New address</button></p>
    <h3 style="margin:10px 0 4px">Menus</h3><div id="us_pr"></div>
    <label style="font-size:13px"><input type="checkbox" style="width:auto" id="us_sms"/> SMS commands: OFFERS, ACCEPT &lt;number&gt;, DECLINE &lt;number&gt;, SPONSOR &lt;number&gt; &lt;phone&gt; &lt;name&gt;, SAVINGS, HNN</label>
    <p><button class="primary" id="us_save">Save</button></p></div>
  <div class="card"><h2>Try it as a phone</h2><p class="muted" style="font-size:13px;margin-top:0">Works even while USSD is off. Uses real data for that number, so a choice like Accept really accepts.</p>
    <div class="row"><div class="field"><label>Phone number</label><input id="us_ph" placeholder="0593845652"/></div></div>
    <pre id="us_scr" style="background:#14231e;color:#e9f5ee;border-radius:12px;padding:14px;min-height:120px;max-width:360px;white-space:pre-wrap;font-size:14px"></pre>
    <div class="row" style="max-width:360px"><div class="field"><label>Your answer</label><input id="us_in" inputmode="numeric"/></div><div class="field"><label>&nbsp;</label><button id="us_send">Send</button></div></div>
    <button id="us_dial">Dial</button></div>`;
  first.parentNode.appendChild(p);
  let C = null; let steps = [];
  const load = guard(async () => {
    const o = await call('GET', ''); C = o.config;
    q('us_on').checked = C.enabled; q('us_pv').value = C.provider; q('us_sc').value = C.serviceCode; q('us_ti').value = C.title; q('us_un').value = C.credentials.username; q('us_key').value = ''; q('us_key').placeholder = C.credentials.apiKey || 'leave blank to keep'; q('us_sms').checked = C.smsCommands; q('us_url').textContent = o.callbackUrl;
    q('us_pr').innerHTML = Object.entries(C.productLabels).map(([k, l]) => `<label style="font-size:13px;display:block"><input type="checkbox" style="width:auto" id="us_p_${k}" ${C.products[k] ? 'checked' : ''}/> ${esc(l)}</label>`).join('');
  });
  q('us_save').onclick = guard(async () => { const products = {}; for (const k of Object.keys(C.productLabels)) products[k] = q('us_p_' + k).checked; const cr = { username: q('us_un').value }; if (q('us_key').value) cr.apiKey = q('us_key').value;
    await call('PUT', '', { enabled: q('us_on').checked, provider: q('us_pv').value, serviceCode: q('us_sc').value, title: q('us_ti').value, products, smsCommands: q('us_sms').checked, credentials: cr }); toast('Saved'); load(); });
  q('us_rot').onclick = guard(async () => { if (!confirm('Make a new callback address? Update it in your provider dashboard.')) return; const o = await call('POST', '/rotate'); q('us_url').textContent = o.callbackUrl; });
  const show = (reply) => { const end = /^END/.test(reply); q('us_scr').textContent = reply.replace(/^(CON|END) /, '') + (end ? '\n\n(session ended)' : ''); if (end) steps = []; };
  q('us_dial').onclick = guard(async () => { steps = []; show((await call('POST', '/simulate', { phone: q('us_ph').value, text: '' })).reply); });
  q('us_send').onclick = guard(async () => { steps.push(q('us_in').value.trim()); q('us_in').value = ''; show((await call('POST', '/simulate', { phone: q('us_ph').value, text: steps.join('*') })).reply); });
})();
