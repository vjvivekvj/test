// End-to-end test of monitor.js against the mock site (headless).
//  1. recorder unit test: the "click the search button once" learning step
//  2. full run: bus full -> logout mid-run (session-expiry handling) -> cancellation -> seat held at payment page
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright');
const { createMockSite } = require('./mock-site');
const mon = require('../monitor.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function recorderTest(base) {
  const browser = await chromium.launch();
  const ctx = await browser.newContext();
  let got = null;
  await ctx.addInitScript(mon.RECORDER_SCRIPT);
  await ctx.exposeBinding('__utcRecord', (_s, d) => (got = d));
  const page = await ctx.newPage();
  await page.goto(base + '/start');
  await page.waitForSelector('#gvBuses');
  await page.click('#ctl00_cph_btnSearch');
  await page.waitForLoadState('networkidle');
  assert(got && got.id === 'ctl00_cph_btnSearch', 'recorder captured search button: ' + JSON.stringify(got));
  const loc = await mon.locateByDescriptor(page, got);
  assert(loc, 'descriptor can be found again after postback');
  // row finder
  const rows = await page.evaluate(mon.findServiceRowsInPage, { svc: '\\b20[:.]00\\b|\\b0?8[:.]00\\s*(PM|P\\.M\\.)', dest: 'PITHORAGARH', rowSel: '' });
  assert.strictEqual(rows.length, 1, 'exactly one matching row: ' + JSON.stringify(rows));
  assert(/UTC-205/.test(rows[0].text), 'found the 8 PM Pithoragarh bus');
  assert.strictEqual(mon.parseSeats(rows[0].text), 0);
  await browser.close();
  console.log('PASS recorder + row finder');
}

async function fullRun(base, mock) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'utcmon-'));
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.example.json'), 'utf8'));
  Object.assign(cfg, {
    startUrl: base + '/start',
    pollSeconds: 1,
    stopAt: '',
    passengers: [{ name: 'TEST PASSENGER', age: 30, gender: 'M' }],
    ntfyTopic: '',
  });
  cfg.selectors.refreshButton = '#ctl00_cph_btnSearch';
  const cfgFile = path.join(tmp, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'monitor.js'), cfgFile], {
    env: { ...process.env, HEADLESS: '1', PROFILE_DIR: path.join(tmp, 'profile'), SNAP_DIR: path.join(tmp, 'snaps') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; process.stdout.write('   | ' + d.toString().replace(/\n(?=.)/g, '\n   | ')); });
  child.stderr.on('data', (d) => { out += d; process.stderr.write(d); });
  const waitFor = async (re, ms = 30000, from = 0) => {
    const t = Date.now();
    while (!re.test(out.slice(from))) { if (Date.now() - t > ms) throw new Error('timeout waiting for ' + re + '\n' + out); await sleep(100); }
  };

  await waitFor(/Press Enter when the bus list/);
  await sleep(1500);
  child.stdin.write('\n');
  await waitFor(/Is this your bus/);
  child.stdin.write('\n');
  await waitFor(/Watching: seats=0/);
  await waitFor(/still full/);

  // session expires -> monitor should ask for help, then continue after re-login
  await fetch(base + '/admin/logout');
  await waitFor(/UTC monitor needs you/);
  await fetch(base + '/admin/login');
  await sleep(3000); // mock login page re-runs the search (what the user would do)
  const mark = out.length;
  child.stdin.write('\n'); // user: "fixed it"
  await waitFor(/still full/, 30000, mark);

  // a cancellation happens
  await fetch(base + '/admin/cancel?n=1');
  await waitFor(/SEAT (SELECTED — PAY NOW|AVAILABLE — act manually)/, 40000);
  await waitFor(/Done in the browser/);
  child.stdin.write('\n');
  await new Promise((r) => child.on('exit', r));

  const st = mock.state;
  assert(/SEAT SELECTED — PAY NOW/.test(out), 'hold succeeded');
  assert(st.lastBooking, 'passenger form was submitted');
  assert.strictEqual(st.lastBooking.hdnSeats, '17', 'picked the free general seat, not the ladies seat');
  assert.strictEqual(st.lastBooking.txtPassName1, 'TEST PASSENGER');
  assert.strictEqual(st.lastBooking.txtAge1, '30');
  assert.strictEqual(st.lastBooking.ddlGender1, 'M');
  assert.strictEqual(st.lastBooking.ddlBoardingPoint, 'AV');
  assert.strictEqual(st.lastBooking.chkTerms, 'on');
  const snaps = fs.readdirSync(path.join(tmp, 'snaps'));
  assert(snaps.some((f) => f.includes('after-hold')), 'after-hold snapshot saved');
  console.log('PASS full run: detected cancellation and reached payment page with seat 17 held');
}

(async () => {
  const { server, state } = createMockSite();
  await new Promise((r) => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    await recorderTest(base);
    await fullRun(base, { state });
  } finally {
    server.close();
  }
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
