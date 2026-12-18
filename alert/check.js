#!/usr/bin/env node
/*
 * Seat alert for UTC buses, meant to run back to back in GitHub Actions.
 *
 * For each journey in alert/config.json ("watches"), a check does what UTC's public website
 * does for a visitor (no login):
 *   1. GET  https://utconline.uk.gov.in/           (form state: __VIEWSTATE etc.)
 *   2. POST the search (From, To, Date)            -> 302 to services.aspx
 *   3. GET  services.aspx                          -> one block per bus with hidden fields
 *      (service id, departure, booking Open/Closed) and the "Available Seats" number
 *   4. only when the bus shows free seats: "Book Now" (a postback on services.aspx), which
 *      answers with the seat selection page. Its seat map gives the numbers of the free
 *      seats, so a journey can ignore seats that are not wanted. No seat is selected or held.
 * When a wanted seat is free it sends an urgent phone push through ntfy. It never books.
 *
 * Env overrides (tests / workflow): ALERT_CONFIG, UTC_BASE, NTFY_SERVER, NTFY_TOPIC, STATE_DIR,
 * DEBUG_DIR, CHECKS_PER_RUN, GAP_SECONDS, RETRY_SECONDS, STOP_AFTER.
 * Behind an HTTPS proxy, run with NODE_USE_ENV_PROXY=1 (Node >= 22.21).
 */
'use strict';

const fs = require('fs');
const path = require('path');

const HERE = __dirname;
const cfg = JSON.parse(fs.readFileSync(process.env.ALERT_CONFIG || path.join(HERE, 'config.json'), 'utf8'));
const BASE = (process.env.UTC_BASE || cfg.site).replace(/\/?$/, '/');
const NTFY_SERVER = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '');
const NTFY_TOPIC = process.env.NTFY_TOPIC ?? cfg.ntfyTopic ?? '';
const STATE_DIR = process.env.STATE_DIR || path.join(HERE, '.state');
const DEBUG_DIR = process.env.DEBUG_DIR || path.join(HERE, 'debug');
const CHECKS = Math.max(1, Number(process.env.CHECKS_PER_RUN || cfg.checksPerRun || 1));
const GAP_MS = 1000 * Number(process.env.GAP_SECONDS || cfg.gapSeconds || 100);
const RETRY_MS = 1000 * Number(process.env.RETRY_SECONDS ?? 15); // wait before the one retry
const REPEAT_MS = 60e3 * (cfg.repeatAlertMinutes || 10);
const FAIL_ALERT_AFTER = 3; // consecutive bad checks before "cannot read" push
const HEARTBEAT_HOUR_IST = 9;
const UA = 'Mozilla/5.0 (compatible; utc-seat-alert/2.0; personal seat check)';

// One entry per journey to watch. A config without "watches" is one journey (older format).
const WATCHES = (cfg.watches || [cfg]).map((w, i) => {
  const watch = {
    key: w.key || (cfg.watches ? `watch${i + 1}` : 'main'),
    journey: w.journey,
    from: w.from || cfg.from,
    to: w.to || cfg.to,
    date: w.date,
    service: w.service,
    seatsWanted: Math.max(1, w.seatsWanted || 1),
    ignoreSeats: (w.ignoreSeats || []).map(String),
    stopAfter: w.stopAfter || cfg.stopAfter,
  };
  for (const k of ['journey', 'from', 'to', 'date', 'service', 'stopAfter']) {
    if (!watch[k]) throw new Error(`config: journey "${watch.key}" has no ${k}`);
  }
  if (Number.isNaN(Date.parse(watch.stopAfter))) throw new Error(`config: journey "${watch.key}" has a bad stopAfter`);
  return watch;
});
const stopTime = (w) => Date.parse(process.env.STOP_AFTER || w.stopAfter);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function ist(d = new Date()) {
  const s = new Date(d.getTime() + 330 * 60000).toISOString();
  return { day: s.slice(0, 10), hour: Number(s.slice(11, 13)), hm: s.slice(11, 16), text: `${s.slice(0, 10)} ${s.slice(11, 16)} IST` };
}
const log = (...a) => console.log(`[${ist().text}]`, ...a);
const ghOutput = (k, v) => process.env.GITHUB_OUTPUT && fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
const errText = (e) => String(e.message || e).split('\n')[0].slice(0, 300) + (e.cause ? ` (${e.cause.code || e.cause.message})` : '');

