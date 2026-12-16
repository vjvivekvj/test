#!/usr/bin/env node
/*
 * Seat alert for one UTC bus, meant to run on a schedule in GitHub Actions.
 *
 * Each check does what UTC's public home-page search does (no login):
 *   1. GET  https://utconline.uk.gov.in/           (form state: __VIEWSTATE etc.)
 *   2. POST the search (From, To, Date)            -> 302 to services.aspx
 *   3. GET  services.aspx                          -> one block per bus with hidden fields
 *      (service id, departure, booking Open/Closed) and the "Available Seats" number
 * When the watched bus has a free seat it sends an urgent phone push through ntfy.
 * It never books anything.
 *
 * Env overrides (tests / workflow): ALERT_CONFIG, UTC_BASE, NTFY_SERVER, NTFY_TOPIC, STATE_DIR,
 * DEBUG_DIR, CHECKS_PER_RUN, GAP_SECONDS, STOP_AFTER.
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
const STOP_AFTER = new Date(process.env.STOP_AFTER || cfg.stopAfter);
const RETRY_MS = 1000 * Number(process.env.RETRY_SECONDS ?? 15); // wait before the one retry
const REPEAT_MS = 60e3 * (cfg.repeatAlertMinutes || 10);
const FAIL_ALERT_AFTER = 3; // consecutive bad checks before "cannot read" push
const HEARTBEAT_HOUR_IST = 9;
const UA = 'Mozilla/5.0 (compatible; utc-seat-alert/2.0; personal seat check)';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function ist(d = new Date()) {
  const s = new Date(d.getTime() + 330 * 60000).toISOString();
  return { day: s.slice(0, 10), hour: Number(s.slice(11, 13)), hm: s.slice(11, 16), text: `${s.slice(0, 10)} ${s.slice(11, 16)} IST` };
}
const log = (...a) => console.log(`[${ist().text}]`, ...a);
const ghOutput = (k, v) => process.env.GITHUB_OUTPUT && fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);

// ------------------------------------------------------------------ state + push
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const loadState = () => { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return {}; } };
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

// ------------------------------------------------------------------ UTC search
const decode = (s) =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&');
function hiddenValue(html, name) {
  const esc = name.replace(/[$]/g, '\\$');
  const m = html.match(new RegExp(`<input[^>]*name="${esc}"[^>]*value="([^"]*)"`)) || html.match(new RegExp(`<input[^>]*id="${esc}"[^>]*value="([^"]*)"`));
  return m ? decode(m[1]) : null;
}

async function searchServices() {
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
  form.set('tbFrom', cfg.from);
  form.set('tbTo', cfg.to);
  form.set('tbDate', cfg.date);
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
  return { html, resultsUrl, debug };
}

// One entry per bus on services.aspx. Each bus is a repeater item: hidden inputs named
// ctl00$ContentPlaceHolder1$rptservices$ctlNN$<field>, followed by its visible card.
function parseServices(html) {
  const items = new Map();
  const re = /<input[^>]*name="ctl00\$ContentPlaceHolder1\$rptservices\$(ctl\d+)\$(\w+)"[^>]*value="([^"]*)"/gi;
  for (const m of html.matchAll(re)) {
    if (!items.has(m[1])) items.set(m[1], { start: m.index, f: {} });
    items.get(m[1]).f[m[2]] = decode(m[3]).trim();
  }
  const list = [...items.values()].sort((a, b) => a.start - b.start);
  return list.map((it, i) => {
    const seg = html.slice(it.start, i + 1 < list.length ? list[i + 1].start : html.length);
    const seatM = seg.match(/chair-icon[^>]*>\s*(\d+)\s*<br/i) || seg.match(/>\s*(\d+)\s*<br\s*\/?>\s*<small>\s*Available\s*Seats/i);
    const f = it.f;
    return {
      id: `${f.rptHdDsvcid || ''}${f.rptHdTripDirection || ''}${f.rptHdStrpid || ''}`,
      type: f.hdservicetypename || '',
      departure: f.hddiparturetime || '',
      arrival: f.hdarrivaltime || '',
      fare: f.hdfare || '',
      booking: f.rptHdbooking || '',
      seats: seatM ? Number(seatM[1]) : null,
    };
  });
}

const describe = (s) => `${s.departure} ${s.type} (${s.id}): ${s.seats ?? '?'} seats, booking ${s.booking || '?'}`;

// UTC's server sometimes does not answer at all (3 connect timeouts in about 65 checks
// on 16 Dec). Try once more before counting the check as failed. An error that comes
// with a page (say, the search form is missing) is not retried: the site did answer.
async function searchWithRetry(result) {
  try {
    return await searchServices();
  } catch (e) {
    if (e.debug) throw e;
    result.retried = String(e.message || e).slice(0, 120) + (e.cause ? ` (${e.cause.code || e.cause.message})` : '');
    await sleep(RETRY_MS);
    return searchServices();
  }
}

async function checkOnce() {
  const result = { at: new Date().toISOString(), status: 'error', seats: null, bus: null, others: [] };
  let debug = {};
  try {
    const r = await searchWithRetry(result);
    debug = r.debug;
    result.resultsUrl = r.resultsUrl;
    const text = r.html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    if (!text.includes(cfg.date)) throw new Error(`results page does not show the date ${cfg.date}`);
    const services = parseServices(r.html);
    result.servicesSeen = services.length;
    if (!services.length) {
      result.status = 'not-listed';
      const m = text.match(/no (bus|service)[^.]{0,80}/i);
      result.error = m ? m[0] : 'no buses in the results';
    } else {
      const want = cfg.service;
      const bus =
        services.find((s) => s.id === want.id) ||
        services.find((s) => s.departure.replace(/^0/, '') === want.departure.replace(/^0/, '') && (!want.type || s.type === want.type));
      result.others = services.filter((s) => s !== bus).map(describe);
      if (!bus) {
        result.status = 'not-listed';
        result.error = `${want.departure} bus ${want.id} is not in the results`;
      } else {
        result.bus = bus;
        result.seats = bus.seats;
        if (bus.id !== want.id) result.note = `service id is now ${bus.id} (config says ${want.id})`;
        if (bus.seats === null) {
          result.status = 'unknown';
          result.error = 'could not read the seat count of the bus';
        } else result.status = bus.seats >= Math.max(1, cfg.seatsWanted || 1) ? 'available' : 'full';
      }
    }
  } catch (e) {
    result.status = 'error';
    result.error = String(e.message || e).split('\n')[0].slice(0, 300);
    if (e.cause) result.error += ` (${e.cause.code || e.cause.message})`;
    if (e.debug) debug = e.debug;
  }
  return { result, debug };
}

function writeDebug(result, debug) {
  fs.mkdirSync(DEBUG_DIR, { recursive: true });
  fs.writeFileSync(path.join(DEBUG_DIR, 'result.json'), JSON.stringify(result, null, 2));
  for (const [name, html] of Object.entries(debug)) if (html) fs.writeFileSync(path.join(DEBUG_DIR, `${name}.html`), html);
}

// ------------------------------------------------------------------ alerting
async function handle(result, state) {
  const now = Date.now();
  const t = ist();
  const others = result.others.length ? `\nOther buses that night: ${result.others.join('; ')}` : '';
  let publish = false;

  if (result.status === 'available') {
    const wasAvailable = state.lastStatus === 'available';
    const more = wasAvailable && result.seats > (state.lastSeats || 0);
    if (!wasAvailable || more || now - (state.lastSeatAlertAt || 0) >= REPEAT_MS) {
      await push(
        `SEAT FREE: ${cfg.service.label}`,
        `${result.seats} seat(s) free at ${t.hm} IST on the ${cfg.journey}. Online booking: ${result.bus.booking || '?'}.\nBook NOW in the Pathik app: ${cfg.from} to ${cfg.to}, ${cfg.date}, ${result.bus.departure} ${result.bus.type}.`,
        5,
        ['rotating_light', 'bus']
      );
      state.lastSeatAlertAt = now;
    }
  } else if (state.lastStatus === 'available' && result.status === 'full') {
    await push('Seat gone again', `The ${cfg.service.label} is full again (${t.hm} IST). Still watching.`, 3, ['hourglass']);
  }

  const healthy = result.status === 'available' || result.status === 'full';
  if (healthy) {
    if (!state.started) {
      await push('UTC seat alert is running', `Watching the ${cfg.journey}. Right now: ${describe(result.bus)}. You will get an urgent alert when a seat frees up.${others}`, 3, ['bus']);
      state.started = true;
      state.lastHeartbeatDay = t.day;
    } else if ((state.failures || 0) >= FAIL_ALERT_AFTER) {
      await push('UTC seat alert is working again', `Checks are going through again (${t.hm} IST). ${describe(result.bus)}`, 3, ['white_check_mark']);
    } else if (t.hour >= HEARTBEAT_HOUR_IST && state.lastHeartbeatDay !== t.day) {
      await push('Still watching', `No free seat yet: ${describe(result.bus)} (${state.checks || 0} checks so far).${others}`, 2, ['eyes']);
      state.lastHeartbeatDay = t.day;
    }
    if ((state.failures || 0) > 0 || state.lastStatus !== result.status) publish = true;
    state.failures = 0;
  } else {
    state.failures = (state.failures || 0) + 1;
    if (state.failures === 1) publish = true;
    if (state.failures === FAIL_ALERT_AFTER || (state.failures > FAIL_ALERT_AFTER && now - (state.lastFailAlertAt || 0) > 6 * 3600e3)) {
      await push(
        'UTC seat alert cannot read the seats',
        `The last ${state.failures} checks failed (${result.status}: ${result.error || 'see debug output'}). Until this is fixed, check the Pathik app yourself.`,
        4,
        ['warning']
      );
      state.lastFailAlertAt = now;
      publish = true;
    }
  }
  if (result.status !== 'error') {
    state.lastStatus = result.status;
    state.lastSeats = result.seats;
  }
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
  let publish = false;
  for (let i = 1; i <= CHECKS; i++) {
    const { result, debug } = await checkOnce();
    log(`check ${i}/${CHECKS}: ${result.status}${result.bus ? ` | ${describe(result.bus)}` : ''}${result.error ? ` | ${result.error}` : ''}`);
    console.log('RESULT ' + JSON.stringify(result));
    writeDebug(result, debug);
    if (await handle(result, state)) publish = true;
    saveState(state);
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

module.exports = { parseServices, hiddenValue };
