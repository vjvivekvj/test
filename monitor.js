#!/usr/bin/env node
/*
 * UTC (utconline.uk.gov.in) seat-cancellation monitor.
 *
 * How it works:
 *   1. Opens a real (visible) browser with its own saved profile.
 *   2. YOU log in (mobile + captcha + OTP) and search for your bus, then press Enter here.
 *   3. You click the Search / Show Buses button once more so the script learns how to refresh.
 *   4. Every ~pollSeconds it re-runs the search and reads the seat count of your bus.
 *   5. When a seat frees up it alerts you (sound, desktop and phone via ntfy), opens the seat
 *      layout, clicks a free seat, fills passenger details and goes up to the payment page.
 *      It NEVER pays: you finish the payment yourself in the same browser window.
 *
 * Usage:  node monitor.js [path/to/config.json] [--test-alert]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { execFile } = require('child_process');

const ROOT = __dirname;
const args = process.argv.slice(2);
const cfgPath = args.find((a) => a.endsWith('.json')) || path.join(ROOT, 'config.json');
const HEADLESS = process.env.HEADLESS === '1'; // only used by the automated test

// ---------------------------------------------------------------- config
let cfg = { selectors: {} };
let PROFILE_DIR, SNAP_DIR, STATE_FILE;
function loadConfig() {
  if (!fs.existsSync(cfgPath)) {
    fs.copyFileSync(path.join(ROOT, 'config.example.json'), cfgPath);
    console.log(`Created ${cfgPath}. Fill in your passenger details (and ntfyTopic for phone alerts), then run again.`);
    process.exit(0);
  }
  cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.selectors = cfg.selectors || {};
  PROFILE_DIR = process.env.PROFILE_DIR || path.join(ROOT, 'browser-profile');
  SNAP_DIR = process.env.SNAP_DIR || path.join(ROOT, 'snapshots');
  STATE_FILE = path.join(path.dirname(PROFILE_DIR), path.basename(PROFILE_DIR) + '-calibration.json');
  fs.mkdirSync(SNAP_DIR, { recursive: true });
}

// ---------------------------------------------------------------- small helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Date().toLocaleTimeString('en-IN', { hour12: false });
const log = (...m) => console.log(`[${ts()}]`, ...m);

// Line reader that also works when stdin is piped (lines can arrive before the question).
const lineQueue = [];
let lineWaiter = null;
function startInput() {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (l) => (lineWaiter ? (lineWaiter(l), (lineWaiter = null)) : lineQueue.push(l)));
}
function ask(question) {
  if (question) process.stdout.write(`\n>>> ${question} `);
  if (lineQueue.length) return Promise.resolve(lineQueue.shift());
  return new Promise((r) => (lineWaiter = r));
}

async function snap(page, label) {
  try {
    const base = path.join(SNAP_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}`);
    fs.writeFileSync(base + '.html', await page.content());
    await page.screenshot({ path: base + '.png', fullPage: true });
    log(`  snapshot saved: ${base}.png/.html`);
  } catch (e) {
    log(`  (could not save snapshot: ${e.message})`);
  }
}

// ---------------------------------------------------------------- alerts
async function notifyPhone(title, message, priority = 'urgent') {
  if (!cfg.ntfyTopic) return;
  try {
    await fetch(`https://ntfy.sh/${encodeURIComponent(cfg.ntfyTopic)}`, {
      method: 'POST',
      body: message,
      headers: { Title: title, Priority: priority, Tags: 'bus' },
    });
  } catch (e) {
    log(`  (phone notification failed: ${e.message})`);
  }
}

function desktopAlert(title, message) {
  const quiet = () => {};
  if (process.platform === 'darwin') {
    execFile('osascript', ['-e', `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)} sound name "Glass"`], quiet);
    execFile('say', [title], quiet);
  } else if (process.platform === 'win32') {
    execFile('powershell', ['-NoProfile', '-Command', '1..6 | % { [console]::beep(1200,400); Start-Sleep -m 150 }'], quiet);
  } else {
    execFile('notify-send', ['-u', 'critical', title, message], quiet);
  }
}

async function alarm(title, message, { repeat = 1 } = {}) {
  console.log('\n' + '!'.repeat(70) + `\n!!  ${title}\n!!  ${message}\n` + '!'.repeat(70) + '\n');
  await notifyPhone(title, message);
  for (let i = 0; i < repeat; i++) {
    process.stdout.write('\x07');
    desktopAlert(title, message);
    if (repeat > 1) await sleep(4000);
  }
}

// ---------------------------------------------------------------- page bookkeeping
let context;
function currentPage() {
  const pages = context.pages().filter((p) => !p.isClosed());
  return pages[pages.length - 1];
}

async function settle(page, ms = 15000) {
  await page.waitForLoadState('domcontentloaded', { timeout: ms }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: ms }).catch(() => {});
}

// Injected into every page: records the element the user clicks while we are "recording".
const RECORDER_SCRIPT = `
(() => {
  if (window.__utcRecorderInstalled) return;
  window.__utcRecorderInstalled = true;
  const cssPath = (el) => {
    const parts = [];
    while (el && el.nodeType === 1 && parts.length < 8) {
      if (el.id) { parts.unshift('#' + CSS.escape(el.id)); break; }
      let i = 1, s = el;
      while ((s = s.previousElementSibling)) if (s.tagName === el.tagName) i++;
      parts.unshift(el.tagName.toLowerCase() + ':nth-of-type(' + i + ')');
      el = el.parentElement;
    }
    return parts.join(' > ');
  };
  document.addEventListener('click', (ev) => {
    const el = ev.target.closest('button,a,input[type=submit],input[type=button],input[type=image],[onclick],[role=button]') || ev.target;
    const d = { tag: el.tagName.toLowerCase(), id: el.id || '', name: el.getAttribute('name') || '',
      text: (el.innerText || '').trim().slice(0, 60), value: (el.value || '').toString().slice(0, 60), cssPath: cssPath(el) };
    try { window.__utcRecord && window.__utcRecord(d); } catch (e) {}
  }, true);
})();
`;

let recording = null; // resolver while waiting for a click
async function recordClick() {
  return new Promise((resolve) => (recording = resolve));
}

async function locateByDescriptor(page, d) {
  if (!d) return null;
  const tries = [];
  if (d.id) tries.push(`[id=${JSON.stringify(d.id)}]`);
  if (d.name) tries.push(`${d.tag}[name=${JSON.stringify(d.name)}]`);
  if (d.tag === 'input' && d.value) tries.push(`input[value=${JSON.stringify(d.value)}]`);
  if (d.cssPath) tries.push(d.cssPath);
  for (const sel of tries) {
    const loc = page.locator(sel);
    if ((await loc.count().catch(() => 0)) === 1 && (await loc.isVisible().catch(() => false))) return loc;
  }
  if (d.text) {
    const loc = page.locator(d.tag).filter({ hasText: d.text });
    if ((await loc.count().catch(() => 0)) >= 1) return loc.first();
  }
  return null;
}

// ---------------------------------------------------------------- finding the bus
// Runs inside the page. Marks candidate rows with data-utc-row="<n>" and returns their text.
function findServiceRowsInPage({ svc, dest, rowSel }) {
  const svcRe = new RegExp(svc, 'i');
  const destRe = dest ? new RegExp(dest, 'i') : null;
  const clickableSel = 'button,a,input[type=submit],input[type=button],input[type=image],[onclick],[role=button]';
  const visible = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
  document.querySelectorAll('[data-utc-row]').forEach((e) => e.removeAttribute('data-utc-row'));

  let rows = [];
  if (rowSel) {
    rows = [...document.querySelectorAll(rowSel)].filter((e) => visible(e) && svcRe.test(e.innerText));
  } else {
    // Every element whose own text matches the departure time...
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const hits = new Set();
    let n;
    while ((n = walker.nextNode())) {
      if (svcRe.test(n.textContent) && n.parentElement && visible(n.parentElement)) hits.add(n.parentElement);
    }
    // ... and some text split across tags, e.g. <b>08:00</b> <small>PM</small>
    document.querySelectorAll('td,span,div,b,strong,label,p,li').forEach((e) => {
      if (e.children.length <= 3 && visible(e) && svcRe.test(e.innerText || '')) hits.add(e);
    });
    for (const hit of hits) {
      // climb to the "row": a <tr>, or a repeated list item that holds a clickable control
      let el = hit, row = null;
      while (el && el !== document.body) {
        if (el.tagName === 'TR') { row = el; break; }
        if (el.querySelector(clickableSel) && el.parentElement) {
          const sibs = [...el.parentElement.children].filter((s) => s.tagName === el.tagName && s.className === el.className);
          if (sibs.length >= 2 || el.matches('li,[class*=row i],[class*=bus i],[class*=service i],[class*=card i]')) { row = el; break; }
        }
        el = el.parentElement;
      }
      if (!row) {
        el = hit;
        while (el && el !== document.body && !el.querySelector(clickableSel)) el = el.parentElement;
        row = el && el !== document.body ? el : hit;
      }
      rows.push(row);
    }
    // drop rows that contain another candidate row (keep the innermost)
    rows = [...new Set(rows)];
    rows = rows.filter((r) => !rows.some((o) => o !== r && r.contains(o)));
  }
  if (destRe && rows.some((r) => destRe.test(r.innerText))) rows = rows.filter((r) => destRe.test(r.innerText));
  return rows.map((r, i) => {
    r.setAttribute('data-utc-row', String(i));
    const controls = [...r.querySelectorAll(clickableSel)];
    return {
      index: i,
      text: (r.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 400),
      enabledControls: controls.filter((c) => !c.disabled && !/disabled/i.test(c.className)).length,
      controlTexts: controls.map((c) => (c.innerText || c.value || c.title || '').trim()).join(' | ').slice(0, 200),
    };
  });
}

function parseSeats(text) {
  const pats = [
    /avail\w*\s*(?:seats?)?\s*[:\-=]?\s*(\d{1,3})\b/i,
    /\b(\d{1,3})\s*(?:seats?)\s*(?:avail\w*|left|vacant|free)/i,
    /\b(\d{1,3})\s*avail/i,
    /seats?\s*(?:avail\w*)?\s*[:\-=]\s*(\d{1,3})\b/i,
    /vacant\w*\s*[:\-=]?\s*(\d{1,3})\b/i,
  ];
  for (const p of pats) {
    const m = text.match(p);
    if (m) return parseInt(m[1], 10);
  }
  if (/\b(full|sold\s*out|no\s*seats?|house\s*full)\b/i.test(text)) return 0;
  return null;
}

async function readServiceRow(page, chosenIndex) {
  const rows = await page
    .evaluate(findServiceRowsInPage, { svc: cfg.serviceMatch, dest: cfg.destinationMatch, rowSel: cfg.selectors.serviceRow })
    .catch(() => []);
  if (!rows.length) return null;
  const row = rows[Math.min(chosenIndex, rows.length - 1)];
  row.seats = parseSeats(row.text);
  row.locator = page.locator(`[data-utc-row="${row.index}"]`);
  return row;
}

// ---------------------------------------------------------------- holding a seat
async function clickFirst(locators) {
  for (const loc of locators) {
    if (!loc) continue;
    const n = await loc.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const el = loc.nth(i);
      if ((await el.isVisible().catch(() => false)) && (await el.isEnabled().catch(() => false))) {
        await el.click({ timeout: 5000 });
        return true;
      }
    }
  }
  return false;
}

// Marks clickable available seats with data-utc-seat and returns how many.
function markSeatsInPage({ sel, avoidLadies }) {
  document.querySelectorAll('[data-utc-seat]').forEach((e) => e.removeAttribute('data-utc-seat'));
  const visible = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
  const good = /avail|vacant|empty|free|open/i;
  const bad = new RegExp('book|reserv|sold|block|occup|unavail|not.?avail|selected|driver|conduct|gangway|disabled' + (avoidLadies ? '|lad(y|ies)|female|women' : ''), 'i');
  const info = (e) => [e.className && e.className.baseVal !== undefined ? e.className.baseVal : e.className, e.title, e.alt,
    e.getAttribute('src'), e.getAttribute('data-status'), e.getAttribute('status'), e.getAttribute('aria-label')].join(' ');
  let seats;
  if (sel) {
    seats = [...document.querySelectorAll(sel)].filter(visible);
  } else {
    seats = [...document.querySelectorAll('img,div,span,td,a,button,li,label,input[type=checkbox],[onclick]')].filter((e) => {
      if (!visible(e) || e.disabled) return false;
      const r = e.getBoundingClientRect();
      if (r.width < 12 || r.height < 12 || r.width > 120 || r.height > 120) return false;
      const s = info(e);
      if (e.matches('input[type=checkbox]')) return !e.checked && !bad.test(s) && /seat/i.test(e.name + e.id + s);
      return good.test(s) && !bad.test(s);
    });
    // keep innermost matches only
    seats = seats.filter((e) => !seats.some((o) => o !== e && e.contains(o)));
  }
  seats.forEach((e, i) => e.setAttribute('data-utc-seat', String(i)));
  return seats.length;
}

async function fillPassengerForm(page) {
  // Runs in page: fills name/age/gender/contact fields, ticks terms, picks boarding point.
  return page.evaluate(({ passengers, contact, boarding }) => {
    const done = [];
    const visible = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
    const key = (e) => `${e.id} ${e.name} ${e.getAttribute('placeholder') || ''} ${e.getAttribute('aria-label') || ''}`.toLowerCase();
    const setVal = (e, v) => {
      e.focus();
      e.value = v;
      e.dispatchEvent(new Event('input', { bubbles: true }));
      e.dispatchEvent(new Event('change', { bubbles: true }));
      e.dispatchEvent(new Event('blur', { bubbles: true }));
    };
    const inputs = [...document.querySelectorAll('input[type=text],input[type=number],input[type=tel],input[type=email],input:not([type])')].filter(visible);
    const selects = [...document.querySelectorAll('select')].filter(visible);
    const isName = (e) => /name/.test(key(e)) && !/user|login|email|mobile|card|bank|holder/.test(key(e));
    const nameInputs = inputs.filter(isName).filter((e) => !e.value);
    const ageInputs = inputs.filter((e) => /\bage|_age|age\d|txtage/.test(key(e)) && !e.value);
    const genderSelects = selects.filter((e) => /gender|sex/.test(key(e)));
    passengers.forEach((p, i) => {
      if (nameInputs[i]) { setVal(nameInputs[i], p.name); done.push(`name#${i + 1}`); }
      if (ageInputs[i]) { setVal(ageInputs[i], String(p.age)); done.push(`age#${i + 1}`); }
      const g = genderSelects[i];
      if (g) {
        const want = /^f/i.test(p.gender) ? /^\s*(f|female)/i : /^\s*(m|male)/i;
        const opt = [...g.options].find((o) => want.test(o.text) || want.test(o.value));
        if (opt) { g.value = opt.value; g.dispatchEvent(new Event('change', { bubbles: true })); done.push(`gender#${i + 1}`); }
      }
    });
    // gender as radio buttons
    passengers.forEach((p, i) => {
      const want = /^f/i.test(p.gender) ? /female|^f$/i : /^male|^m$/i;
      const radios = [...document.querySelectorAll('input[type=radio]')].filter((r) => /gender|sex/i.test(r.name + r.id));
      const groups = [...new Set(radios.map((r) => r.name))];
      if (groups[i]) {
        const r = radios.filter((x) => x.name === groups[i]).find((x) => want.test(x.value) || want.test((x.labels && x.labels[0] && x.labels[0].innerText) || ''));
        if (r && !r.checked) { r.click(); done.push(`gender-radio#${i + 1}`); }
      }
    });
    if (contact && contact.mobile) {
      const m = inputs.find((e) => /mobile|phone|contact/.test(key(e)) && !e.value);
      if (m) { setVal(m, contact.mobile); done.push('mobile'); }
    }
    if (contact && contact.email) {
      const m = inputs.find((e) => /email|mail/.test(key(e)) && !e.value);
      if (m) { setVal(m, contact.email); done.push('email'); }
    }
    if (boarding) {
      const re = new RegExp(boarding, 'i');
      selects.filter((s) => /board|pickup|pick_up/.test(key(s))).forEach((s) => {
        const opt = [...s.options].find((o) => re.test(o.text));
        if (opt && s.value !== opt.value) { s.value = opt.value; s.dispatchEvent(new Event('change', { bubbles: true })); done.push('boarding'); }
      });
    }
    [...document.querySelectorAll('input[type=checkbox]')].filter(visible).forEach((c) => {
      const label = `${key(c)} ${(c.labels && c.labels[0] && c.labels[0].innerText) || ''} ${(c.parentElement && c.parentElement.innerText) || ''}`;
      if (!c.checked && /term|agree|accept|condition|declar/i.test(label)) { c.click(); done.push('terms'); }
    });
    return done;
  }, { passengers: cfg.passengers || [], contact: cfg.contact || {}, boarding: cfg.boardingPointMatch || '' });
}

async function holdSeat(row) {
  let page = currentPage();
  const pagesBefore = context.pages().length;

  // 1. open the seat layout of this bus
  log('Opening seat layout...');
  const openSel = cfg.selectors.openSeatLayoutButton;
  const controls = row.locator.locator('button,a,input[type=submit],input[type=button],input[type=image],[onclick],[role=button]');
  const opened = await clickFirst([
    openSel ? row.locator.locator(openSel) : null,
    controls.filter({ hasText: /seat|select|book|layout|view/i }),
    row.locator.locator('input[value*="Seat" i],input[value*="Select" i],input[value*="Book" i],input[value*="View" i]'),
    controls,
  ]).catch((e) => (log('  click failed:', e.message), false));
  if (!opened) return { ok: false, step: 'open-layout', msg: 'Could not find the button that opens the seat layout.' };
  await sleep(1500);
  if (context.pages().length > pagesBefore) page = currentPage(); // layout opened in a popup / new tab
  await settle(page);
  await page.bringToFront().catch(() => {});

  // 2. click free seat(s)
  const want = Math.max(1, cfg.seatsWanted || 1);
  let picked = 0;
  for (let attempt = 0; attempt < 6 && picked < want; attempt++) {
    const n = await page.evaluate(markSeatsInPage, { sel: cfg.selectors.availableSeat, avoidLadies: cfg.avoidLadiesSeats !== false }).catch(() => 0);
    if (!n) { await sleep(1000); continue; }
    for (let i = 0; i < n && picked < want; i++) {
      try {
        await page.locator(`[data-utc-seat="${i}"]`).click({ timeout: 3000 });
        picked++;
        log(`  clicked seat candidate #${i}`);
        await sleep(600);
      } catch (e) { /* try the next one */ }
    }
  }
  await snap(page, 'seat-layout');
  if (!picked) return { ok: false, step: 'pick-seat', page, msg: 'Seat layout is open but I could not identify a free seat. Pick one yourself NOW.' };

  // 3. passenger details, terms, boarding point
  await sleep(800);
  const filled = await fillPassengerForm(page).catch((e) => (log('  form fill error:', e.message), []));
  log(`  filled: ${filled.join(', ') || '(nothing found yet)'}`);

  // 4. proceed to payment (this is what actually blocks the seat on most portals)
  if (cfg.autoProceedToPayment) {
    const proceedSel = cfg.selectors.proceedButton;
    const btns = page.locator('button,input[type=submit],input[type=button],a');
    const clicked = await clickFirst([
      proceedSel ? page.locator(proceedSel) : null,
      btns.filter({ hasText: /proceed|confirm|continue/i }).filter({ hasNotText: /cancel|pay\s*now|make\s*payment/i }),
      page.locator('input[value*="Proceed" i],input[value*="Confirm" i],input[value*="Continue" i]'),
    ]).catch(() => false);
    if (clicked) {
      log('  clicked Proceed/Confirm');
      await sleep(1500);
      page = currentPage();
      await settle(page);
    } else {
      log('  could not find a Proceed/Confirm button; leaving it to you.');
    }
  }
  await snap(page, 'after-hold');
  return { ok: true, page, picked, filled };
}

