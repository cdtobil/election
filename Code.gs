/**
 * Election runner: back end (Google Apps Script, bound to a Google Sheet).
 *
 * Sheets it uses (created by setup()):
 *   Codes    : one voter code per row, and whether it has been used
 *   Ballots  : one anonymous ballot per row (no code is stored with a ballot)
 *   Results  : written when you publish results
 *   Settings : A1 = election setup (JSON), A2 = published results (JSON). Don't edit by hand.
 *
 * Run setup() once from the editor, then Deploy > New deployment > Web app
 * (Execute as: Me, Who has access: Anyone). See README.md.
 */

const SHEET = { codes: 'Codes', ballots: 'Ballots', results: 'Results', settings: 'Settings' };
const CODE_AB = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const NO = '__no';
const METHODS = ['plurality', 'approval', 'ranked'];

/* ---------------- one-time setup ---------------- */
function setup() {
  const ss = SpreadsheetApp.getActive();
  Object.keys(SHEET).forEach(k => { if (!ss.getSheetByName(SHEET[k])) ss.insertSheet(SHEET[k]); });
  const codes = ss.getSheetByName(SHEET.codes);
  if (codes.getLastRow() === 0) codes.appendRow(['Code', 'Used']);
  const ballots = ss.getSheetByName(SHEET.ballots);
  if (ballots.getLastRow() === 0) ballots.appendRow(['Ballot ID', 'Submitted at (UTC)', 'Choices (JSON)']);
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('ADMIN_KEY')) props.setProperty('ADMIN_KEY', randomString_(24));
  if (!props.getProperty('STATUS')) props.setProperty('STATUS', 'draft');
  Logger.log('Setup complete. Your admin key is:  ' + props.getProperty('ADMIN_KEY'));
  Logger.log('Keep it secret. You type it into admin.html to manage the election.');
}

/** Run this from the editor if you lose the key or want a new one. */
function showAdminKey() { Logger.log(PropertiesService.getScriptProperties().getProperty('ADMIN_KEY')); }
function resetAdminKey() {
  PropertiesService.getScriptProperties().setProperty('ADMIN_KEY', randomString_(24));
  showAdminKey();
}

/* ---------------- web entry points ---------------- */
function doGet() { return json_({ ok: true, service: 'election-runner' }); }

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'Bad request.' }); }
  const h = HANDLERS[req && req.action];
  if (!h) return json_({ ok: false, error: 'Unknown action.' });
  if (h.admin && !isAdmin_(req.key)) return json_({ ok: false, auth: false, error: 'Wrong admin key.' });
  try {
    const out = h.fn(req) || {};
    out.ok = true;
    return json_(out);
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

const HANDLERS = {
  public:      { fn: publicInfo_ },
  checkCode:   { fn: checkCode_ },
  vote:        { fn: vote_ },
  login:       { admin: true, fn: () => ({}) },
  dashboard:   { admin: true, fn: dashboard_ },
  saveConfig:  { admin: true, fn: saveConfig_ },
  setStatus:   { admin: true, fn: setStatus_ },
  genCodes:    { admin: true, fn: genCodes_ },
  publish:     { admin: true, fn: publish_ },
  unpublish:   { admin: true, fn: unpublish_ },
  uploadImage: { admin: true, fn: uploadImage_ },
  reset:       { admin: true, fn: reset_ }
};

/* ---------------- voter actions ---------------- */
function publicInfo_() {
  const status = getStatus_();
  return { status: status, config: getConfig_(), results: status === 'closed' ? getResults_() : null };
}

function checkCode_(req) {
  if (getStatus_() !== 'open') throw new Error('Voting is not open.');
  const found = findCode_(req.code);
  if (!found) return { valid: false, error: 'That code isn’t valid for this election. Check it and try again.' };
  if (found.used) return { valid: false, error: 'This code has already been used to vote.' };
  return { valid: true };
}

function vote_(req) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error('The server is busy. Please try again in a moment.');
  try {
    if (getStatus_() !== 'open') throw new Error('Voting is not open.');
    const cfg = getConfig_();
    if (!cfg) throw new Error('The election is not set up.');
    const found = findCode_(req.code);
    if (!found) throw new Error('That code isn’t valid for this election.');
    if (found.used) throw new Error('This code has already been used to vote.');
    const choices = cleanChoices_(cfg, req.choices || {});
    const ss = SpreadsheetApp.getActive();
    ss.getSheetByName(SHEET.codes).getRange(found.row, 2).setValue(true);
    const id = 'B-' + Utilities.getUuid().replace(/-/g, '').slice(0, 10);
    const readable = cfg.positions.map(p => readableChoice_(p, choices[p.id]));
    ss.getSheetByName(SHEET.ballots).appendRow([id, new Date().toISOString()].concat(readable, [JSON.stringify(choices)]));
    SpreadsheetApp.flush();
    return { ballotId: id };
  } finally {
    lock.releaseLock();
  }
}

