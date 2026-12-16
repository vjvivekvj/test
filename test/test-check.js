// Runs alert/check.js against the mock pages and checks the outcome and the phone pushes.
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createMock, createFakeNtfy } = require('./mock-utc');
const { parseSeats, formatDate } = require('../alert/check.js');

const CHECK = path.join(__dirname, '..', 'alert', 'check.js');

function run(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CHECK], { env: { ...process.env, ...env } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', (code) => {
      const results = out.split('\n').filter((l) => l.startsWith('RESULT ')).map((l) => JSON.parse(l.slice(7)));
      resolve({ code, out, results, last: results[results.length - 1] });
    });
  });
}

function unitTests() {
  assert.strictEqual(parseSeats('Avl. Seats: 3'), 3);
  assert.strictEqual(parseSeats('Available Seats 0 Fare 650'), 0);
  assert.strictEqual(parseSeats('UTC 2000 08:00 PM 2 Seats Left'), 2);
  assert.strictEqual(parseSeats('Sold Out'), 0);
  assert.strictEqual(parseSeats('Total Seats: 52'), null, 'a total-seats number must never count as free seats');
  assert.strictEqual(formatDate('2026-12-24', '16/12/2026'), '24/12/2026');
  assert.strictEqual(formatDate('2026-12-24', '16-12-2026'), '24-12-2026');
  assert.strictEqual(formatDate('2026-12-24', '16-DEC-2026'), '24-DEC-2026');
  assert.strictEqual(formatDate('2026-12-24', '16 Dec 2026'), '24 Dec 2026');
  assert.strictEqual(formatDate('2026-12-24', 'dd-mmm-yyyy'), '24-Dec-2026');
  assert.strictEqual(formatDate('2026-12-24', '2026-12-16'), '2026-12-24');
  assert.strictEqual(formatDate('2026-12-24', ''), '24/12/2026');
  console.log('PASS unit: seat parsing and date formats');
}

