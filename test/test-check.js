// Tests for alert/check.js:
//  - the parsers against real UTC pages (results on 16 Dec, the 8 PM bus's seat page on 18 Dec)
//  - the whole check + push logic against a mock of UTC's site
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createMock, createFakeNtfy } = require('./mock-utc');
const { parseServices, parseSeatMap } = require('../alert/check.js');

const CHECK = path.join(__dirname, '..', 'alert', 'check.js');
const CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'alert', 'config.json'), 'utf8'));
const W24 = CONFIG.watches.find((w) => w.key === '24dec');
const W23 = CONFIG.watches.find((w) => w.key === '23dec');
const todayIST = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

function run(env) {
  return new Promise((resolve) => {
    const clean = { ...process.env };
    delete clean.NODE_USE_ENV_PROXY; // the mock runs on 127.0.0.1
    const child = spawn(process.execPath, [CHECK], { env: { ...clean, ...env } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', (code) => {
      const results = out.split('\n').filter((l) => l.startsWith('RESULT ')).map((l) => JSON.parse(l.slice(7)));
      const of = (key) => results.filter((x) => x.watch === key).pop();
      resolve({ code, out, results, last: results[results.length - 1], of });
    });
  });
}

function fixtureTests() {
  const html = fs.readFileSync(path.join(__dirname, 'fixtures', 'services-2026-12-16.html'), 'utf8');
  const s = parseServices(html);
  assert.deepStrictEqual(
    s.map((x) => [x.id, x.ctl, x.departure, x.type, x.seats, x.booking]),
    [
      ['130I244', 'ctl00', '05:30 AM', 'ORDINARY', 32, 'Open'],
      ['123I230', 'ctl01', '06:30 PM', 'ORDINARY', 25, 'Open'],
      ['612I1345', 'ctl02', '08:00 PM', 'UTC SMART AC NON STOP', 0, 'Closed'],
    ]
  );
  console.log('PASS real UTC results page (16 Dec): 3 buses, 8 PM = 0 seats / Closed');

  const seats = parseSeatMap(fs.readFileSync(path.join(__dirname, 'fixtures', 'seats-2026-12-23.html'), 'utf8'));
  assert.strictEqual(seats.length, 16, 'passenger seats (no conductor, no driver)');
  assert.deepStrictEqual(seats.filter((x) => x.free).map((x) => x.no), ['15']);
  assert.deepStrictEqual(seats.filter((x) => x.type === 'F').map((x) => x.no), ['5', '6']);
  assert.deepStrictEqual([seats.find((x) => x.no === '15').row, Math.max(...seats.map((x) => x.row))], [7, 7], 'seat 15 is in the back row');
  console.log('PASS real UTC seat page (23 Dec, 8 PM bus): 16 seats, only seat 15 free, 5 and 6 ladies');
}