/* ---------------- admin actions ---------------- */
function dashboard_() {
  const ss = SpreadsheetApp.getActive();
  const cs = ss.getSheetByName(SHEET.codes);
  const codes = cs.getLastRow() > 1 ? cs.getRange(2, 1, cs.getLastRow() - 1, 2).getValues()
    .filter(r => r[0]).map(r => ({ code: String(r[0]), used: r[1] === true || String(r[1]).toUpperCase() === 'TRUE' })) : [];
  return { status: getStatus_(), config: getConfig_(), results: getResults_(), codes: codes, ballots: readBallots_() };
}

function saveConfig_(req) {
  const cfg = validateConfig_(req.config);
  const old = getConfig_();
  const nBallots = readBallots_().length;
  if (nBallots && old && fingerprint_(old) !== fingerprint_(cfg))
    throw new Error('Ballots have been cast, so positions, candidates and voting methods can’t change now. Titles, sections and images still can.');
  settings_().getRange('A1').setValue(JSON.stringify(cfg));
  if (!nBallots) writeBallotHeader_(cfg);
  return { config: cfg };
}

function setStatus_(req) {
  const s = req.status;
  if (['draft', 'open', 'closed'].indexOf(s) < 0) throw new Error('Unknown status.');
  if (s === 'open') {
    const cfg = getConfig_();
    if (!cfg || !cfg.positions.length) throw new Error('Save the setup first.');
    if (!dashboard_().codes.length) throw new Error('Generate voter codes first.');
  }
  if (s === 'draft' && readBallots_().length) throw new Error('Ballots exist, so the election can’t go back to draft.');
  PropertiesService.getScriptProperties().setProperty('STATUS', s);
  return { status: s };
}

function genCodes_(req) {
  const n = Math.floor(Number(req.n));
  if (!(n >= 1 && n <= 2000)) throw new Error('Choose between 1 and 2000 codes.');
  const cs = SpreadsheetApp.getActive().getSheetByName(SHEET.codes);
  const have = {};
  if (cs.getLastRow() > 1) cs.getRange(2, 1, cs.getLastRow() - 1, 1).getValues().forEach(r => { have[norm_(r[0])] = 1; });
  const fresh = [];
  while (fresh.length < n) {
    const raw = randomString_(12), k = norm_(raw);
    if (!have[k]) { have[k] = 1; fresh.push([raw.replace(/(.{4})(?=.)/g, '$1-'), false]); }
  }
  cs.getRange(cs.getLastRow() + 1, 1, fresh.length, 2).setValues(fresh);
  return { added: fresh.map(r => r[0]) };
}

function publish_(req) {
  if (getStatus_() !== 'closed') throw new Error('Close voting before publishing results.');
  const r = req.results;
  if (!r || !Array.isArray(r.races)) throw new Error('No results to publish.');
  const json = JSON.stringify(r);
  if (json.length > 45000) throw new Error('Results are too large to publish.');
  settings_().getRange('A2').setValue(json);
  const sh = SpreadsheetApp.getActive().getSheetByName(SHEET.results);
  sh.clear();
  const rows = [['Section', 'Position', 'Candidate', 'Votes', '% of those voting in race', 'Elected']];
  r.races.forEach(race => (race.rows || []).forEach(x =>
    rows.push([race.group || '', race.name, x.name, x.votes, x.pct, x.won ? 'Yes' : ''])));
  sh.getRange(1, 1, rows.length, rows[0].length).setValues(rows);
  sh.getRange(1, 1, 1, rows[0].length).setFontWeight('bold');
  return {};
}

/**
 * Start again from zero: back up then delete all ballots and codes, remove published
 * results and return to draft. Positions, candidates and photos are kept.
 */
