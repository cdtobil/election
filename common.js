// Shared helpers for index.html (ballot) and admin.html.
(function () {
  const E = {};
  E.NO = '__no';
  E.METHODS = { plurality: 'One pick', approval: 'Approval', ranked: 'Ranked choice', yesno: 'Yes / No' };
  E.isYN = p => (p.candidates || []).length === 1;
  E.mLabel = p => E.isYN(p) ? E.METHODS.yesno : E.METHODS[p.method];
  E.esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  E.pct = x => (Math.round(x * 10) / 10).toFixed(1) + '%';
  E.fmtT = t => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  E.initials = n => String(n || '').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
  // A photo link may end in "#p=X,Y,Z": X/Y = focus point in %, Z = zoom. Set by dragging in admin Setup.
  E.parsePhoto = u => {
    u = typeof u === 'string' ? u.trim() : '';
    const m = /#p=(\d{1,3}(?:\.\d+)?),(\d{1,3}(?:\.\d+)?),(\d(?:\.\d+)?)$/.exec(u);
    const src = u.replace(/#.*$/, '');
    const cl = (v, lo, hi, d) => { v = parseFloat(v); return isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
    return { src, x: m ? cl(m[1], 0, 100, 50) : 50, y: m ? cl(m[2], 0, 100, 25) : 25, z: m ? cl(m[3], 1, 3, 1) : 1 };
  };
  E.photoUrl = (src, x, y, z) => src ? (x === 50 && y === 25 && z === 1 ? src : `${src}#p=${Math.round(x)},${Math.round(y)},${(+z).toFixed(2)}`) : '';
  E.safeUrl = u => { const s = E.parsePhoto(u).src; return (/^https:\/\/[^\s"'<>#]+$/i.test(s) || /^[\w\-./ ]+\.(png|jpe?g|webp|gif|svg)$/i.test(s)) ? s : ''; };
  E.imgStyle = p => `object-position:${p.x}% ${p.y}%;transform:scale(${p.z});transform-origin:${p.x}% ${p.y}%`;
  E.img = (url, cls) => { const s = E.safeUrl(url); if (!s) return ''; const p = E.parsePhoto(url);
    return `<img class="${cls || ''}" src="${E.esc(s)}" alt="" loading="lazy" referrerpolicy="no-referrer" style="${E.imgStyle(p)}">`; };
  E.av = (url, name, cls) => E.safeUrl(url)
    ? `<span class="${cls || 'av'} avf">${E.img(url)}</span>`
    : `<span class="av ini">${E.esc(E.initials(name))}</span>`;
  // Large portrait frame used on the ballot
  E.portrait = (url, name) => `<span class="pf">${E.safeUrl(url) ? E.img(url) : `<span class="pf-ini">${E.esc(E.initials(name))}</span>`}</span>`;
  document.addEventListener('error', e => { const t = e.target; if (t.tagName === 'IMG') t.style.visibility = 'hidden'; }, true);

  E.groupsOf = list => { const out = []; for (const x of list) { const g = (x.group || '').trim(); if (!out.length || out[out.length - 1].g !== g) out.push({ g, items: [] }); out[out.length - 1].items.push(x); } return out; };
  E.sectioned = (list, fn, wrap) => E.groupsOf(list).map(({ g, items }) => (g ? `<h2 class="sect">${E.esc(g)}</h2>` : '') + wrap(items.map(fn).join(''))).join('');
  E.metro = stops => `<div class="scroll"><div class="metro" role="list" style="min-width:${Math.max(520, stops.length * 92)}px">${stops.map(s => `<div class="stop ${s.cls || ''}" role="listitem"><span class="dot"></span>${E.esc(s.label)}<small>${E.esc(s.sub || '')}</small></div>`).join('')}</div></div>`;

  E.api = async (action, data) => {
    const url = window.ELECTION_API;
    if (!url) throw Object.assign(new Error('This site isn’t connected yet: paste your Apps Script web app URL into config.js.'), { setup: true });
    let r;
    try {
      r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(Object.assign({ action }, data || {})) });
    } catch (e) { throw new Error('Couldn’t reach the election server. Check your connection and try again.'); }
    let j;
    try { j = await r.json(); } catch (e) { throw new Error('The election server sent an unexpected reply. Check the web app is deployed with access for “Anyone”.'); }
    if (!j.ok) throw Object.assign(new Error(j.error || 'Request failed.'), { auth: j.auth === false });
    return j;
  };

  // Published results (what voters see after closing)
  E.publishedHtml = R => {
    if (!R) return '';
    const card = r => `<article class="card race"><header><h3>${E.esc(r.name)}</h3><span class="tag">${E.esc(E.METHODS[r.method] || '')}</span>${r.tied && r.tied.length ? '<span class="tag tie">Tie</span>' : ''}${r.rejected ? '<span class="tag tie">Not elected</span>' : ''}</header>
      ${(r.rows || []).map(x => `<div class="bar ${x.won ? 'win' : ''}"><span class="nm">${(r.rows || []).some(y => E.safeUrl(y.photo)) ? E.av(x.photo, x.name) : ''}${E.esc(x.name)}${x.won ? ' · elected' : ''}</span><span class="tr"><i style="width:${Math.max(0, Math.min(100, +x.pct || 0))}%"></i></span><span class="v">${E.esc(x.votes)} · ${E.esc(E.pct(+x.pct || 0))}</span></div>`).join('')}</article>`;
    return `<h2 style="font-size:32px;margin:8px 0 6px">Results</h2><p class="muted">${E.esc(R.valid)} ballots · turnout ${E.esc(E.pct(R.issued ? R.valid / R.issued * 100 : 0))} · published ${E.esc(E.fmtT(R.publishedAt))}</p>
      ${E.sectioned(R.races || [], card, s => `<div class="races">${s}</div>`)}`;
  };

  window.EL = E;
})();