(async () => {
  fixtureTests();
  const { server, state } = createMock();
  const ntfy = createFakeNtfy();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  await new Promise((r) => ntfy.server.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'utc-alert-'));
  const writeConfig = (name, watches) => {
    const f = path.join(tmp, `${name}.json`);
    fs.writeFileSync(f, JSON.stringify({ ...CONFIG, watches }));
    return f;
  };
  const CFG24 = writeConfig('cfg-24', [W24]);
  const CFG_BOTH = writeConfig('cfg-both', [W24, W23]);
  const env = (stateName, extra = {}) => ({
    ALERT_CONFIG: CFG24,
    UTC_BASE: `http://127.0.0.1:${server.address().port}/`,
    NTFY_SERVER: `http://127.0.0.1:${ntfy.server.address().port}`,
    NTFY_TOPIC: 'test-topic',
    STATE_DIR: path.join(tmp, stateName),
    DEBUG_DIR: path.join(tmp, 'debug-' + stateName),
    CHECKS_PER_RUN: '1',
    RETRY_SECONDS: '0',
    STOP_AFTER: '2099-01-01T00:00:00Z',
    ...extra,
  });
  const pushes = () => ntfy.messages.splice(0);
  const seats24 = state.seats['24/12/2026'];
  const seats23 = state.seats['23/12/2026'];
  const stateOf = (name) => JSON.parse(fs.readFileSync(path.join(tmp, name, 'state.json'), 'utf8'));
  const patchWatchState = (name, key, patch) => {
    const s = stateOf(name);
    Object.assign(s.watches[key], patch);
    fs.writeFileSync(path.join(tmp, name, 'state.json'), JSON.stringify(s));
  };
  let r, p;
  try {
    // ---------------------------------------------------------------- one journey (24 Dec)
    // bus full: one "running" push that also lists the other buses; no seat page needed
    r = await run(env('a'));
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(r.last.status, 'full', r.out);
    assert.strictEqual(r.last.seats, 0);
    assert.strictEqual(state.seatPages.length, 0, 'no "Book Now" while the bus shows 0 seats');
    const post = state.posts.pop();
    assert.deepStrictEqual([post.tbFrom, post.tbTo, post.tbDate, post.JourneyType], ['DELHI ANANDVIHAR (DELHI)', 'PITHORAGARH (UTTARAKHAND)', '24/12/2026', 'rbOneWay']);
    p = pushes();
    assert.strictEqual(p.length, 1, JSON.stringify(p));
    assert.match(p[0].title, /running: 8 PM bus, Thu 24 Dec/);
    assert.match(p[0].message, /06:30 PM ORDINARY \(123I230\): 25 seats/);
    console.log('PASS full: "running" push lists the other buses');

    r = await run(env('a'));
    assert.strictEqual(r.last.status, 'full');
    assert.strictEqual(pushes().length, 0);
    console.log('PASS still full: silent');

    // a cancellation: the count decides, the seat page adds the seat numbers
    seats24['612I1345'] = 2;
    r = await run(env('a'));
    assert.strictEqual(r.last.status, 'available', r.out);
    assert.deepStrictEqual(state.seatPages.pop(), ['24/12/2026', '612I1345']);
    p = pushes();
    assert.strictEqual(p.length, 1, JSON.stringify(p));
    assert.strictEqual(p[0].priority, 5);
    assert.match(p[0].title, /SEAT FREE: 8 PM bus, Thu 24 Dec/);
    assert.match(p[0].message, /2 seat\(s\) free \(seats 1, 2\)/);
    assert.match(p[0].message, /Online booking: Open/);
    console.log('PASS seat freed: urgent push with the seat numbers');

    r = await run(env('a'));
    assert.strictEqual(pushes().length, 0, 'no repeat within 10 minutes');
    seats24['612I1345'] = 3;
    r = await run(env('a'));
    assert.strictEqual(pushes().length, 1, 'more seats: push again');
    patchWatchState('a', '24dec', { lastSeatAlertAt: Date.now() - 11 * 60e3 });
    r = await run(env('a'));
    assert.strictEqual(pushes().length, 1, 'still free after 10 minutes: reminder');
    console.log('PASS repeat rules: once, on more seats, every 10 min');

    // the seat page fails: a journey that takes any seat still alerts on the count
    seats24['612I1345'] = 1;
    patchWatchState('a', '24dec', { lastStatus: 'full', lastSeats: 0 });
    state.brokenSeatPage = true;
    r = await run(env('a'));
    assert.strictEqual(r.last.status, 'available');
    assert(r.last.seatMapError, 'result notes the seat map error');
    p = pushes();
    assert(p.length === 1 && /1 seat\(s\) free at/.test(p[0].message), JSON.stringify(p));
    state.brokenSeatPage = false;
    console.log('PASS seat page broken: 24 Dec still alerts on the seat count');

    seats24['612I1345'] = 0;
    r = await run(env('a'));
    p = pushes();
    assert(p.length === 1 && /gone again: 8 PM bus, Thu 24 Dec/.test(p[0].title), JSON.stringify(p));
    console.log('PASS seat taken again: "gone" push');

    // three checks in one run
    r = await run(env('a', { CHECKS_PER_RUN: '3', GAP_SECONDS: '1' }));
    assert.strictEqual(r.results.length, 3);
    assert.strictEqual(pushes().length, 0);
    console.log('PASS three checks per run');

    // bus disappears from the list: warning after 3 bad checks, then recovery
    state.listed612 = false;
    for (let i = 1; i <= 3; i++) {
      r = await run(env('a'));
      assert.strictEqual(r.last.status, 'not-listed');
      p = pushes();
      if (i < 3) assert.strictEqual(p.length, 0);
      else assert(p.length === 1 && /cannot read/.test(p[0].title), JSON.stringify(p));
    }
    state.listed612 = true;
    r = await run(env('a'));
    p = pushes();
    assert(p.length === 1 && /working again/.test(p[0].title), JSON.stringify(p));
    console.log('PASS bus missing: warning after 3 checks, then "working again"');

    // site down / changed: error with debug files saved
    state.brokenHome = true;
    r = await run(env('b'));
    assert.strictEqual(r.last.status, 'error');
    assert.match(r.last.error, /no search form/);
    assert(fs.existsSync(path.join(tmp, 'debug-b', '24dec', 'home.html')));
    state.brokenHome = false;
    console.log('PASS site changed: error + debug snapshot');

    // the site does not answer once: one retry, and the check still counts
    state.dropNext = 1;
    r = await run(env('a'));
    assert.strictEqual(r.last.status, 'full', r.out);
    assert(r.last.retried, 'result notes the retry');
    assert.strictEqual(pushes().length, 0);
    // no answer twice in a row: the check fails, but one failure sends nothing
    state.dropNext = 2;
    r = await run(env('a'));
    assert.strictEqual(r.last.status, 'error');
    assert.match(r.last.error, /fetch failed/);
    assert.strictEqual(pushes().length, 0);
    console.log('PASS no answer: retried once; one failed check sends no push');

    // ---------------------------------------------------------------- two journeys
    // 24 Dec takes any seat; 23 Dec ignores seat 15, the one free seat it has now
    r = await run(env('c', { ALERT_CONFIG: CFG_BOTH }));
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(r.of('24dec').status, 'full');
    assert.strictEqual(r.of('23dec').status, 'full', r.out);
    assert.deepStrictEqual(r.of('23dec').free.map((f) => f.no), ['15']);
    assert.deepStrictEqual(state.seatPages.pop(), ['23/12/2026', '612I1345']);
    assert.deepStrictEqual(state.posts.slice(-2).map((x) => x.tbDate), ['24/12/2026', '23/12/2026']);
    p = pushes();
    assert.strictEqual(p.length, 2, JSON.stringify(p));
    const run23 = p.find((x) => /running: 8 PM bus, Wed 23 Dec/.test(x.title));
    assert(run23 && /ignoring seat 15/.test(run23.message) && /15 - ignored/.test(run23.message), JSON.stringify(p));
    console.log('PASS two journeys: one "running" push each; seat 15 alone does not alert');

    seats23['612I1345'] = ['15', '7'];
    r = await run(env('c', { ALERT_CONFIG: CFG_BOTH }));
    assert.strictEqual(r.of('23dec').status, 'available');
    p = pushes();
    assert.strictEqual(p.length, 1, JSON.stringify(p));
    assert.match(p[0].title, /SEAT FREE: 8 PM bus, Wed 23 Dec/);
    assert.match(p[0].message, /1 seat\(s\) free \(seat 7\)/);
    assert.match(p[0].message, /23\/12\/2026/);
    console.log('PASS 23 Dec: seat 7 frees up: urgent push names seat 7');

    seats23['612I1345'] = ['9'];
    r = await run(env('c', { ALERT_CONFIG: CFG_BOTH }));
    p = pushes();
    assert(p.length === 1 && /SEAT FREE/.test(p[0].title) && /\(seat 9\)/.test(p[0].message), JSON.stringify(p));
    console.log('PASS 23 Dec: a different seat (9), same count: alerts again at once');

    seats23['612I1345'] = ['9', '5'];
    r = await run(env('c', { ALERT_CONFIG: CFG_BOTH }));
    p = pushes();
    assert(p.length === 1 && /seats 5 \(ladies\), 9|seats 9, 5 \(ladies\)/.test(p[0].message), JSON.stringify(p));
    console.log('PASS 23 Dec: a ladies seat is named as one');

    seats23['612I1345'] = ['15'];
    r = await run(env('c', { ALERT_CONFIG: CFG_BOTH }));
    p = pushes();
    assert(p.length === 1 && /gone again: 8 PM bus, Wed 23 Dec/.test(p[0].title), JSON.stringify(p));
    console.log('PASS 23 Dec: only seat 15 left: "gone" push');

    // seat page unreadable: 1 seat might be 15, so the check fails; 2 seats prove another is free
    state.brokenSeatPage = true;
    r = await run(env('c', { ALERT_CONFIG: CFG_BOTH }));
    assert.strictEqual(r.of('23dec').status, 'unknown');
    assert.strictEqual(r.of('24dec').status, 'full');
    assert.strictEqual(pushes().length, 0);
    seats23['612I1345'] = ['15', '8'];
    r = await run(env('c', { ALERT_CONFIG: CFG_BOTH }));
    assert.strictEqual(r.of('23dec').status, 'available');
    p = pushes();
    assert(p.length === 1 && /SEAT FREE/.test(p[0].title) && /seat numbers unknown/.test(p[0].message), JSON.stringify(p));
    state.brokenSeatPage = false;
    seats23['612I1345'] = ['15'];
    console.log('PASS 23 Dec: seat page unreadable: 1 seat = failed check, 2 seats = alert');

    // the state GitHub already holds is the older flat format: it belongs to 24 Dec
    fs.mkdirSync(path.join(tmp, 'm'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'm', 'state.json'), JSON.stringify({ started: true, lastStatus: 'full', lastSeats: 0, lastHeartbeatDay: todayIST(), checks: 900 }));
    r = await run(env('m', { ALERT_CONFIG: CFG_BOTH }));
    p = pushes();
    assert(p.length === 1 && /running: 8 PM bus, Wed 23 Dec/.test(p[0].title), JSON.stringify(p));
    assert.strictEqual(stateOf('m').watches['24dec'].checks, 901);
    console.log('PASS older saved state carries over to 24 Dec; only 23 Dec announces itself');

    // the test-alert workflow: single-journey config and a seeded flat state
    fs.mkdirSync(path.join(tmp, 's'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 's', 'state.json'), JSON.stringify({ started: true, lastStatus: 'full', lastSeats: 0, lastHeartbeatDay: todayIST() }));
    r = await run(env('s', { ALERT_CONFIG: path.join(__dirname, 'sample-config.json') }));
    p = pushes();
    assert(p.length === 1 && /SEAT FREE: TEST/.test(p[0].title), JSON.stringify(p));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'debug-s', 'main', 'result.json'), 'utf8')).status, 'available');
    console.log('PASS test-alert config (one journey, flat state): one SEAT FREE: TEST push');

    // ---------------------------------------------------------------- stopping
    // 23 Dec over: one "stopped" push for it; 24 Dec still checked; the workflow keeps going
    const CFG_23_OVER = writeConfig('cfg-23-over', [{ ...W24, stopAfter: '2099-01-01T00:00:00Z' }, { ...W23, stopAfter: '2020-01-01T00:00:00Z' }]);
    const out1 = path.join(tmp, 'gh-output-1');
    r = await run(env('c', { ALERT_CONFIG: CFG_23_OVER, STOP_AFTER: '', GITHUB_OUTPUT: out1 }));
    p = pushes();
    assert(p.length === 1 && /stopped: 8 PM bus, Wed 23 Dec/.test(p[0].title), JSON.stringify(p));
    assert(r.results.length === 1 && r.last.watch === '24dec', r.out);
    assert.doesNotMatch(fs.readFileSync(out1, 'utf8'), /expired=true/);
    r = await run(env('c', { ALERT_CONFIG: CFG_23_OVER, STOP_AFTER: '' }));
    assert.strictEqual(pushes().length, 0);
    console.log('PASS 23 Dec over: one "stopped" push for it, 24 Dec still checked');

    // every journey over
    const out2 = path.join(tmp, 'gh-output-2');
    r = await run(env('a', { STOP_AFTER: '2020-01-01T00:00:00Z', GITHUB_OUTPUT: out2 }));
    assert.match(fs.readFileSync(out2, 'utf8'), /expired=true/);
    p = pushes();
    assert(p.length === 1 && /stopped/.test(p[0].title));
    r = await run(env('a', { STOP_AFTER: '2020-01-01T00:00:00Z' }));
    assert.strictEqual(pushes().length, 0);
    console.log('PASS stops after the last journey date (one push)');
    console.log('\nALL TESTS PASSED');
  } catch (e) {
    console.error('FAIL', e.message, '\n--- last output ---\n', r && r.out);
    process.exitCode = 1;
  } finally {
    server.close();
    ntfy.server.close();
  }
})();
