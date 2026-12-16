// Tests for alert/check.js:
//  - the parser against a real UTC results page saved on 16 Dec 2026
//  - the whole check + push logic against a mock of UTC's search flow
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createMock, createFakeNtfy } = require('./mock-utc');
const { parseServices } = require('../alert/check.js');

const CHECK = path.join(__dirname, '..', 'alert', 'check.js');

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
      resolve({ code, out, results, last: results[results.length - 1] });
    });
  });
}

function fixtureTest() {
  const html = fs.readFileSync(path.join(__dirname, 'fixtures', 'services-2026-12-16.html'), 'utf8');
  const s = parseServices(html);
  assert.deepStrictEqual(
    s.map((x) => [x.id, x.departure, x.type, x.seats, x.booking]),
    [
      ['130I244', '05:30 AM', 'ORDINARY', 32, 'Open'],
      ['123I230', '06:30 PM', 'ORDINARY', 25, 'Open'],
      ['612I1345', '08:00 PM', 'UTC SMART AC NON STOP', 0, 'Closed'],
    ]
  );
  console.log('PASS real UTC results page (16 Dec): 3 buses, 8 PM = 0 seats / Closed');
}

(async () => {
  fixtureTest();
  const { server, state } = createMock();
  const ntfy = createFakeNtfy();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  await new Promise((r) => ntfy.server.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'utc-alert-'));
  const env = (stateName, extra = {}) => ({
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
  const setStateFile = (name, patch) => {
    const f = path.join(tmp, name, 'state.json');
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), ...patch }));
  };
  let r, p;
  try {
    // bus full: one "running" push that also lists the other buses
    r = await run(env('a'));
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(r.last.status, 'full', r.out);
    assert.strictEqual(r.last.seats, 0);
    const post = state.posts.pop();
    assert.deepStrictEqual([post.tbFrom, post.tbTo, post.tbDate, post.JourneyType], ['DELHI ANANDVIHAR (DELHI)', 'PITHORAGARH (UTTARAKHAND)', '24/12/2026', 'rbOneWay']);
    p = pushes();
    assert.strictEqual(p.length, 1, JSON.stringify(p));
    assert.match(p[0].title, /running/);
    assert.match(p[0].message, /06:30 PM ORDINARY \(123I230\): 25 seats/);
    console.log('PASS full: "running" push lists the other buses');

    r = await run(env('a'));
    assert.strictEqual(r.last.status, 'full');
    assert.strictEqual(pushes().length, 0);
    console.log('PASS still full: silent');

    // a cancellation
    state.seats['612I1345'] = 2;
    r = await run(env('a'));
    assert.strictEqual(r.last.status, 'available', r.out);
    p = pushes();
    assert.strictEqual(p.length, 1, JSON.stringify(p));
    assert.strictEqual(p[0].priority, 5);
    assert.match(p[0].title, /SEAT FREE/);
    assert.match(p[0].message, /2 seat\(s\) free/);
    assert.match(p[0].message, /Online booking: Open/);
    console.log('PASS seat freed: urgent push');

    r = await run(env('a'));
    assert.strictEqual(pushes().length, 0, 'no repeat within 10 minutes');
    state.seats['612I1345'] = 3;
    r = await run(env('a'));
    assert.strictEqual(pushes().length, 1, 'more seats: push again');
    setStateFile('a', { lastSeatAlertAt: Date.now() - 11 * 60e3 });
    r = await run(env('a'));
    assert.strictEqual(pushes().length, 1, 'still free after 10 minutes: reminder');
    console.log('PASS repeat rules: once, on more seats, every 10 min');

    state.seats['612I1345'] = 0;
    r = await run(env('a'));
    p = pushes();
    assert(p.length === 1 && /gone/.test(p[0].title), JSON.stringify(p));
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
    assert(fs.existsSync(path.join(tmp, 'debug-b', 'home.html')));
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

    // after the journey
    const outFile = path.join(tmp, 'gh-output');
    r = await run(env('a', { STOP_AFTER: '2020-01-01T00:00:00Z', GITHUB_OUTPUT: outFile }));
    assert.match(fs.readFileSync(outFile, 'utf8'), /expired=true/);
    p = pushes();
    assert(p.length === 1 && /stopped/.test(p[0].title));
    r = await run(env('a', { STOP_AFTER: '2020-01-01T00:00:00Z' }));
    assert.strictEqual(pushes().length, 0);
    console.log('PASS stops after the journey date (one push)');
    console.log('\nALL TESTS PASSED');
  } catch (e) {
    console.error('FAIL', e.message, '\n--- last output ---\n', r && r.out);
    process.exitCode = 1;
  } finally {
    server.close();
    ntfy.server.close();
  }
})();