// ------------------------------------------------------------------ state + push
// state.json holds { watches: { <key>: {...} } }. State saved before there were several
// journeys is one flat object: it belongs to the first journey, the original one.
const STATE_FILE = path.join(STATE_DIR, 'state.json');
function loadState() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { /* first run */ }
  if (!s.watches) s = { watches: Object.keys(s).length ? { [WATCHES[0].key]: s } : {} };
  for (const w of WATCHES) s.watches[w.key] = s.watches[w.key] || {};
  return s;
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
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) log(`  ntfy answered HTTP ${res.status}`);
  } catch (e) {
    log(`  ntfy failed: ${e.message}`);
  }
}

// ------------------------------------------------------------------ UTC pages
const decode = (s) =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&');
const pageText = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
function hiddenValue(html, name) {
  const esc = name.replace(/[$]/g, '\\$');
  const m = html.match(new RegExp(`<input[^>]*name="${esc}"[^>]*value="([^"]*)"`)) || html.match(new RegExp(`<input[^>]*id="${esc}"[^>]*value="([^"]*)"`));
  return m ? decode(m[1]) : null;
}

// What a browser posts back from a page's form: hidden and text inputs, ticked boxes and
// radios, and the chosen option of each select.
function formFields(html) {
  const form = new URLSearchParams();
  for (const m of html.matchAll(/<input\b[^>]*>/gi)) {
    const tag = m[0];
    const name = (tag.match(/\bname="([^"]*)"/i) || [])[1];
    if (!name) continue;
    const type = ((tag.match(/\btype="([^"]*)"/i) || [])[1] || 'text').toLowerCase();
    if (['submit', 'button', 'image', 'reset', 'file'].includes(type)) continue;
    if ((type === 'checkbox' || type === 'radio') && !/\bchecked\b/i.test(tag)) continue;
    form.append(decode(name), decode((tag.match(/\bvalue="([^"]*)"/i) || [])[1] || ''));
  }
  for (const m of html.matchAll(/<select\b[^>]*\bname="([^"]*)"[^>]*>([\s\S]*?)<\/select>/gi)) {
    const options = [...m[2].matchAll(/<option\b([^>]*)>/gi)].map((o) => o[1]);
    const chosen = options.find((a) => /\bselected\b/i.test(a)) ?? options[0];
    const v = chosen && chosen.match(/\bvalue="([^"]*)"/i);
    if (v) form.append(decode(m[1]), decode(v[1]));
  }
  return form;
}

function newSession() {
  const jar = new Map();
  const request = async (url, opts = {}) => {
    const headers = { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-IN,en;q=0.9', ...(opts.headers || {}) };
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(url, { ...opts, headers, redirect: 'manual', signal: AbortSignal.timeout(45000) });
    for (const c of res.headers.getSetCookie()) {
      const kv = c.split(';')[0];
      const i = kv.indexOf('=');
      if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1));
    }
    return res;
  };
  return { request };
}

