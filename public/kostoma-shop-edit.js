/* Master Control: edit one Kostoma shop. Details, wallet, status, list-only, which partner Click to Pay uses,
   and the shop's items (add, edit, remove, replace the whole list from a file, or clear it). Opened by ksEdit(id). */
'use strict';
(function () {
  const call = async (method, path, body) => { const r = await fetch('/api/platform/kostoma' + path, { method: method || 'GET', headers: H(), body: body ? JSON.stringify(body) : undefined }); const o = await r.json().catch(() => null); if (!r.ok) throw new Error((o && (o.error || o.message)) || 'HTTP ' + r.status); return o; };
  const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message); } };
  const q = (id) => document.getElementById(id);
  let S = null; let CATS = {};
  function box() {
    let d = q('kse_box'); if (d) return d;
    d = document.createElement('div'); d.id = 'kse_box'; d.className = 'card'; d.style.cssText = 'margin:14px 0;border-top:4px solid #e0a800';
    const host = q('ks_list'); (host && host.parentNode ? host.parentNode : document.body).insertBefore(d, host ? host.nextSibling : null); return d;
  }
  const field = (id, label, v, ph) => `<div class="field"><label>${esc(label)}</label><input id="${id}" value="${esc(v == null ? '' : String(v))}" placeholder="${esc(ph || '')}"/></div>`;
  async function draw() {
    const items = (await call('GET', '/shops/' + encodeURIComponent(S.id) + '/inventory')).items;
    const payOpts = `<option value="auto" ${S.payPartner === 'auto' ? 'selected' : ''}>HNN's choice (now ${esc(S.payDefault === 'payaza' ? 'Payaza' : 'Paystack')})</option>` + (S.payChoices || []).map((c) => `<option value="${esc(c.id)}" ${S.payPartner === c.id ? 'selected' : ''}>${esc(c.name)}${c.visibility === 'preview' ? ' (preview only)' : ''}</option>`).join('');
    const cats = Object.entries(CATS).map(([k, l]) => `<option value="${esc(k)}">${esc(l)}</option>`).join('');
    box().innerHTML = `<h2 style="margin-top:0">Edit shop: ${esc(S.name)} <button class="ghost" style="float:right" onclick="document.getElementById('kse_box').remove()">Close</button></h2>
      <p class="muted" style="font-size:13px;margin-top:0">Shop code ${esc(S.code)} · owner ${esc(S.ownerPhone || 'not claimed yet')}</p>
      <div class="row">${field('kse_name', 'Shop name', S.name)}${field('kse_area', 'Area', S.area)}<div class="field"><label>Type</label><select id="kse_kind"><option value="store" ${S.kind === 'store' ? 'selected' : ''}>General store</option><option value="pharmacy" ${S.kind === 'pharmacy' ? 'selected' : ''}>Pharmacy</option></select></div>${field('kse_lic', 'Licence', S.licence)}</div>
      <div class="row">${field('kse_wp', 'Wallet provider', S.wallet.provider)}${field('kse_wn', 'Wallet number', S.wallet.number)}${field('kse_wname', 'Name on wallet', S.wallet.name)}</div>
      <div class="row"><div class="field"><label>Status</label><select id="kse_st">${['active', 'pending', 'suspended'].map((x) => `<option ${S.status === x ? 'selected' : ''}>${x}</option>`).join('')}</select></div><div class="field"><label>Click to Pay uses</label><select id="kse_pp">${payOpts}</select></div><label style="font-size:13px;align-self:end"><input type="checkbox" style="width:auto" id="kse_io" ${S.inventoryOnly ? 'checked' : ''}/> Only items from the list</label></div>
      <button class="primary" id="kse_save">Save shop</button>
      <h3 style="margin:16px 0 6px">Items and prices (${items.length})</h3>
      ${items.length ? `<table style="width:100%;font-size:13px"><tr><th>Item</th><th>Category</th><th>Brand</th><th>Price</th><th></th></tr>${items.map((i) => `<tr><td>${esc(i.name)}</td><td>${esc(i.categoryLabel || i.category)}</td><td>${esc(i.brand)}</td><td>${Number(i.price).toFixed(2)}</td><td><button class="ghost" data-ed="${esc(i.id)}">Edit</button> <button class="ghost" data-rm="${esc(i.id)}">Remove</button></td></tr>`).join('')}</table>` : '<p class="muted">No items yet.</p>'}
      <div class="row" style="margin-top:8px">${field('kse_in', 'Item', '', 'Rice 5kg')}${field('kse_ip', 'Price', '', '62.50')}<div class="field"><label>Category</label><select id="kse_ic">${cats}</select></div>${field('kse_ib', 'Brand (optional)', '')}</div>
      <input type="hidden" id="kse_rep" value=""/><button id="kse_add">Add item</button> <span id="kse_editing" class="muted" style="font-size:13px"></span>
      <h3 style="margin:16px 0 6px">Set the shop up again</h3>
      <p class="muted" style="font-size:13px;margin-top:0">Replace the whole list from a CSV or Excel file (columns item, price, category, brand), or clear it. Offers already sent are not changed.</p>
      <input type="file" id="kse_file" accept=".csv,.txt,.xlsx" style="width:auto"/> <button id="kse_check">Check file</button> <button class="primary" id="kse_replace">Replace the list</button> <button class="ghost" id="kse_clear">Remove all items</button>
      <div id="kse_res" class="muted" style="font-size:13px;margin-top:6px"></div>`;
    q('kse_save').onclick = guard(async () => {
      S = (await call('PUT', '/shops/' + encodeURIComponent(S.id), { name: q('kse_name').value, area: q('kse_area').value, kind: q('kse_kind').value, licence: q('kse_lic').value, status: q('kse_st').value, payPartner: q('kse_pp').value, inventoryOnly: q('kse_io').checked, wallet: { provider: q('kse_wp').value, number: q('kse_wn').value, name: q('kse_wname').value } })).shop;
      toast('Shop saved'); if (window.kLoadShops) window.kLoadShops(); draw();
    });
    q('kse_add').onclick = guard(async () => { await call('POST', '/shops/' + encodeURIComponent(S.id) + '/inventory', { name: q('kse_in').value, price: Number(String(q('kse_ip').value).replace(',', '.')), category: q('kse_ic').value, brand: q('kse_ib').value, replaces: q('kse_rep').value || undefined }); toast('Item saved'); draw(); });
    box().querySelectorAll('[data-rm]').forEach((b) => { b.onclick = guard(async () => { await call('DELETE', '/shops/' + encodeURIComponent(S.id) + '/inventory/' + encodeURIComponent(b.dataset.rm)); draw(); }); });
    box().querySelectorAll('[data-ed]').forEach((b) => { b.onclick = () => { const i = items.find((x) => x.id === b.dataset.ed); q('kse_in').value = i.name; q('kse_ip').value = i.price; q('kse_ic').value = i.category; q('kse_ib').value = i.brand || ''; q('kse_rep').value = i.id; q('kse_add').textContent = 'Save item'; q('kse_editing').textContent = 'Editing ' + i.name; q('kse_in').focus(); }; });
    const upload = async (dry) => {
      const f = q('kse_file').files[0]; if (!f) { toast('Choose a file first'); return; }
      const data = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] || ''); r.onerror = no; r.readAsDataURL(f); });
      const o = await call('POST', '/shops/' + encodeURIComponent(S.id) + '/inventory/import', { filename: f.name, data, mode: 'replace', dryRun: dry });
      q('kse_res').innerHTML = `${dry ? 'Checked, nothing saved: ' : 'Replaced: '}${o.added} items${o.skipped.length ? `, ${o.skipped.length} skipped (${o.skipped.slice(0, 4).map((x) => `row ${x.row}: ${esc(x.reason)}`).join(' · ')})` : ''}.`;
      if (!dry) draw().then(() => { q('kse_res').textContent = `Replaced: the list now has ${o.total} items.`; });
    };
    q('kse_check').onclick = guard(() => upload(true));
    q('kse_replace').onclick = guard(async () => { if (confirm('Replace every item at this shop with the file?')) await upload(false); });
    q('kse_clear').onclick = guard(async () => { if (!confirm('Remove every item from this shop?')) return; const o = await call('DELETE', '/shops/' + encodeURIComponent(S.id) + '/inventory'); toast(`Removed ${o.removed} items`); draw(); });
  }
  window.ksEdit = guard(async (id) => {
    S = (await call('GET', '/shops/' + encodeURIComponent(id))).shop; if (!Object.keys(CATS).length) CATS = (await call('GET', '/config')).categories || {};
    await draw(); box().scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
})();
