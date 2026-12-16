// Small stand-in for UTC's search flow, built from the structure of the real pages
// (home page form -> POST -> 302 -> services.aspx with one repeater item per bus).
'use strict';
const http = require('http');

function createMock() {
  const state = {
    seats: { '612I1345': 0, '130I244': 32, '123I230': 25 },
    listed612: true,
    brokenHome: false,
    dropNext: 0, // close the connection of the next N requests without answering
    sessions: new Map(),
    posts: [],
  };
  const VIEWSTATE = 'dDwtMTIzNDU2Nzg5Ozs+test+/==';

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
  const item = (svc, i) => {
    const n = `ctl00$ContentPlaceHolder1$rptservices$ctl0${i}$`;
    const seats = state.seats[svc.id];
    const booking = seats > 0 ? 'Open' : 'Closed';
    const h = (f, v) => `<input type="hidden" name="${n}${f}" id="${n.replace(/\$/g, '_')}${f}" value="${v}" />`;
    return `<div class="card">${h('hdservicetypename', svc.type)}${h('hddiparturetime', svc.dep)}${h('hdarrivaltime', svc.arr)}${h('hdfare', svc.fare)}
      ${h('rptHdDsvcid', svc.d)}${h('rptHdStrpid', svc.s)}${h('rptHdTripDirection', 'I')}${h('rptHdbooking', booking)}
      <div class="heading-top">${svc.id} | ${svc.type} </div><span>DELHI ANANDVIHAR - to - PITHORAGARH - via - TANAKPUR</span>
      <div class="heading-top">${svc.dep} </div><div class="heading-top">${svc.arr}</div>
      <div class="col"><img src="travellerBookingAssets/img/chair-icon.jpg">${seats}<br> <small>Available Seats</small></div>
      <h2>&#8377; ${svc.fare} <span>/ seat</span></h2>
      <a class="btn">${booking === 'Open' ? 'Book Now' : 'Closed'}</a></div>`;
  };
  const results = (q) => `<!DOCTYPE html><html><body><h3>Search your service</h3>
    <div>${q.from} ${q.to}</div><div> ${q.date} </div>
    ${services.filter((s) => state.listed612 || s.id !== '612I1345').map(item).join('\n')}
    </body></html>`;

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
      if (url.pathname === '/' && req.method === 'GET') {
        const id = Math.random().toString(36).slice(2);
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `ASP.NET_SessionId=${id}; path=/; HttpOnly` });
        return res.end(state.brokenHome ? '<html><body>Under maintenance</body></html>' : home());
      }
      if (url.pathname === '/' && req.method === 'POST') {
        const f = new URLSearchParams(body);
        state.posts.push(Object.fromEntries(f));
        const ok = sid && f.get('__VIEWSTATE') === VIEWSTATE && f.get('__EVENTVALIDATION') === 'ev&1' && f.get('search') === 'Search';
        if (!ok) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(home()); }
        state.sessions.set(sid, { from: f.get('tbFrom'), to: f.get('tbTo'), date: f.get('tbDate') });
        res.writeHead(302, { location: '/services.aspx' });
        return res.end();
      }
      if (url.pathname === '/services.aspx') {
        const q = state.sessions.get(sid);
        if (!q) { res.writeHead(302, { location: '/' }); return res.end(); }
        const right = q.from === 'DELHI ANANDVIHAR (DELHI)' && q.to === 'PITHORAGARH (UTTARAKHAND)' && q.date === '24/12/2026';
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(right ? results(q) : `<html><body><div>${q.from} ${q.to}</div><div>${q.date}</div><p>No Service Found</p></body></html>`);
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
