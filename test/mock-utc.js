// Small stand-in for UTC's site, built from the structure of the real pages:
// home page form -> POST -> 302 -> services.aspx with one repeater item per bus, and
// "Book Now" (a postback on services.aspx) -> the seat selection page with the seat map.
'use strict';
const http = require('http');

function createMock() {
  const state = {
    // per date and bus: a number of free seats, or the list of the free seat numbers
    seats: {
      '24/12/2026': { '130I244': 32, '123I230': 25, '612I1345': 0 },
      '23/12/2026': { '130I244': 33, '123I230': 20, '612I1345': ['15'] },
    },
    listed612: true,
    brokenHome: false,
    brokenSeatPage: false,
    dropNext: 0, // close the connection of the next N requests without answering
    sessions: new Map(),
    posts: [],
    seatPages: [], // [date, service id] of every "Book Now"
  };
  const VIEWSTATE = 'dDwtMTIzNDU2Nzg5Ozs+test+/==';
  const SVC_VIEWSTATE = 'c2VydmljZXM+test+/==';

  const home = () => `<!DOCTYPE html><html><body>
    <form name="form1" method="post" action="./" id="form1">
      <input type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value="${VIEWSTATE}" />
      <input type="hidden" name="__VIEWSTATEGENERATOR" id="__VIEWSTATEGENERATOR" value="8D0E13E6" />
      <input type="hidden" name="__VIEWSTATEENCRYPTED" id="__VIEWSTATEENCRYPTED" value="" />
      <input type="hidden" name="__EVENTVALIDATION" id="__EVENTVALIDATION" value="ev&amp;1" />
      <input id="rbOneWay" type="radio" name="JourneyType" value="rbOneWay" checked="checked" />
      <input name="tbFrom" maxlength="50" id="tbFrom" type="Search" />
      <input name="tbTo" maxlength="50" id="tbTo" type="Search" />
      <input name="tbDate" type="text" maxlength="10" id="tbDate" placeholder="DD/MM/YYYY" />
      <input type="submit" name="search" value="Search" id="search" />
    </form></body></html>`;

  const services = [
    { id: '130I244', d: '130', s: '244', type: 'ORDINARY', dep: '05:30 AM', arr: '07:30 PM', fare: '905' },
    { id: '123I230', d: '123', s: '230', type: 'ORDINARY', dep: '06:30 PM', arr: '11:30 AM', fare: '905' },
    { id: '612I1345', d: '612', s: '1345', type: 'UTC SMART AC NON STOP', dep: '08:00 PM', arr: '08:00 AM', fare: '1423' },
  ];
  const listed = () => services.filter((s) => state.listed612 || s.id !== '612I1345');
  const freeList = (v) => (Array.isArray(v) ? v.map(String) : Array.from({ length: v }, (_, i) => String(i + 1)));
  const count = (v) => (Array.isArray(v) ? v.length : v);

  const item = (svc, i, date) => {
    const n = `ctl00$ContentPlaceHolder1$rptservices$ctl0${i}$`;
    const seats = count(state.seats[date][svc.id]);
    const booking = seats > 0 ? 'Open' : 'Closed';
    const h = (f, v) => `<input type="hidden" name="${n}${f}" id="${n.replace(/\$/g, '_')}${f}" value="${v}" />`;
    return `<div class="card">${h('hdservicetypename', svc.type)}${h('hddiparturetime', svc.dep)}${h('hdarrivaltime', svc.arr)}${h('hdfare', svc.fare)}
      ${h('rptHdDsvcid', svc.d)}${h('rptHdStrpid', svc.s)}${h('rptHdTripDirection', 'I')}${h('rptHdbooking', booking)}
      <div class="heading-top">${svc.id} | ${svc.type} </div><span>DELHI ANANDVIHAR - to - PITHORAGARH - via - TANAKPUR</span>
      <div class="heading-top">${svc.dep} </div><div class="heading-top">${svc.arr}</div>
      <div class="col"><img src="travellerBookingAssets/img/chair-icon.jpg">${seats}<br> <small>Available Seats</small></div>
      <h2>&#8377; ${svc.fare} <span>/ seat</span></h2>
      <a onclick="return ShowLoading();" id="${n.replace(/\$/g, '_')}lbtnbook" class="btn" href="javascript:__doPostBack(&#39;${n}lbtnbook&#39;,&#39;&#39;)"> Book Now</a></div>`;
  };
  // A real ASP.NET results page posts its whole form back: hidden state, filters, selects.
  const results = (q) => `<!DOCTYPE html><html><body>
    <form name="aspnetForm" method="post" action="./services.aspx" id="aspnetForm">
    <input type="hidden" name="__EVENTTARGET" id="__EVENTTARGET" value="" />
    <input type="hidden" name="__EVENTARGUMENT" id="__EVENTARGUMENT" value="" />
    <input type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value="${SVC_VIEWSTATE}" />
    <input type="hidden" name="__EVENTVALIDATION" id="__EVENTVALIDATION" value="svc&amp;ev" />
    <h3>Search your service</h3>
    <div>${q.from} ${q.to}</div><div> ${q.date} </div>
    <input id="ctl00_ContentPlaceHolder1_rptbooking_ctl00_chkbooking" type="checkbox" name="ctl00$ContentPlaceHolder1$rptbooking$ctl00$chkbooking" />
    <select name="ctl00$ContentPlaceHolder1$ddlminfare" id="ctl00_ContentPlaceHolder1_ddlminfare"><option value="0">Min</option><option selected="selected" value="500">500</option></select>
    ${listed().map((s, i) => item(s, i, q.date)).join('\n')}
    </form></body></html>`;

  // The real 8 PM bus: one deck of 16 seats, conductor seat 17 and the driver. Seats 2 and 3
  // are a quota (not bookable online), 5 and 6 are ladies seats, 13-16 are the back row.
  const POS = { 1: [1, 3], 2: [3, 3], 3: [4, 3], 4: [1, 4], 5: [3, 4], 6: [4, 4], 7: [1, 5], 8: [3, 5], 9: [4, 5], 10: [1, 6], 11: [3, 6], 12: [4, 6], 13: [1, 7], 14: [2, 7], 15: [3, 7], 16: [4, 7] };
  const seatStruct = (svc, free) => {
    const entries = [];
    if (svc.id === '612I1345') {
      entries.push('1-1-17-Y-C-N-G--1423', '2-1-0-N-G-Y-G--1423', '4-1-0-Y-D-N-G--1423');
      for (const [no, [col, row]] of Object.entries(POS)) {
        const type = no === '5' || no === '6' ? 'F' : 'G';
        if (free.includes(no)) entries.push(`${col}-${row}-${no}-Y-${type}-Y-G--1423`);
        else if (no === '2' || no === '3') entries.push(`${col}-${row}-${no}-Y-${type}-N-G--1423`);
        else entries.push(`${col}-${row}-${no}-Y-${type}-Y-G-A-1423`);
      }
    } else {
      for (let no = 1; no <= 40; no++) entries.push(`${((no - 1) % 4) + 1}-${Math.ceil(no / 4)}-${no}-Y-G-Y-G-${free.includes(String(no)) ? '' : 'A'}-${svc.fare}`);
    }
    return ',' + entries.join(',');
  };
  const seatPage = (svc, date) => `<!DOCTYPE html><html><body><form method="post" action="./services.aspx">
    <div>You are booking for From Station DELHI ANANDVIHAR To Station PITHORAGARH Date/Time ${date} ${svc.dep}</div>
    <input type="hidden" name="ctl00$ContentPlaceHolder1$hfLayoutRowColumn" id="ctl00_ContentPlaceHolder1_hfLayoutRowColumn" value="7-4-0-0-G" />
    <input type="hidden" name="ctl00$ContentPlaceHolder1$hfSeatStructLower" id="ctl00_ContentPlaceHolder1_hfSeatStructLower" value="${seatStruct(svc, freeList(state.seats[date][svc.id]))}" />
    <input type="hidden" name="ctl00$ContentPlaceHolder1$hfSeatStructupper" id="ctl00_ContentPlaceHolder1_hfSeatStructupper" />
    <p>Click on an Available seat to proceed for booking</p></form></body></html>`;

  const server = http.createServer((req, res) => {
    if (state.dropNext > 0) {
      state.dropNext--;
      return req.socket.destroy();
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const sid = ((req.headers.cookie || '').match(/ASP\.NET_SessionId=(\w+)/) || [])[1];
      const html = (code, text) => { res.writeHead(code, { 'content-type': 'text/html' }); res.end(text); };
      if (url.pathname === '/' && req.method === 'GET') {
        const id = Math.random().toString(36).slice(2);
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `ASP.NET_SessionId=${id}; path=/; HttpOnly` });
        return res.end(state.brokenHome ? '<html><body>Under maintenance</body></html>' : home());
      }
      if (url.pathname === '/' && req.method === 'POST') {
        const f = new URLSearchParams(body);
        state.posts.push(Object.fromEntries(f));
        const ok = sid && f.get('__VIEWSTATE') === VIEWSTATE && f.get('__EVENTVALIDATION') === 'ev&1' && f.get('search') === 'Search';
        if (!ok) return html(200, home());
        state.sessions.set(sid, { from: f.get('tbFrom'), to: f.get('tbTo'), date: f.get('tbDate') });
        res.writeHead(302, { location: '/services.aspx' });
        return res.end();
      }
      if (url.pathname === '/services.aspx' && req.method === 'GET') {
        const q = state.sessions.get(sid);
        if (!q) { res.writeHead(302, { location: '/' }); return res.end(); }
        const right = q.from === 'DELHI ANANDVIHAR (DELHI)' && q.to === 'PITHORAGARH (UTTARAKHAND)' && state.seats[q.date];
        return html(200, right ? results(q) : `<html><body><div>${q.from} ${q.to}</div><div>${q.date}</div><p>No Service Found</p></body></html>`);
      }
      if (url.pathname === '/services.aspx' && req.method === 'POST') {
        // "Book Now": the whole results form posted back, the bus named by __EVENTTARGET
        const q = state.sessions.get(sid);
        const f = new URLSearchParams(body);
        const m = (f.get('__EVENTTARGET') || '').match(/^ctl00\$ContentPlaceHolder1\$rptservices\$ctl(\d+)\$lbtnbook$/);
        const ok = q && m && f.get('__VIEWSTATE') === SVC_VIEWSTATE && f.get('__EVENTVALIDATION') === 'svc&ev' &&
          f.get('ctl00$ContentPlaceHolder1$ddlminfare') === '500' && !f.has('ctl00$ContentPlaceHolder1$rptbooking$ctl00$chkbooking');
        const svc = ok && listed()[Number(m[1])];
        if (!svc) return html(500, '<html><body>Server Error in Application</body></html>');
        state.seatPages.push([q.date, svc.id]);
        return html(200, state.brokenSeatPage ? '<html><body><p>Something went wrong. Please try again.</p></body></html>' : seatPage(svc, q.date));
      }
      res.writeHead(404);
      res.end('not found');
    });
  });
  return { server, state };
}

function createFakeNtfy() {
  const messages = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try { messages.push(JSON.parse(body)); } catch (e) { messages.push({ raw: body }); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  return { server, messages };
}

module.exports = { createMock, createFakeNtfy };
