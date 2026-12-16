#!/usr/bin/env node
/*
 * Seat alert for one UTC bus, meant to run on a schedule in GitHub Actions.
 *
 * Each run opens UTC's public seat-availability page (no login), searches the route and
 * date from config.json, reads the free seats of the chosen departure and, when a seat is
 * free, sends a phone push through ntfy. It never books anything.
 *
 * It also tells you when it starts working, once a day that it is still watching, and when
 * it cannot read the page (so a broken monitor never looks like a full bus).
 *
 * Env overrides (used by the tests and the workflow): ALERT_CONFIG, UTC_URL, NTFY_SERVER,
 * NTFY_TOPIC, STATE_DIR, DEBUG_DIR, CHECKS_PER_RUN, GAP_SECONDS, STOP_AFTER, BROWSER_CHANNEL.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const HERE = __dirname;
const cfg = JSON.parse(fs.readFileSync(process.env.ALERT_CONFIG || path.join(HERE, 'config.json'), 'utf8'));
const PAGE_URL = process.env.UTC_URL || cfg.url;
const NTFY_SERVER = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '');
const NTFY_TOPIC = process.env.NTFY_TOPIC || cfg.ntfyTopic || '';
const STATE_DIR = process.env.STATE_DIR || path.join(HERE, '.state');
const DEBUG_DIR = process.env.DEBUG_DIR || path.join(HERE, 'debug');
const CHECKS = Math.max(1, Number(process.env.CHECKS_PER_RUN || cfg.checksPerRun || 1));
const GAP_MS = 1000 * Number(process.env.GAP_SECONDS || cfg.gapSeconds || 150);
const STOP_AFTER = new Date(process.env.STOP_AFTER || cfg.stopAfter);
const FAIL_ALERT_AFTER = 3; // consecutive failed checks before "monitor can't read the page"
const HEARTBEAT_HOUR_IST = 9; // daily "still watching" message after this hour
const HEALTHY = ['available', 'full', 'not-listed'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function ist(d = new Date()) {
  const s = new Date(d.getTime() + 330 * 60000).toISOString();
  return { day: s.slice(0, 10), hour: Number(s.slice(11, 13)), text: `${s.slice(0, 10)} ${s.slice(11, 16)} IST`, hm: s.slice(11, 16) };
}
const log = (...a) => console.log(`[${ist().text}]`, ...a);
function ghOutput(key, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

// ------------------------------------------------------------------ state + notifications
const STATE_FILE = path.join(STATE_DIR, 'state.json');
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return {}; }
}
function saveState(s) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

async function push(title, message, priority = 3, tags = []) {
  log(`PUSH p${priority} "${title}": ${message.replace(/\n/g, ' | ')}`);
  if (!NTFY_TOPIC) return log('  (no ntfy topic configured, not sent)');
  try {
    const res = await fetch(NTFY_SERVER + '/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: NTFY_TOPIC, title, message, priority, tags, click: cfg.clickUrl || undefined }),
    });
    if (!res.ok) log(`  ntfy answered HTTP ${res.status}`);
  } catch (e) {
    log(`  ntfy failed: ${e.message}`);
  }
}

// ------------------------------------------------------------------ page helpers (run inside the page)
function markStationControl({ role, fromPats, toPats }) {
  const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
  const ownText = (el) => (el ? [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' ') : '');
  const keyOf = (e) => {
    let t = [e.id, e.getAttribute('name'), e.getAttribute('placeholder'), e.getAttribute('aria-label'), e.title].filter(Boolean).join(' ');
    if (e.labels) for (const l of e.labels) t += ' ' + l.innerText;
    const cell = e.closest('td,th');
    if (cell && cell.previousElementSibling) t += ' ' + cell.previousElementSibling.innerText;
    const prev = e.previousElementSibling;
    if (prev && !/^(SELECT|INPUT|UL|DIV|TABLE)$/.test(prev.tagName) && (prev.innerText || '').length < 40) t += ' ' + prev.innerText;
    t += ' ' + ownText(e.parentElement);
    return t.replace(/\s+/g, ' ').trim();
  };
  const FROM_RE = /from|source|\bsrc|origin|frm|boarding|leaving/i;
  const TO_RE = /\bto\b|ddl_?to|txt_?to|tostn|tostation|tocity|toplace|\bdest|destination|arriv|alight|going/i;
  const fromRes = fromPats.map((p) => new RegExp(p, 'i'));
  const toRes = toPats.map((p) => new RegExp(p, 'i'));
  const optFor = (s, res) => {
    for (const r of res) {
      const o = [...s.options].find((x) => r.test(x.text));
      if (o) return o;
    }
    return null;
  };
  document.querySelectorAll('[data-utc-from],[data-utc-to]').forEach((e) => {
    e.removeAttribute('data-utc-from');
    e.removeAttribute('data-utc-to');
  });

  const selects = [...document.querySelectorAll('select')].filter((s) => vis(s) && !s.disabled);
  const pickSel = (roleRe, otherRe, res, exclude) =>
    selects.find((s) => s !== exclude && roleRe.test(keyOf(s)) && !otherRe.test(keyOf(s)) && optFor(s, res)) ||
    selects.find((s) => s !== exclude && roleRe.test(keyOf(s)) && optFor(s, res)) ||
    selects.find((s) => s !== exclude && optFor(s, res));
  const fromSel = pickSel(FROM_RE, TO_RE, fromRes, null);
  const toSel = pickSel(TO_RE, FROM_RE, toRes, fromSel);
  const target = role === 'from' ? fromSel : toSel;
  if (target) {
    const o = optFor(target, role === 'from' ? fromRes : toRes);
    target.setAttribute(`data-utc-${role}`, '1');
    return { kind: 'select', key: keyOf(target).slice(0, 100), optionValue: o.value, optionText: o.text.trim(), selected: target.value === o.value };
  }
  // A select clearly meant for this role but without the station (list not filled yet / name differs)
  const named = selects.find((s) => (role === 'from' ? FROM_RE : TO_RE).test(keyOf(s)) && !(role === 'from' ? TO_RE : FROM_RE).test(keyOf(s)));
  if (named) {
    return { kind: 'select-without-station', key: keyOf(named).slice(0, 100), options: [...named.options].slice(0, 25).map((o) => o.text.trim()) };
  }

  const inputs = [...document.querySelectorAll('input[type=text],input[type=search],input:not([type])')].filter(
    (e) => vis(e) && !e.readOnly && !/date|doj|calendar|captcha|mobile|phone|email|pnr|user|pass|otp|ticket/i.test(keyOf(e))
  );
  const fromIn = inputs.find((e) => FROM_RE.test(keyOf(e)) && !TO_RE.test(keyOf(e))) || inputs.find((e) => FROM_RE.test(keyOf(e))) || inputs[0];
  const toIn =
    inputs.find((e) => e !== fromIn && TO_RE.test(keyOf(e)) && !FROM_RE.test(keyOf(e))) ||
    inputs.find((e) => e !== fromIn && TO_RE.test(keyOf(e))) ||
    inputs.find((e) => e !== fromIn);
  const tIn = role === 'from' ? fromIn : toIn;
  if (tIn) {
    tIn.setAttribute(`data-utc-${role}`, '1');
    return { kind: 'input', key: keyOf(tIn).slice(0, 100), value: tIn.value };
  }
  return {
    kind: 'none',
    selects: selects.map((s) => `${keyOf(s).slice(0, 50)} [${[...s.options].slice(0, 5).map((o) => o.text.trim()).join('|')}]`),
    inputs: inputs.map((i) => keyOf(i).slice(0, 50)),
  };
}

function markSuggestion({ pats }) {
  const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
  document.querySelectorAll('[data-utc-sugg]').forEach((e) => e.removeAttribute('data-utc-sugg'));
  const boxRe = /auto|sugg|complet|listbox|dropdown|typeahead|menu|option/i;
  const inBox = (e) => {
    for (let p = e, i = 0; p && i < 6; p = p.parentElement, i++) {
      if (boxRe.test(`${typeof p.className === 'string' ? p.className : ''} ${p.id || ''} ${p.getAttribute('role') || ''}`)) return true;
    }
    return false;
  };
  const cands = [...document.querySelectorAll('li,a,div,span,td,p')].filter(
    (e) => vis(e) && e.children.length <= 2 && !e.closest('select,label') && (e.innerText || '').trim().length < 80 && inBox(e)
  );
  for (const p of pats) {
    const r = new RegExp(p, 'i');
    const hit = cands.find((e) => r.test(e.innerText || ''));
    if (hit) {
      hit.setAttribute('data-utc-sugg', '1');
      return hit.innerText.trim();
    }
  }
  return null;
}

function markDateField() {
  const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
  document.querySelectorAll('[data-utc-date]').forEach((e) => e.removeAttribute('data-utc-date'));
  const keyOf = (e) => {
    let t = [e.id, e.getAttribute('name'), e.getAttribute('placeholder'), e.getAttribute('aria-label'), e.title].filter(Boolean).join(' ');
    if (e.labels) for (const l of e.labels) t += ' ' + l.innerText;
    const cell = e.closest('td,th');
    if (cell && cell.previousElementSibling) t += ' ' + cell.previousElementSibling.innerText;
    return t;
  };
  const inputs = [...document.querySelectorAll('input')].filter((e) => (vis(e) || e.type === 'date') && !/hidden|submit|button|checkbox|radio|image|file/.test(e.type));
  const d = inputs.find((e) => e.type === 'date') || inputs.find((e) => /date|doj|journey|jdate/i.test(keyOf(e))) || inputs.find((e) => /travel|\bdt|_dt|txtdt/i.test(keyOf(e)));
  if (!d) return { kind: 'none' };
  d.setAttribute('data-utc-date', '1');
  return { kind: 'input', type: d.type, value: d.value, placeholder: d.getAttribute('placeholder') || '', readOnly: d.readOnly, key: keyOf(d).slice(0, 100) };
}

function markSearchButton() {
  const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
  document.querySelectorAll('[data-utc-search]').forEach((e) => e.removeAttribute('data-utc-search'));
  const good = /search|show|check|avail|submit|\bgo\b|find|view|get/i;
  const bad = /reset|clear|cancel|log\s*in|login|sign|register|print|home|back|close|book\s*now|logout|refund|pnr/i;
  const els = [...document.querySelectorAll('button,input[type=submit],input[type=button],input[type=image],a[href*="doPostBack"],a[onclick],[role=button]')].filter(
    (e) => vis(e) && !e.disabled
  );
  const scored = els
    .map((e) => {
      const visible = `${e.innerText || ''} ${e.value || ''} ${e.title || ''} ${e.alt || ''}`;
      const all = `${visible} ${e.id} ${e.getAttribute('name') || ''}`;
      let s = 0;
      if (good.test(visible)) s += 3;
      if (/search/i.test(all)) s += 2;
      if (/btn/i.test(all)) s += 1;
      if (e.type === 'submit') s += 1;
      if (bad.test(all)) s -= 10;
      return { e, s, label: all.replace(/\s+/g, ' ').trim() };
    })
    .filter((x) => x.s >= 3)
    .sort((a, b) => b.s - a.s);
  if (!scored.length) return null;
  scored[0].e.setAttribute('data-utc-search', '1');
  return scored[0].label.slice(0, 80);
}

function extractResults({ dep, dest }) {
  const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
  const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const depRe = new RegExp(dep, 'i');
  const destRe = dest ? new RegExp(dest, 'i') : null;
  const timeRe = /\b\d{1,2}[:.]\d{2}\b/;
  const out = { tables: 0, rows: [], otherRows: 0, message: '', captcha: false, notes: [] };
  out.captcha = !!document.querySelector('img[src*="captcha" i],input[name*="captcha" i],input[id*="captcha" i],.g-recaptcha,iframe[src*="recaptcha"]');
  const body = norm(document.body.innerText);
  const m = body.match(/[^.|]{0,60}(no (bus|buses|service|services|record|records|data)\b[^.|]{0,60}|not available[^.|]{0,40}|house\s*full|sold\s*out)/i);
  if (m) out.message = m[0].trim().slice(0, 160);

  // 1) results in tables (ASP.NET GridView style)
  for (const table of document.querySelectorAll('table')) {
    if (!vis(table) || table.rows.length < 2) continue;
    const trs = [...table.rows];
    let h = trs.findIndex((r) => r.querySelector('th'));
    if (h < 0) h = 0;
    const headers = [...trs[h].cells].map((c) => norm(c.innerText).toLowerCase());
    const seatScore = (x) => (/avail|avl|vacan|free|left|balance|bal\./.test(x) ? 2 : 0) + (/seat/.test(x) ? 1 : 0);
    let seatCol = -1;
    let best = 1; // needs an "available"-type word; a plain "Total Seats" column is never used
    headers.forEach((x, i) => {
      if (seatScore(x) > best) { best = seatScore(x); seatCol = i; }
    });
    const depCol = headers.findIndex((x) => /dep|start|departure|boarding time/.test(x));
    let dataRows = 0;
    for (let i = h + 1; i < trs.length; i++) {
      const tr = trs[i];
      if (tr.querySelector('table')) continue; // page-layout rows that wrap other tables
      const cells = [...tr.cells].map((c) => norm(c.innerText));
      const text = norm(tr.innerText);
      if (!text) continue;
      dataRows++;
      const depText = depCol >= 0 && cells[depCol] !== undefined ? cells[depCol] : text;
      if (!depRe.test(depText)) {
        if (timeRe.test(text)) out.otherRows++;
        continue;
      }
      let seats = null;
      if (seatCol >= 0 && cells[seatCol] !== undefined) {
        const n = cells[seatCol].match(/\d+/);
        if (n) seats = Number(n[0]);
        else if (/full|nil|sold/i.test(cells[seatCol])) seats = 0;
      }
      out.rows.push({ text: text.slice(0, 300), seats, seatHeader: seatCol >= 0 ? headers[seatCol] : null, destOk: destRe ? destRe.test(text) : null });
    }
    if (dataRows) out.tables++;
  }

  // 2) results as cards / list items
  if (!out.rows.length) {
    const seatInfoRe = /\d+\s*seats?\s*(left|avail\w*|vacant|free)|(avail\w*|avl\.?|vacant)\s*(seats?)?\s*[:\-=]?\s*\d+|sold\s*out|house\s*full|\bfull\b/gi;
    const hits = [...document.querySelectorAll('td,span,div,b,strong,p,li,label,h1,h2,h3,h4,h5,h6,time')].filter(
      (e) => e.children.length <= 3 && vis(e) && depRe.test(e.innerText || '') && norm(e.innerText).length < 40
    );
    const blocks = new Set();
    for (const hit of hits) {
      let el = hit;
      while (el && el !== document.body && !((el.innerText || '').match(seatInfoRe) || []).length) el = el.parentElement;
      if (!el || el === document.body) continue;
      const count = ((el.innerText || '').match(seatInfoRe) || []).length;
      if (count === 1) blocks.add(el);
      else out.notes.push(`ambiguous block with ${count} seat counts: ${norm(el.innerText).slice(0, 80)}`);
    }
    const list = [...blocks].filter((b) => ![...blocks].some((o) => o !== b && b.contains(o)));
    for (const b of list) {
      const text = norm(b.innerText);
      out.rows.push({ text: text.slice(0, 300), seats: null, seatHeader: null, destOk: destRe ? destRe.test(text) : null });
    }
    if (!list.length) {
      // count other bus-looking blocks so "search worked but my bus isn't listed" can be told apart from "search failed"
      out.otherRows += [...document.querySelectorAll('li,div,tr')].filter((e) => e.children.length < 15 && timeRe.test(e.innerText || '') && /seat/i.test(e.innerText || '')).length;
    }
  }
  return out;
}

// ------------------------------------------------------------------ node-side steps
function parseSeats(text) {
  const pats = [
    /(?:avail\w*|avl\.?|vacant)\s*(?:seats?)?\s*[:\-=]?\s*(\d{1,3})\b/i,
    /\b(\d{1,3})\s*seats?\s*(?:avail\w*|left|vacant|free)/i,
    /\b(\d{1,3})\s*(?:avail\w*|left)\b/i,
  ];
  for (const p of pats) {
    const m = text.match(p);
    if (m) return Number(m[1]);
  }
  if (/\b(full|sold\s*out|no\s*seats?|house\s*full)\b/i.test(text)) return 0;
  return null;
}

function formatDate(ymd, sample) {
  const [Y, M, D] = ymd.split('-');
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(M) - 1];
  const s = (sample || '').trim();
  let m;
  if ((m = s.match(/^\d{4}([-\/.])\d{1,2}\1\d{1,2}$/))) return `${Y}${m[1]}${M}${m[1]}${D}`;
  if ((m = s.match(/^\d{1,2}([-\/. ])([A-Za-z]{3})\1(\d{2}|\d{4})$/))) {
    const mon = m[2] === m[2].toUpperCase() ? MON.toUpperCase() : MON;
    return `${D}${m[1]}${mon}${m[1]}${m[3].length === 2 ? Y.slice(2) : Y}`;
  }
  if ((m = s.match(/^\d{1,2}([-\/.])\d{1,2}\1\d{4}$/))) return `${D}${m[1]}${M}${m[1]}${Y}`;
  if ((m = s.match(/^dd([-\/. ])mmm\1yy(yy)?$/i))) return `${D}${m[1]}${MON}${m[1]}${m[2] ? Y : Y.slice(2)}`;
  if ((m = s.match(/^dd([-\/.])mm\1yyyy$/i))) return `${D}${m[1]}${M}${m[1]}${Y}`;
  if ((m = s.match(/^yyyy([-\/.])mm\1dd$/i))) return `${Y}${m[1]}${M}${m[1]}${D}`;
  if (/^mm\/dd\/yyyy$/i.test(s)) return `${M}/${D}/${Y}`;
  return `${D}/${M}/${Y}`; // the usual Indian format
}

async function settle(page, ms = 20000) {
  await page.waitForTimeout(700);
  await page.waitForLoadState('domcontentloaded', { timeout: ms }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: ms }).catch(() => {});
}

async function setStation(page, role) {
  const want = cfg[role];
  const info = await page.evaluate(markStationControl, { role, fromPats: cfg.from.match, toPats: cfg.to.match });
  const loc = page.locator(`[data-utc-${role}]`).first();
  if (info.kind === 'select') {
    if (!info.selected) {
      await loc.selectOption(info.optionValue);
      await settle(page); // many ASP.NET pages post back here to fill the next list
    }
    return `picked "${info.optionText}" in select (${info.key})`;
  }
  if (info.kind === 'input') {
    await loc.click();
    await loc.fill('');
    await loc.pressSequentially(want.search, { delay: 70 });
    await page.waitForTimeout(1500);
    const sug = await page.evaluate(markSuggestion, { pats: want.match });
    if (sug) {
      await page.locator('[data-utc-sugg]').first().click();
      await settle(page);
      return `typed "${want.search}", picked suggestion "${sug}" (${info.key})`;
    }
    await loc.press('Tab').catch(() => {});
    return `typed "${want.search}" (no suggestion list seen) (${info.key})`;
  }
  throw new Error(`${role} station: ${JSON.stringify(info)}`);
}

async function setDate(page) {
  const info = await page.evaluate(markDateField);
  if (info.kind !== 'input') throw new Error('no journey-date field found');
  const loc = page.locator('[data-utc-date]').first();
  const value = info.type === 'date' ? cfg.date : formatDate(cfg.date, info.value || info.placeholder);
  if (!info.readOnly) await loc.fill(value, { timeout: 5000 }).catch(() => {});
  // readonly calendar fields and masked inputs: set the value directly, then tell the page
  await loc.evaluate((el, v) => {
    if (el.value !== v) el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
  await page.keyboard.press('Escape').catch(() => {});
  await settle(page);
  return `"${value}" (field showed "${info.value || info.placeholder}", ${info.key})`;
}

function classify(result, found) {
  result.message = found.message;
  result.captcha = found.captcha;
  result.otherRows = found.otherRows;
  if (found.notes.length) result.notes.push(...found.notes);
  let rows = found.rows;
  if (rows.some((r) => r.destOk)) rows = rows.filter((r) => r.destOk);
  for (const r of rows) if (r.seats === null) r.seats = parseSeats(r.text);
  result.rows = rows;
  const want = Math.max(1, cfg.seatsWanted || 1);
  if (!rows.length) {
    if (found.captcha) result.status = 'captcha';
    else if (found.otherRows > 0 || found.message) result.status = 'not-listed';
    else {
      result.status = 'error';
      result.error = 'search ran but no bus list was found';
    }
    return;
  }
  const known = rows.filter((r) => r.seats !== null);
  result.seats = known.length ? Math.max(...known.map((r) => r.seats)) : null;
  if (result.seats !== null && result.seats >= want) result.status = 'available';
  else if (known.length === rows.length) result.status = 'full';
  else result.status = 'unknown';
}

async function checkOnce(browser) {
  const result = { at: new Date().toISOString(), url: PAGE_URL, status: 'error', seats: null, rows: [], notes: [], popups: [] };
  const context = await browser.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata', viewport: { width: 1366, height: 900 } });
  const onDialog = (d) => {
    result.popups.push(d.message());
    d.accept().catch(() => {});
  };
  context.on('page', (p) => p.on('dialog', onDialog));
  let page = await context.newPage();
  page.on('dialog', onDialog);
  try {
    await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await settle(page);
    await snap(page, '1-start');
    result.notes.push(`from: ${await setStation(page, 'from')}`);
    result.notes.push(`to: ${await setStation(page, 'to')}`);
    result.notes.push(`date: ${await setDate(page)}`);
    await snap(page, '2-filled');
    const btn = await page.evaluate(markSearchButton);
    if (!btn) throw new Error('no Search button found');
    result.notes.push(`search button: ${btn}`);
    const newTab = context.waitForEvent('page', { timeout: 5000 }).catch(() => null);
    await page.locator('[data-utc-search]').first().click({ timeout: 10000 });
    const np = await newTab;
    if (np) {
      page = np;
      result.notes.push('results opened in a new tab');
    }
    await settle(page, 30000);
    await snap(page, '3-results');
    const found = await page.evaluate(extractResults, { dep: cfg.departure.match, dest: (cfg.to.match || [])[0] || '' });
    classify(result, found);
    result.pageUrl = page.url();
  } catch (e) {
    result.status = 'error';
    result.error = String(e.message || e).split('\n')[0].slice(0, 300);
    await snap(page, '9-error');
  } finally {
    await context.close().catch(() => {});
  }
  return result;
}

async function snap(page, label) {
  try {
    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    fs.writeFileSync(path.join(DEBUG_DIR, `${label}.html`), await page.content());
    await page.screenshot({ path: path.join(DEBUG_DIR, `${label}.png`), fullPage: true });
  } catch (e) {
    log(`  (snapshot ${label} failed: ${e.message.split('\n')[0]})`);
  }
}

// ------------------------------------------------------------------ alert logic
async function handle(result, state) {
  const now = Date.now();
  const t = ist();
  const rowText = result.rows.map((r) => r.text).join('\n').slice(0, 400);
  let publish = false;
  if (result.status === 'available') {
    await push(
      `SEAT FREE: ${cfg.departure.label} bus to ${cfg.to.search}`,
      `${result.seats} seat(s) free right now (${t.hm} IST) on the ${cfg.journey}.\nBook it NOW in the Pathik app.\n\n${rowText}`,
      5,
      ['rotating_light', 'bus']
    );
  }
  if (HEALTHY.includes(result.status)) {
    if (!state.started) {
      const what = result.status === 'not-listed' ? 'is not listed right now (treated as full)' : `has ${result.seats ?? 0} free seat(s)`;
      await push('UTC seat alert is running', `Watching the ${cfg.journey}. Right now it ${what}. You will get an urgent alert here when a seat frees up.`, 3, ['bus']);
      state.started = true;
      state.lastHeartbeatDay = t.day;
    } else if ((state.failures || 0) >= FAIL_ALERT_AFTER) {
      await push('UTC seat alert is working again', `Checks are going through again (${t.hm} IST).`, 3, ['white_check_mark']);
    } else if (t.hour >= HEARTBEAT_HOUR_IST && state.lastHeartbeatDay !== t.day) {
      await push('Still watching', `No free seat yet on the ${cfg.journey} (last check ${t.hm} IST, ${state.checks || 0} checks so far).`, 2, ['eyes']);
      state.lastHeartbeatDay = t.day;
    }
    if ((state.failures || 0) > 0 || state.lastStatus !== result.status) publish = true;
    state.failures = 0;
  } else {
    state.failures = (state.failures || 0) + 1;
    if (state.failures === 1) publish = true;
    if (state.failures === FAIL_ALERT_AFTER || (state.failures > FAIL_ALERT_AFTER && now - (state.lastFailAlertAt || 0) > 6 * 3600e3)) {
      await push(
        'UTC seat alert cannot read the page',
        `The last ${state.failures} checks failed (${result.status}: ${result.error || result.message || 'see debug output'}). Until this is fixed, check the Pathik app yourself.`,
        4,
        ['warning']
      );
      state.lastFailAlertAt = now;
      publish = true;
    }
  }
  state.lastStatus = result.status;
  state.lastSeats = result.seats;
  state.lastCheckAt = result.at;
  state.checks = (state.checks || 0) + 1;
  return publish;
}

async function main() {
  const state = loadState();
  if (Date.now() > STOP_AFTER.getTime()) {
    log(`Past ${cfg.stopAfter}: nothing more to watch.`);
    if (!state.endedNotified) {
      await push('UTC seat alert stopped', `Online booking for the ${cfg.journey} has closed, so checking has stopped.`, 2, ['stop_sign']);
      state.endedNotified = true;
    }
    saveState(state);
    ghOutput('expired', 'true');
    return;
  }

  fs.rmSync(DEBUG_DIR, { recursive: true, force: true });
  fs.mkdirSync(DEBUG_DIR, { recursive: true });
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless: true, channel: process.env.BROWSER_CHANNEL || undefined });
  let publish = false;
  try {
    for (let i = 1; i <= CHECKS; i++) {
      const result = await checkOnce(browser);
      log(`check ${i}/${CHECKS}: ${result.status}${result.seats !== null ? `, seats=${result.seats}` : ''}${result.error ? ` (${result.error})` : ''}`);
      console.log('RESULT ' + JSON.stringify(result));
      fs.writeFileSync(path.join(DEBUG_DIR, 'result.json'), JSON.stringify(result, null, 2));
      if (await handle(result, state)) publish = true;
      saveState(state);
      if (i < CHECKS) await sleep(GAP_MS);
    }
  } finally {
    await browser.close().catch(() => {});
  }
  ghOutput('publish', publish ? 'true' : 'false');
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error('Fatal:', e);
    process.exit(1);
  });
}

module.exports = { parseSeats, formatDate };