async function searchServices(w) {
  const session = newSession();
  const { request } = session;
  const debug = {};

  let res = await request(BASE);
  const home = await res.text();
  debug.home = home;
  if (res.status !== 200) throw Object.assign(new Error(`home page answered HTTP ${res.status}`), { debug });
  if (!/name="tbFrom"/.test(home) || !/name="__VIEWSTATE"/.test(home)) throw Object.assign(new Error('home page has no search form (tbFrom / __VIEWSTATE missing)'), { debug });

  const form = new URLSearchParams();
  for (const n of ['__VIEWSTATE', '__VIEWSTATEGENERATOR', '__VIEWSTATEENCRYPTED', '__EVENTVALIDATION']) {
    const v = hiddenValue(home, n);
    if (v !== null) form.set(n, v);
  }
  form.set('__EVENTTARGET', '');
  form.set('__EVENTARGUMENT', '');
  form.set('JourneyType', 'rbOneWay');
  form.set('tbFrom', w.from);
  form.set('tbTo', w.to);
  form.set('tbDate', w.date);
  form.set('search', 'Search');
  res = await request(BASE, { method: 'POST', body: form.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: BASE, Origin: BASE.replace(/\/$/, '') } });
  if (res.status !== 302 || !res.headers.get('location')) {
    debug.post = await res.text();
    throw Object.assign(new Error(`search answered HTTP ${res.status} without a redirect to the results`), { debug });
  }
  const resultsUrl = new URL(res.headers.get('location'), BASE).href;
  res = await request(resultsUrl, { headers: { Referer: BASE } });
  const html = await res.text();
  debug.services = html;
  if (res.status !== 200) throw Object.assign(new Error(`results page answered HTTP ${res.status}`), { debug });
  return { html, resultsUrl, debug, session };
}

// One entry per bus on services.aspx. Each bus is a repeater item: hidden inputs named
// ctl00$ContentPlaceHolder1$rptservices$ctlNN$<field>, followed by its visible card.
function parseServices(html) {
  const items = new Map();
  const re = /<input[^>]*name="ctl00\$ContentPlaceHolder1\$rptservices\$(ctl\d+)\$(\w+)"[^>]*value="([^"]*)"/gi;
  for (const m of html.matchAll(re)) {
    if (!items.has(m[1])) items.set(m[1], { ctl: m[1], start: m.index, f: {} });
    items.get(m[1]).f[m[2]] = decode(m[3]).trim();
  }
  const list = [...items.values()].sort((a, b) => a.start - b.start);
  return list.map((it, i) => {
    const seg = html.slice(it.start, i + 1 < list.length ? list[i + 1].start : html.length);
    const seatM = seg.match(/chair-icon[^>]*>\s*(\d+)\s*<br/i) || seg.match(/>\s*(\d+)\s*<br\s*\/?>\s*<small>\s*Available\s*Seats/i);
    const f = it.f;
    return {
      id: `${f.rptHdDsvcid || ''}${f.rptHdTripDirection || ''}${f.rptHdStrpid || ''}`,
      ctl: it.ctl,
      type: f.hdservicetypename || '',
      departure: f.hddiparturetime || '',
      arrival: f.hdarrivaltime || '',
      fare: f.hdfare || '',
      booking: f.rptHdbooking || '',
      seats: seatM ? Number(seatM[1]) : null,
    };
  });
}

// "Book Now" on services.aspx: an ASP.NET postback that answers with the seat selection page.
async function fetchSeatPage(session, servicesHtml, resultsUrl, ctl) {
  const form = formFields(servicesHtml);
  form.set('__EVENTTARGET', `ctl00$ContentPlaceHolder1$rptservices$${ctl}$lbtnbook`);
  form.set('__EVENTARGUMENT', '');
  const res = await session.request(resultsUrl, {
    method: 'POST',
    body: form.toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: resultsUrl, Origin: new URL(resultsUrl).origin },
  });
  const html = await res.text();
  if (res.status !== 200) throw Object.assign(new Error(`seat page answered HTTP ${res.status}`), { page: html });
  return html;
}

