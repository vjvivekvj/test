// Stand-in pages for testing alert/check.js. They do not copy UTC's site; they reproduce
// page patterns a seat-availability search can use, plus a few traps:
//   ?v=select : ASP.NET style - From list posts back to fill To list, readonly date field
//               with today's date, results GridView with a "Total Seats" column and another
//               bus that ARRIVES at 20:00 (both must be ignored)
//   ?v=cards  : autocomplete text inputs, empty date field with a dd-mmm-yyyy placeholder,
//               results loaded by fetch as cards, departure split as <b>08:00</b> <small>PM</small>
//   ?v=broken : a page with no search form
'use strict';
const http = require('http');

function createMock() {
  const state = { free: 0, searches: [] };
  const page = (body) => `<!DOCTYPE html><html><head><title>Seat Availability</title></head><body>${body}</body></html>`;

  function selectVariant(form) {
    const from = form.get('ctl00$cph$ddlFromStation') || '';
    const to = form.get('ctl00$cph$ddlToStation') || '';
    const date = form.get('ctl00$cph$txtJourneyDate') || '16/12/2026';
    const searched = form.has('ctl00$cph$btnSearch');
    const fromOpts = ['--Select--', 'ANAND VIHAR ISBT', 'DEHRADUN ISBT', 'HALDWANI'];
    const toOpts = from && from !== '--Select--' ? ['--Select--', 'HALDWANI', 'PITHORAGARH', 'TANAKPUR'] : ['--Select--'];
    const opts = (list, sel) => list.map((o) => `<option${o === sel ? ' selected' : ''}>${o}</option>`).join('');
    let results = '';
    if (searched) {
      state.searches.push({ variant: 'select', from, to, date });
      if (from === 'ANAND VIHAR ISBT' && to === 'PITHORAGARH' && date === '24/12/2026') {
        results = `<table id="ctl00_cph_gvSeat" border="1">
          <tr><th>S.No.</th><th>Service Code</th><th>Route Name</th><th>Dep. Time</th><th>Arr. Time</th><th>Bus Type</th><th>Total Seats</th><th>Avl. Seats</th></tr>
          <tr><td>1</td><td>UTC-0815</td><td>DELHI-HALDWANI-PITHORAGARH</td><td>08:15</td><td>20:00</td><td>ORDINARY</td><td>52</td><td>4</td></tr>
          <tr><td>2</td><td>UTC-2000</td><td>DELHI-TANAKPUR-PITHORAGARH</td><td>20:00</td><td>08:30</td><td>ORDINARY</td><td>52</td><td>${state.free}</td></tr>
          <tr><td>3</td><td>UTC-2130</td><td>DELHI-PITHORAGARH</td><td>21:30</td><td>10:00</td><td>VOLVO</td><td>43</td><td>2</td></tr>
        </table>`;
      } else {
        results = '<span id="lblMsg">No service available for the selected criteria.</span>';
      }
    }
    return page(`<form method="post" action="/SeatAvailabilityy.aspx?v=select" id="form1">
      <input type="hidden" name="__VIEWSTATE" value="dGVzdA==">
      <table class="layout"><tr><td>
        <table>
          <tr><td>From Station</td><td><select name="ctl00$cph$ddlFromStation" id="ctl00_cph_ddlFromStation" onchange="document.getElementById('form1').submit()">${opts(fromOpts, from)}</select></td></tr>
          <tr><td>To Station</td><td><select name="ctl00$cph$ddlToStation" id="ctl00_cph_ddlToStation">${opts(toOpts, to)}</select></td></tr>
          <tr><td>Date of Journey</td><td><input type="text" name="ctl00$cph$txtJourneyDate" id="ctl00_cph_txtJourneyDate" readonly value="${date}"></td></tr>
          <tr><td></td><td><input type="submit" name="ctl00$cph$btnSearch" id="ctl00_cph_btnSearch" value="Search"> <input type="submit" name="ctl00$cph$btnReset" value="Reset"></td></tr>
        </table>
        ${results}
      </td></tr></table></form>`);
  }

  const cardsPage = page(`<div class="search">
      <label for="src">Leaving From</label> <input id="src" name="src" placeholder="From" autocomplete="off">
      <ul id="src-list" class="ui-autocomplete" style="display:none"></ul>
      <label for="dst">Going To</label> <input id="dst" name="dst" placeholder="To" autocomplete="off">
      <ul id="dst-list" class="ui-autocomplete" style="display:none"></ul>
      <label for="doj">Date of Journey</label> <input id="doj" name="doj" placeholder="dd-mmm-yyyy">
      <button id="go" type="button">Search Buses</button>
    </div>
    <div id="results"></div>
    <div class="footer">Popular: Delhi to Pithoragarh at 08:00 PM daily. Helpline 1800 532 4510</div>
    <script>
      const stations = ['ANAND VIHAR (DELHI)', 'ALMORA', 'PITHORAGARH', 'PAURI', 'DEHRADUN'];
      function wire(inp, list) {
        inp.addEventListener('input', () => {
          const q = inp.value.toUpperCase(); list.innerHTML = '';
          if (q.length < 2) { list.style.display = 'none'; return; }
          stations.filter((s) => s.includes(q)).forEach((s) => {
            const li = document.createElement('li'); li.textContent = s;
            li.onclick = () => { inp.value = s; list.style.display = 'none'; };
            list.appendChild(li);
          });
          list.style.display = list.children.length ? 'block' : 'none';
        });
      }
      wire(document.getElementById('src'), document.getElementById('src-list'));
      wire(document.getElementById('dst'), document.getElementById('dst-list'));
      document.getElementById('go').onclick = async () => {
        const q = new URLSearchParams({ src: document.getElementById('src').value, dst: document.getElementById('dst').value, doj: document.getElementById('doj').value });
        const r = await fetch('/api/search?' + q);
        document.getElementById('results').innerHTML = await r.text();
      };
    </script>`);

  function cardsResults(q) {
    state.searches.push({ variant: 'cards', src: q.get('src'), dst: q.get('dst'), doj: q.get('doj') });
    if (q.get('src') !== 'ANAND VIHAR (DELHI)' || q.get('dst') !== 'PITHORAGARH' || q.get('doj') !== '24-Dec-2026') return '<p>No buses found.</p>';
    return `<div class="bus-card"><b>UTC 2000</b> <span class="dep"><b>08:00</b> <small>PM</small></span> ANAND VIHAR to PITHORAGARH
              <span class="seats">${state.free ? state.free + ' Seats Left' : 'Sold Out'}</span></div>
            <div class="bus-card"><b>UTC 2130</b> <span class="dep">09:30 PM</span> ANAND VIHAR to PITHORAGARH <span class="seats">2 Seats Left</span></div>`;
  }

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const send = (html, type = 'text/html') => { res.writeHead(200, { 'content-type': type }); res.end(html); };
      if (url.pathname === '/SeatAvailabilityy.aspx') {
        const v = url.searchParams.get('v');
        if (v === 'select') return send(selectVariant(new URLSearchParams(req.method === 'POST' ? body : '')));
        if (v === 'cards') return send(cardsPage);
        return send(page('<h1>UTC Online Services</h1><p>Welcome. Please use the menu.</p>'));
      }
      if (url.pathname === '/api/search') return send(cardsResults(url.searchParams));
      res.writeHead(404); res.end('not found');
    });
  });
  return { server, state };
}

// Fake ntfy server: records published messages.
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