function reset_(req) {
  if (req.confirm !== 'RESET') throw new Error('Type RESET to confirm.');
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error('The server is busy. Please try again in a moment.');
  try {
    const ss = SpreadsheetApp.getActive();
    const stamp = Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd HH:mm:ss');
    const backedUp = [];
    [SHEET.ballots, SHEET.codes].forEach(name => {
      const sh = ss.getSheetByName(name);
      if (sh.getLastRow() > 1) {
        const copy = sh.copyTo(ss);
        copy.setName('Backup ' + name + ' ' + stamp);
        backedUp.push(copy.getName());
      }
    });
    const cs = ss.getSheetByName(SHEET.codes);
    cs.clear();
    cs.getRange(1, 1, 1, 2).setValues([['Code', 'Used']]).setFontWeight('bold');
    const cfg = getConfig_();
    if (cfg) writeBallotHeader_(cfg);
    else { const bs = ss.getSheetByName(SHEET.ballots); bs.clear(); bs.getRange(1, 1, 1, 3).setValues([['Ballot ID', 'Submitted at (UTC)', 'Choices (JSON)']]); }
    ss.getSheetByName(SHEET.results).clear();
    settings_().getRange('A2').setValue('');
    PropertiesService.getScriptProperties().setProperty('STATUS', 'draft');
    SpreadsheetApp.flush();
    return { status: 'draft', backedUp: backedUp };
  } finally {
    lock.releaseLock();
  }
}

function writeBallotHeader_(cfg) {
  const bs = SpreadsheetApp.getActive().getSheetByName(SHEET.ballots);
  const header = ['Ballot ID', 'Submitted at (UTC)'].concat(cfg.positions.map(p => p.name), ['Choices (JSON)']);
  bs.clear();
  bs.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold');
}

function unpublish_() { settings_().getRange('A2').setValue(''); return {}; }

function uploadImage_(req) {
  const m = /^data:(image\/(png|jpeg|webp|gif));base64,(.+)$/.exec(req.dataUrl || '');
  if (!m) throw new Error('Upload a PNG, JPEG, WebP or GIF image.');
  const bytes = Utilities.base64Decode(m[3]);
  if (bytes.length > 3 * 1024 * 1024) throw new Error('That image is too large (3 MB max).');
  const folders = DriveApp.getFoldersByName('Election runner images');
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder('Election runner images');
  const name = String(req.name || 'image').replace(/[^\w.\- ]/g, '').slice(0, 80) || 'image';
  const file = folder.createFile(Utilities.newBlob(bytes, m[1], name));
  try {
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  } catch (err) {
    throw new Error('Your Google account doesn’t allow public image links. Put images in your GitHub repo instead and paste their path.');
  }
  return { url: 'https://drive.google.com/thumbnail?id=' + file.getId() + '&sz=w800' };
}

/* ---------------- helpers ---------------- */
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function settings_() { return SpreadsheetApp.getActive().getSheetByName(SHEET.settings); }
function getStatus_() { return PropertiesService.getScriptProperties().getProperty('STATUS') || 'draft'; }
function getConfig_() { const v = settings_().getRange('A1').getValue(); return v ? JSON.parse(v) : null; }
function getResults_() { const v = settings_().getRange('A2').getValue(); return v ? JSON.parse(v) : null; }
function norm_(c) { return String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

function isAdmin_(key) {
  const real = PropertiesService.getScriptProperties().getProperty('ADMIN_KEY') || '';
  key = String(key || '');
  if (!real || key.length !== real.length) return false;
  let d = 0;
  for (let i = 0; i < real.length; i++) d |= real.charCodeAt(i) ^ key.charCodeAt(i);
  return d === 0;
}

function randomString_(len) {
  let out = '';
  while (out.length < len) {
    const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid() + Utilities.getUuid());
    for (let i = 0; i < bytes.length && out.length < len; i++) {
      const b = bytes[i] & 255;
      if (b < 248) out += CODE_AB[b % 31];
    }
  }
  return out;
}

function findCode_(code) {
  const k = norm_(code);
  if (k.length !== 12) return null;
  const cs = SpreadsheetApp.getActive().getSheetByName(SHEET.codes);
  const n = cs.getLastRow() - 1;
  if (n < 1) return null;
  const vals = cs.getRange(2, 1, n, 2).getValues();
  for (let i = 0; i < vals.length; i++) {
    if (norm_(vals[i][0]) === k) {
      const u = vals[i][1];
      return { row: i + 2, used: u === true || String(u).toUpperCase() === 'TRUE' };
    }
  }
  return null;
}