// The seat map of the seat selection page: hidden fields hfSeatStructLower / hfSeatStructupper
// with comma-separated entries "col-row-seatNo-isSeat-travellerType-bookableOnline-seatType-
// status-fare", as UTC's own assets/js/bus-seat-layout.js reads them. Traveller type: G general,
// F ladies, M gents, C conductor, D driver. Seat type S is a sleeper. A seat is free when it is
// bookable online and its status is not "A" (the page shows the others as SOLD).
function parseSeatMap(html) {
  const decks = [
    ['lower', hiddenValue(html, 'ctl00$ContentPlaceHolder1$hfSeatStructLower')],
    ['upper', hiddenValue(html, 'ctl00$ContentPlaceHolder1$hfSeatStructupper')],
  ];
  if (decks.every(([, v]) => v === null)) return null;
  const seats = [];
  for (const [deck, str] of decks) {
    for (const entry of (str || '').split(',')) {
      const d = entry.trim().split('-');
      if (d.length < 8) continue;
      const [col, row, no, isSeat, type, bookable, seatType, status] = d;
      if (isSeat !== 'Y' || !no || no === '0' || type === 'C' || type === 'D') continue;
      seats.push({ no, deck, row: Number(row), col: Number(col), type, seatType, free: bookable !== 'N' && status !== 'A' });
    }
  }
  return seats;
}
const seatName = (s) =>
  `${s.no}${s.type === 'F' ? ' (ladies)' : s.type === 'M' ? ' (gents)' : ''}${s.seatType === 'S' ? ' (sleeper)' : ''}${s.deck === 'upper' ? ' (upper deck)' : ''}`;

const describe = (s) => `${s.departure} ${s.type} (${s.id}): ${s.seats ?? '?'} seats, booking ${s.booking || '?'}`;

// UTC's server sometimes does not answer at all (3 connect timeouts in about 65 checks
// on 16 Dec). Try once more before counting the check as failed. An error that comes
// with a page (say, the search form is missing) is not retried: the site did answer.
async function searchWithRetry(w, result) {
  try {
    return await searchServices(w);
  } catch (e) {
    if (e.debug) throw e;
    result.retried = String(e.message || e).slice(0, 120) + (e.cause ? ` (${e.cause.code || e.cause.message})` : '');
    await sleep(RETRY_MS);
    return searchServices(w);
  }
}

// Is a wanted seat free? For a journey that takes any seat, the count on the results page
// decides, as it always did; the seat map only adds seat numbers to the alert. A journey with
// ignoreSeats needs the map. If the map cannot be read, it falls back to the count when the
// count alone proves that another seat is free, and otherwise counts as a failed check.
async function judgeSeats(w, bus, search, result, debug) {
  if (bus.seats > 0) {
    try {
      const page = await fetchSeatPage(search.session, search.html, search.resultsUrl, bus.ctl);
      debug.seats = page;
      const map = parseSeatMap(page);
      if (!map || !map.length) throw new Error('the seat page has no seat map');
      if (!pageText(page).includes(w.date)) throw new Error(`the seat page does not show ${w.date}`);
      const free = map.filter((s) => s.free);
      result.free = free.map((s) => ({ no: s.no, name: seatName(s) }));
      result.wantedSeats = free.filter((s) => !w.ignoreSeats.includes(s.no)).map((s) => s.no);
    } catch (e) {
      result.seatMapError = errText(e);
      if (e.page) debug.seats = e.page;
    }
  } else {
    result.free = [];
    result.wantedSeats = [];
  }
  if (!w.ignoreSeats.length) {
    result.seats = bus.seats;
    result.status = bus.seats >= w.seatsWanted ? 'available' : 'full';
  } else if (result.wantedSeats) {
    result.seats = result.wantedSeats.length;
    result.status = result.seats >= w.seatsWanted ? 'available' : 'full';
  } else if (bus.seats - w.ignoreSeats.length >= w.seatsWanted) {
    result.seats = bus.seats - w.ignoreSeats.length;
    result.status = 'available';
    result.note = `seat numbers unknown, the seat map could not be read (${result.seatMapError})`;
  } else {
    result.status = 'unknown';
    result.error = `could not read the seat map (${result.seatMapError})`;
  }
}