// ---------------------------------------------------------------- main
async function main() {
  loadConfig();
  startInput();
  const { chromium } = require('playwright');

  if (args.includes('--test-alert')) {
    await alarm('UTC monitor test alert', 'If you can see/hear this (and got it on your phone), alerts work.');
    process.exit(0);
  }

  const launchOpts = { headless: HEADLESS, viewport: null, args: HEADLESS ? [] : ['--start-maximized'] };
  if (cfg.browserChannel && !HEADLESS) launchOpts.channel = cfg.browserChannel;
  try {
    context = await chromium.launchPersistentContext(PROFILE_DIR, launchOpts);
  } catch (e) {
    if (!launchOpts.channel) throw e;
    log(`Could not start "${launchOpts.channel}" (${e.message.split('\n')[0]}). Falling back to Playwright's Chromium.`);
    delete launchOpts.channel;
    context = await chromium.launchPersistentContext(PROFILE_DIR, launchOpts);
  }
  await context.addInitScript(RECORDER_SCRIPT);
  await context.exposeBinding('__utcRecord', (_src, d) => {
    if (recording) { const r = recording; recording = null; r(d); }
  });
  context.on('page', (p) => {
    p.on('dialog', async (d) => { log(`  site popup: "${d.message()}" (accepted)`); await d.accept().catch(() => {}); });
  });
  let page = context.pages()[0] || (await context.newPage());
  page.on('dialog', async (d) => { log(`  site popup: "${d.message()}" (accepted)`); await d.accept().catch(() => {}); });
  await page.goto(cfg.startUrl, { waitUntil: 'domcontentloaded' }).catch((e) => log('Could not open start page:', e.message));
  await page.evaluate(RECORDER_SCRIPT).catch(() => {});

  // --- Step 1: user logs in and searches
  console.log(`
=====================================================================
  UTC seat monitor  —  ${cfg.journey || ''}
=====================================================================
  In the browser window that just opened:
    1. Log in (mobile number + captcha + OTP).
    2. Search: from Anand Vihar / Delhi to Pithoragarh, date of journey.
    3. Wait until the list of buses (including the full 8:00 PM one) is on screen.
  Then come back here and press Enter.`);
  await ask('Press Enter when the bus list is showing...');
  page = currentPage();
  await page.evaluate(RECORDER_SCRIPT).catch(() => {});

  // --- Step 2: learn which row is our bus
  let chosenIndex = 0;
  for (;;) {
    const rows = await page
      .evaluate(findServiceRowsInPage, { svc: cfg.serviceMatch, dest: cfg.destinationMatch, rowSel: cfg.selectors.serviceRow })
      .catch(() => []);
    if (!rows.length) {
      await snap(page, 'no-bus-found');
      console.log(`\nI can't find a bus matching /${cfg.serviceMatch}/ on this page.`);
      console.log('Make sure the bus list is visible (or adjust "serviceMatch" in config.json), then press Enter.');
      await ask('');
      page = currentPage();
      continue;
    }
    console.log('\nBus(es) found on the page:');
    rows.forEach((r) => console.log(`  [${r.index}] seats=${parseSeats(r.text) ?? '?'}  ::  ${r.text.slice(0, 200)}`));
    const a = (await ask(rows.length === 1 ? 'Is this your bus? (Enter = yes, n = no)' : 'Type the number of YOUR bus (Enter = 0):')).trim();
    if (rows.length === 1 && /^n/i.test(a)) {
      console.log('Edit "serviceMatch"/"destinationMatch" (or selectors.serviceRow) in config.json and start again.');
      process.exit(1);
    }
    chosenIndex = /^\d+$/.test(a) ? Math.min(parseInt(a, 10), rows.length - 1) : 0;
    break;
  }

  // --- Step 3: learn how to refresh (the search button)
  let refreshDesc = null;
  if (cfg.selectors.refreshButton) {
    refreshDesc = { tag: '*', cssPath: cfg.selectors.refreshButton };
  } else if (cfg.refreshMode === 'reload') {
    refreshDesc = null;
  } else {
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).refreshDesc; } catch (e) {}
    const reuse = saved && (await locateByDescriptor(page, saved)) &&
      !/^n/i.test((await ask(`Use the refresh button learned last time ("${saved.text || saved.value || saved.id}")? (Enter = yes, n = teach again)`)).trim());
    if (reuse) {
      refreshDesc = saved;
    } else {
      console.log('\nNow click the SEARCH / "Show Buses" button in the browser ONCE (same search again).');
      console.log('I will remember that button and press it every time I check.');
      refreshDesc = await recordClick();
      log(`Learned refresh button: ${JSON.stringify(refreshDesc)}`);
      fs.writeFileSync(STATE_FILE, JSON.stringify({ refreshDesc }, null, 2));
    }
    await sleep(1500);
    page = currentPage();
    await settle(page);
  }

  const baseline = await readServiceRow(page, chosenIndex);
  if (!baseline) {
    log('The bus disappeared after refreshing — the search may have changed. Restart and try again.');
    process.exit(1);
  }
  await snap(page, 'baseline');
  log(`Watching: seats=${baseline.seats ?? 'unknown'} :: ${baseline.text.slice(0, 160)}`);
  if (baseline.seats === null) log('I could not read a seat count, so I will alert on ANY change to this bus row.');
  await notifyPhone('UTC monitor started', `Watching ${cfg.journey || 'your bus'}. Seats now: ${baseline.seats ?? '?'}`, 'default');

  // --- Step 4: poll
  const stopAt = cfg.stopAt ? new Date(cfg.stopAt) : null;
  const baseControls = baseline.enabledControls;
  let lastHeartbeat = Date.now();
  let failures = 0;
  for (let check = 1; ; check++) {
    if (stopAt && Date.now() > stopAt.getTime()) { log('stopAt reached, stopping.'); break; }
    const wait = (cfg.pollSeconds || 60) * 1000 * (0.8 + Math.random() * 0.4);
    await sleep(wait);

    page = currentPage();
    try {
      if (refreshDesc) {
        const btn = await locateByDescriptor(page, refreshDesc);
        if (!btn) throw new Error('search button not found');
        await btn.click({ timeout: 10000 });
      } else {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
      }
      await settle(page, 20000);
      page = currentPage();
    } catch (e) {
      log(`refresh problem: ${e.message}`);
    }

    const row = await readServiceRow(page, chosenIndex);
    if (!row) {
      failures++;
      log(`check #${check}: bus not visible (${failures})`);
      if (failures >= 2) {
        await snap(page, 'lost-bus');
        await alarm('UTC monitor needs you', 'Bus list not visible (logged out / session expired?). Log in, search again, then press Enter in the terminal.');
        await ask('Fix it in the browser, show the bus list again, then press Enter...');
        page = currentPage();
        await page.evaluate(RECORDER_SCRIPT).catch(() => {});
        failures = 0;
      }
      continue;
    }
    failures = 0;

    const want = Math.max(1, cfg.seatsWanted || 1);
    const seatsOpen = row.seats !== null && row.seats >= want;
    const unknownButChanged = row.seats === null && (row.text !== baseline.text || row.enabledControls > baseControls);
    if (!seatsOpen && !unknownButChanged) {
      log(`check #${check}: seats=${row.seats ?? '?'} — still full`);
      if (Date.now() - lastHeartbeat > 6 * 3600 * 1000) {
        lastHeartbeat = Date.now();
        await notifyPhone('UTC monitor still running', `No cancellation yet (check #${check}).`, 'low');
      }
      continue;
    }

    // --- Step 5: seat found!
    await snap(page, 'seat-found');
    await alarm('SEAT AVAILABLE on your UTC bus!', `seats=${row.seats ?? 'changed'} :: ${cfg.autoHold ? 'grabbing it now…' : 'book it NOW'}`);
    if (!cfg.autoHold) break;
    const res = await holdSeat(row).catch((e) => ({ ok: false, step: 'error', msg: e.message }));
    if (res.ok) {
      await alarm('SEAT SELECTED — PAY NOW!', `I selected ${res.picked} seat(s) and filled the form. Finish payment in the browser window within a few minutes.`, { repeat: 5 });
    } else {
      log(`Hold step "${res.step}" failed: ${res.msg}`);
      await alarm('SEAT AVAILABLE — act manually NOW!', res.msg || 'Open the browser window and book it yourself.', { repeat: 5 });
    }
    const a = (await ask('Done in the browser? Press Enter to exit, or type "c" to keep monitoring:')).trim();
    if (/^c/i.test(a)) {
      console.log('Go back to the bus list in the browser, then press Enter.');
      await ask('');
      continue;
    }
    break;
  }
  console.log('Leaving the browser open. Close it yourself when finished (or press Ctrl+C).');
  if (HEADLESS) { await context.close(); process.exit(0); }
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error('Fatal error:', e);
    await notifyPhone('UTC monitor crashed', String(e.message || e)).catch(() => {});
    process.exit(1);
  });
}

module.exports = { RECORDER_SCRIPT, findServiceRowsInPage, parseSeats, markSeatsInPage, locateByDescriptor };