function readBallots_() {
  const bs = SpreadsheetApp.getActive().getSheetByName(SHEET.ballots);
  const last = bs.getLastRow(), cols = bs.getLastColumn();
  if (last < 2) return [];
  const vals = bs.getRange(2, 1, last - 1, cols).getValues();
  return vals.filter(r => r[0]).map(r => {
    let choices = {};
    try { choices = JSON.parse(r[cols - 1] || '{}'); } catch (e) {}
    const t = r[1] instanceof Date ? r[1].getTime() : Date.parse(r[1]);
    return { id: String(r[0]), t: t || null, choices: choices };
  });
}

function cleanChoices_(cfg, choices) {
  const out = {};
  cfg.positions.forEach(p => {
    let ch = choices[p.id];
    if (!Array.isArray(ch) || !ch.length) return;
    ch = ch.filter((x, i) => typeof x === 'string' && ch.indexOf(x) === i);
    const ids = p.candidates.map(c => c.id);
    if (ids.length === 1) {
      if (ch.length === 1 && (ch[0] === ids[0] || ch[0] === NO)) out[p.id] = ch;
      else throw new Error('Invalid choice for ' + p.name + '.');
      return;
    }
    if (ch.some(x => ids.indexOf(x) < 0)) throw new Error('Invalid choice for ' + p.name + '.');
    if (p.method === 'plurality' && ch.length > p.seats) throw new Error('Too many choices for ' + p.name + '.');
    out[p.id] = ch;
  });
  return out;
}

function readableChoice_(p, ch) {
  if (!ch || !ch.length) return '';
  if (p.candidates.length === 1) return ch[0] === NO ? 'No' : 'Yes';
  const nm = id => (p.candidates.filter(c => c.id === id)[0] || {}).name || '?';
  return p.method === 'ranked' ? ch.map((id, i) => (i + 1) + '. ' + nm(id)).join('; ') : ch.map(nm).join('; ');
}

function cleanUrl_(u) {
  u = String(u || '').trim();
  if (!u) return '';
  if (u.length > 600) throw new Error('An image link is too long.');
  if (/^https:\/\/[^\s"'<>]+$/i.test(u) || /^[\w\-./ ]+\.(png|jpe?g|webp|gif|svg)(#p=[\d.,]+)?$/i.test(u)) return u;
  throw new Error('Image links must start with https:// or be a path to an image in your site.');
}

function str_(s, max, what) {
  s = String(s == null ? '' : s).trim();
  if (s.length > max) throw new Error(what + ' is too long.');
  return s;
}

function validateConfig_(c) {
  if (!c || !Array.isArray(c.positions) || !c.positions.length) throw new Error('Add at least one position.');
  if (c.positions.length > 40) throw new Error('Too many positions.');
  const ids = {};
  const positions = c.positions.map(p => {
    const name = str_(p.name, 120, 'A position name');
    if (!name) throw new Error('Every position needs a name.');
    if (!/^[\w-]{1,24}$/.test(p.id || '') || ids[p.id]) throw new Error('Bad position id.');
    ids[p.id] = 1;
    const method = METHODS.indexOf(p.method) >= 0 ? p.method : 'plurality';
    const cands = (p.candidates || []).map(x => {
      if (!/^[\w-]{1,24}$/.test(x.id || '')) throw new Error('Bad candidate id.');
      const cn = str_(x.name, 120, 'A candidate name');
      if (!cn) throw new Error('Empty candidate name in ' + name + '.');
      const o = { id: x.id, name: cn }, ph = cleanUrl_(x.photo);
      if (ph) o.photo = ph;
      return o;
    });
    if (!cands.length) throw new Error(name + ' needs at least one candidate.');
    if (cands.length > 50) throw new Error(name + ' has too many candidates.');
    const seats = Math.floor(Number(p.seats));
    if (!(seats >= 1) || seats > cands.length) throw new Error(name + ': seats must be between 1 and the number of candidates.');
    return { id: p.id, name: name, group: str_(p.group, 80, 'A section name'), method: method, seats: seats, candidates: cands };
  });
  return { title: str_(c.title, 150, 'The title') || 'Election', intro: str_(c.intro, 500, 'The note'), logo: cleanUrl_(c.logo), positions: positions };
}

function fingerprint_(c) {
  return JSON.stringify(c.positions.map(p => [p.id, p.method, p.seats, p.candidates.map(x => x.id + '|' + x.name)]));
}