async function checkOnce(w) {
  const result = { watch: w.key, at: new Date().toISOString(), status: 'error', seats: null, bus: null, others: [] };
  let debug = {};
  try {
    const search = await searchWithRetry(w, result);
    debug = search.debug;
    result.resultsUrl = search.resultsUrl;
    const text = pageText(search.html);
    if (!text.includes(w.date)) throw new Error(`results page does not show the date ${w.date}`);
    const services = parseServices(search.html);
    result.servicesSeen = services.length;
    if (!services.length) {
      result.status = 'not-listed';
      const m = text.match(/no (bus|service)[^.]{0,80}/i);
      result.error = m ? m[0] : 'no buses in the results';
    } else {
      const want = w.service;
      const bus =
        services.find((s) => s.id === want.id) ||
        services.find((s) => s.departure.replace(/^0/, '') === want.departure.replace(/^0/, '') && (!want.type || s.type === want.type));
      result.others = services.filter((s) => s !== bus).map(describe);
      if (!bus) {
        result.status = 'not-listed';
        result.error = `${want.departure} bus ${want.id} is not in the results`;
      } else {
        result.bus = bus;
        if (bus.id !== want.id) result.note = `service id is now ${bus.id} (config says ${want.id})`;
        if (bus.seats === null) {
          result.status = 'unknown';
          result.error = 'could not read the seat count of the bus';
        } else {
          await judgeSeats(w, bus, search, result, debug);
        }
      }
    }
  } catch (e) {
    result.status = 'error';
    result.error = errText(e);
    if (e.debug) debug = e.debug;
  }
  return { result, debug };
}

function writeDebug(w, result, debug) {
  const dir = path.join(DEBUG_DIR, w.key);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2));
  for (const [name, html] of Object.entries(debug)) if (html) fs.writeFileSync(path.join(dir, `${name}.html`), html);
}

// ------------------------------------------------------------------ alerting
async function handle(result, state, w) {
  const now = Date.now();
  const t = ist();
  const label = w.service.label;
  const others = result.others.length ? `\nOther buses that night: ${result.others.join('; ')}` : '';
  const ignoring = w.ignoreSeats.length ? ` (ignoring seat ${w.ignoreSeats.join(', ')})` : '';
  const wantedWord = w.ignoreSeats.length ? 'wanted ' : '';
  const freeNow = result.free && result.free.length
    ? `; free now: seat ${result.free.map((f) => f.name + (w.ignoreSeats.includes(f.no) ? ' - ignored' : '')).join(', ')}`
    : '';
  let publish = false;

  if (result.status === 'available') {
    const wasAvailable = state.lastStatus === 'available';
    const newSeats = (result.wantedSeats || []).filter((no) => !(state.lastWantedSeats || []).includes(no));
    const more = wasAvailable && (result.seats > (state.lastSeats || 0) || newSeats.length > 0);
    if (!wasAvailable || more || now - (state.lastSeatAlertAt || 0) >= REPEAT_MS) {
      const names = (result.free || []).filter((f) => (result.wantedSeats || []).includes(f.no)).map((f) => f.name);
      const which = names.length ? ` (${names.length === 1 ? 'seat' : 'seats'} ${names.join(', ')})` : '';
      await push(
        `SEAT FREE: ${label}`,
        `${result.seats} seat(s) free${which} at ${t.hm} IST on the ${w.journey}${ignoring}. Online booking: ${result.bus.booking || '?'}.` +
          `${result.note ? ` Note: ${result.note}.` : ''}\nBook NOW in the Pathik app: ${w.from} to ${w.to}, ${w.date}, ${result.bus.departure} ${result.bus.type}.`,
        5,
        ['rotating_light', 'bus']
      );
      state.lastSeatAlertAt = now;
    }
  } else if (state.lastStatus === 'available' && result.status === 'full') {
    await push(`Seat gone again: ${label}`, `No ${wantedWord}seat is free on the ${label} any more (${t.hm} IST). Still watching.`, 3, ['hourglass']);
  }

  const healthy = result.status === 'available' || result.status === 'full';
  if (healthy) {
    if (!state.started) {
      await push(
        `UTC seat alert is running: ${label}`,
        `Watching the ${w.journey}${ignoring}. Right now: ${describe(result.bus)}${freeNow}. You will get an urgent alert when ${w.ignoreSeats.length ? 'any other seat' : 'a seat'} frees up.${others}`,
        3,
        ['bus']
      );
      state.started = true;
      state.lastHeartbeatDay = t.day;
    } else if ((state.failures || 0) >= FAIL_ALERT_AFTER) {
      await push(`UTC seat alert is working again: ${label}`, `Checks are going through again (${t.hm} IST). ${describe(result.bus)}${freeNow}`, 3, ['white_check_mark']);
    } else if (t.hour >= HEARTBEAT_HOUR_IST && state.lastHeartbeatDay !== t.day) {
      await push(`Still watching: ${label}`, `No ${wantedWord}seat free yet: ${describe(result.bus)}${freeNow} (${state.checks || 0} checks so far).${others}`, 2, ['eyes']);
      state.lastHeartbeatDay = t.day;
    }
    if ((state.failures || 0) > 0 || state.lastStatus !== result.status) publish = true;
    state.failures = 0;
  } else {
    state.failures = (state.failures || 0) + 1;
    if (state.failures === 1) publish = true;
    if (state.failures === FAIL_ALERT_AFTER || (state.failures > FAIL_ALERT_AFTER && now - (state.lastFailAlertAt || 0) > 6 * 3600e3)) {
      await push(
        `UTC seat alert cannot read the seats: ${label}`,
        `The last ${state.failures} checks of the ${label} failed (${result.status}: ${result.error || 'see debug output'}). Until this is fixed, check the Pathik app yourself.`,
        4,
        ['warning']
      );
      state.lastFailAlertAt = now;
      publish = true;
    }
  }
  // A failed check says nothing about the seats, so it does not change what was last seen.
  if (result.status !== 'error' && result.status !== 'unknown') {
    state.lastStatus = result.status;
    state.lastSeats = result.seats;
    if (result.wantedSeats) state.lastWantedSeats = result.wantedSeats;
  }
  state.lastCheckAt = result.at;
  state.checks = (state.checks || 0) + 1;
  return publish;
}