(async () => {
  unitTests();
  const { server, state } = createMock();
  const ntfy = createFakeNtfy();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  await new Promise((r) => ntfy.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/SeatAvailabilityy.aspx`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'utc-alert-'));
  const envFor = (v, stateName, extra = {}) => ({
    UTC_URL: `${base}?v=${v}`,
    NTFY_SERVER: `http://127.0.0.1:${ntfy.server.address().port}`,
    NTFY_TOPIC: 'test-topic',
    STATE_DIR: path.join(tmp, stateName),
    DEBUG_DIR: path.join(tmp, 'debug-' + stateName),
    CHECKS_PER_RUN: '1',
    STOP_AFTER: '2099-01-01T00:00:00Z',
    ...extra,
  });
  const pushes = () => ntfy.messages.splice(0);
  let r;
  try {
    // --- ASP.NET-style page: bus full
    state.free = 0;
    r = await run(envFor('select', 's1'));
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(r.last.status, 'full', r.out);
    assert.strictEqual(r.last.seats, 0, 'must read the 20:00 departure row, not the bus arriving at 20:00 or the Total Seats column');
    let p = pushes();
    assert.strictEqual(p.length, 1, JSON.stringify(p));
    assert.match(p[0].title, /running/);
    assert.match(p[0].message, /0 free seat/);
    assert.deepStrictEqual(state.searches.pop(), { variant: 'select', from: 'ANAND VIHAR ISBT', to: 'PITHORAGARH', date: '24/12/2026' });
    console.log('PASS select page, bus full: no seat alert, one "running" push');

    // --- same state, still full: no push at all
    r = await run(envFor('select', 's1'));
    assert.strictEqual(r.last.status, 'full');
    assert.strictEqual(pushes().length, 0);
    console.log('PASS still full: silent');

    // --- cancellation: 2 seats free
    state.free = 2;
    r = await run(envFor('select', 's1'));
    assert.strictEqual(r.last.status, 'available', r.out);
    assert.strictEqual(r.last.seats, 2);
    p = pushes();
    assert.strictEqual(p.length, 1, JSON.stringify(p));
    assert.strictEqual(p[0].priority, 5);
    assert.match(p[0].title, /SEAT FREE/);
    assert.match(p[0].message, /2 seat\(s\) free/);
    console.log('PASS select page, seat freed: urgent push');

    // --- two checks in one run
    state.free = 0;
    r = await run(envFor('select', 's1', { CHECKS_PER_RUN: '2', GAP_SECONDS: '1' }));
    assert.strictEqual(r.results.length, 2);
    assert(r.results.every((x) => x.status === 'full'));
    pushes();
    console.log('PASS two checks per run');

    // --- cards page with autocomplete
    state.free = 1;
    r = await run(envFor('cards', 'c1'));
    assert.strictEqual(r.last.status, 'available', r.out);
    assert.strictEqual(r.last.seats, 1);
    assert.deepStrictEqual(state.searches.pop(), { variant: 'cards', src: 'ANAND VIHAR (DELHI)', dst: 'PITHORAGARH', doj: '24-Dec-2026' });
    p = pushes();
    assert(p.some((m) => m.priority === 5 && /1 seat\(s\) free/.test(m.message)), JSON.stringify(p));
    state.free = 0;
    r = await run(envFor('cards', 'c1'));
    assert.strictEqual(r.last.status, 'full', r.out);
    assert.strictEqual(pushes().length, 0);
    console.log('PASS cards page: autocomplete, split "08:00 PM", Sold Out');

    // --- broken page: alert only after 3 failed checks, then "working again"
    for (let i = 1; i <= 3; i++) {
      r = await run(envFor('broken', 'b1'));
      assert.strictEqual(r.last.status, 'error');
      p = pushes();
      if (i < 3) assert.strictEqual(p.length, 0, `no push after ${i} failure(s)`);
      else assert(p.length === 1 && /cannot read/.test(p[0].title), JSON.stringify(p));
    }
    assert(fs.existsSync(path.join(tmp, 'debug-b1', '9-error.png')) || fs.existsSync(path.join(tmp, 'debug-b1', '1-start.png')), 'debug snapshot saved');
    r = await run({ ...envFor('select', 'b1') });
    assert.strictEqual(r.last.status, 'full');
    p = pushes();
    assert(p.some((m) => /running/.test(m.title)), 'first healthy check announces start: ' + JSON.stringify(p));
    console.log('PASS broken page: failure push after 3 checks, recovery');

    // --- recovery message when it had been announced before
    const st = JSON.parse(fs.readFileSync(path.join(tmp, 'b1', 'state.json'), 'utf8'));
    st.failures = 5;
    fs.writeFileSync(path.join(tmp, 'b1', 'state.json'), JSON.stringify(st));
    r = await run(envFor('select', 'b1'));
    p = pushes();
    assert(p.some((m) => /working again/.test(m.title)), JSON.stringify(p));
    console.log('PASS "working again" push');

    // --- after the journey: stops, one push, workflow told to disable itself
    const outFile = path.join(tmp, 'gh-output');
    r = await run({ ...envFor('select', 's1'), STOP_AFTER: '2020-01-01T00:00:00Z', GITHUB_OUTPUT: outFile });
    assert.strictEqual(r.code, 0);
    assert.match(fs.readFileSync(outFile, 'utf8'), /expired=true/);
    p = pushes();
    assert(p.length === 1 && /stopped/.test(p[0].title));
    r = await run({ ...envFor('select', 's1'), STOP_AFTER: '2020-01-01T00:00:00Z' });
    assert.strictEqual(pushes().length, 0, 'the stop push is sent once');
    console.log('PASS stops after the journey date');
    console.log('\nALL TESTS PASSED');
  } catch (e) {
    console.error('FAIL', e.message, '\n--- last output ---\n', r && r.out);
    process.exitCode = 1;
  } finally {
    server.close();
    ntfy.server.close();
  }
})();