async function main() {
  const state = loadState();
  const active = [];
  for (const w of WATCHES) {
    const st = state.watches[w.key];
    if (Date.now() <= stopTime(w)) {
      active.push(w);
      continue;
    }
    if (!st.endedNotified) {
      log(`Past ${process.env.STOP_AFTER || w.stopAfter}: stopped watching the ${w.journey}.`);
      await push(`UTC seat alert stopped: ${w.service.label}`, `Online booking for the ${w.journey} has closed, so checking it has stopped.`, 2, ['stop_sign']);
      st.endedNotified = true;
    }
  }
  saveState(state);
  if (!active.length) {
    log('Every journey is over: nothing more to watch.');
    ghOutput('expired', 'true');
    return;
  }
  fs.rmSync(DEBUG_DIR, { recursive: true, force: true });
  let publish = false;
  for (let i = 1; i <= CHECKS; i++) {
    for (const w of active) {
      const { result, debug } = await checkOnce(w);
      const free = result.free ? ` | free seats: ${result.free.map((f) => f.no).join(', ') || 'none'}${w.ignoreSeats.length ? ` (ignoring ${w.ignoreSeats.join(', ')})` : ''}` : '';
      log(`check ${i}/${CHECKS} ${w.key}: ${result.status}${result.bus ? ` | ${describe(result.bus)}` : ''}${free}${result.error ? ` | ${result.error}` : ''}${result.seatMapError && !result.error ? ` | seat map: ${result.seatMapError}` : ''}`);
      console.log('RESULT ' + JSON.stringify(result));
      writeDebug(w, result, debug);
      if (await handle(result, state.watches[w.key], w)) publish = true;
      saveState(state);
    }
    if (i < CHECKS) await sleep(GAP_MS);
  }
  ghOutput('publish', publish ? 'true' : 'false');
}

if (require.main === module) {
  main().catch((e) => {
    console.error('Fatal:', e);
    process.exit(1);
  });
}

module.exports = { parseServices, parseSeatMap, formFields, hiddenValue };
