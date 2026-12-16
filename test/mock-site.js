// A small stand-in for the UTC booking site (ASP.NET-style postback pages) used only for testing.
// It does not copy the real site's look; it reproduces the flow: bus list -> seat layout -> passenger form -> payment.
'use strict';
const http = require('http');
const { URLSearchParams } = require('url');

function createMockSite() {
  const state = { freeSeats: 0, loggedIn: true, searches: 0, lastBooking: null };

  const page = (title, body) =>
    `<!DOCTYPE html><html><head><title>${title}</title><style>
      .seat{display:inline-block;width:34px;height:34px;margin:3px;border:1px solid #555;text-align:center;line-height:34px;cursor:pointer}
      .booked{background:#c33;color:#fff}.available{background:#3a3}.selected{background:#ff0}
    </style></head><body>${body}</body></html>`;

  const searchForm = `
    <form method="post" action="/Default.aspx">
      From <select name="ddlFrom"><option>ANAND VIHAR</option></select>
      To <select name="ddlTo"><option>PITHORAGARH</option></select>
      Date <input type="text" name="txtDate" value="24/12/2026">
      <input type="submit" id="ctl00_cph_btnSearch" name="ctl00$cph$btnSearch" value="Show Buses">
    </form>`;

  const results = () => {
    const rows = [
      ['UTC-101', 'ANAND VIHAR - HALDWANI', '06:30', 12],
      ['UTC-205', 'ANAND VIHAR - PITHORAGARH', '20:00', state.freeSeats],
      ['UTC-207', 'ANAND VIHAR - TANAKPUR', '21:30', 3],
    ];
    return `<table id="gvBuses" border="1"><tr><th>Service</th><th>Route</th><th>Departure</th><th>Seats</th><th></th></tr>${rows
      .map(([id, route, dep, seats]) => `<tr><td>${id}</td><td>${route}</td><td>${dep}</td><td>Avail Seats: ${seats}</td>
        <td><form method="post" action="/SeatLayout.aspx?svc=${id}"><input type="submit" name="btnSelect" value="Select Seat" ${seats ? '' : 'disabled'}></form></td></tr>`)
      .join('')}</table>`;
  };

  const layout = (svc) => {
    const seats = [];
    let freeLeft = state.freeSeats;
    for (let n = 1; n <= 40; n++) {
      // seat 2 is a free ladies seat (should be skipped), then real free seats from 17 on
      let cls = 'booked';
      if (n === 2) cls = 'available ladies';
      else if (n >= 17 && freeLeft > 0) { cls = 'available'; freeLeft--; }
      seats.push(`<div class="seat ${cls}" title="Seat ${n}" data-no="${n}" onclick="pick(this)">${n}</div>`);
    }
    return page('Seat Layout', `
      <h3>Seat layout ${svc}</h3><div id="layout">${seats.join('')}</div>
      <form method="post" action="/Passenger.aspx" onsubmit="return check()">
        <input type="hidden" name="hdnSeats" id="hdnSeats">
        Name <input type="text" id="ctl00_txtPassName1" name="txtPassName1">
        Age <input type="text" id="ctl00_txtAge1" name="txtAge1">
        Gender <select id="ctl00_ddlGender1" name="ddlGender1"><option value="">--</option><option value="M">Male</option><option value="F">Female</option></select>
        Boarding <select id="ddlBoardingPoint" name="ddlBoardingPoint"><option value="">--Select--</option><option value="AV">ANAND VIHAR ISBT</option><option value="KB">KASHMERE GATE</option></select>
        <label><input type="checkbox" id="chkTerms" name="chkTerms"> I agree to the terms and conditions</label>
        <input type="submit" id="btnProceed" value="Proceed and Confirm">
        <input type="button" value="Cancel" onclick="history.back()">
      </form>
      <script>
        function pick(el){ if(!el.classList.contains('available')) { alert('Seat already booked'); return; }
          el.classList.remove('available'); el.classList.add('selected');
          var h=document.getElementById('hdnSeats'); h.value = (h.value? h.value+',' : '') + el.dataset.no; }
        function check(){ if(!document.getElementById('hdnSeats').value){ alert('Please select a seat'); return false; } return true; }
      </script>`);
  };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const form = new URLSearchParams(body);
      const send = (html, code = 200) => { res.writeHead(code, { 'content-type': 'text/html' }); res.end(html); };

      if (url.pathname === '/admin/cancel') { state.freeSeats = Number(url.searchParams.get('n') || 1); return send('ok'); }
      if (url.pathname === '/admin/logout') { state.loggedIn = false; return send('ok'); }
      if (url.pathname === '/admin/login') { state.loggedIn = true; return send('ok'); }
      if (url.pathname === '/admin/state') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(state)); }

      if (url.pathname === '/start') {
        // auto-submits the search like a user would, so results come from a POST (postback)
        return send(page('Search', searchForm.replace('<form', '<form id="f"') + '<script>document.getElementById("f").submit()</script>'));
      }
      if (url.pathname === '/Default.aspx') {
        // the meta refresh stands in for the user logging in again and re-running the search
        if (!state.loggedIn) return send(page('Login', '<meta http-equiv="refresh" content="2;url=/start"><h2>Login</h2>Mobile <input name="mobile"> Captcha <input name="cap"> <button>Send OTP</button>'));
        if (req.method === 'POST') state.searches++;
        return send(page('Search Buses', searchForm + (req.method === 'POST' ? results() : '')));
      }
      if (url.pathname === '/SeatLayout.aspx') return send(layout(url.searchParams.get('svc')));
      if (url.pathname === '/Passenger.aspx') {
        const b = Object.fromEntries(form);
        const ok = b.hdnSeats && b.txtPassName1 && b.txtAge1 && b.ddlGender1 && b.ddlBoardingPoint && b.chkTerms;
        state.lastBooking = b;
        if (!ok) return send(page('Error', `<h2>Missing details</h2><pre>${JSON.stringify(b)}</pre>`));
        return send(page('Payment', `<h2>Payment Gateway</h2>Seat ${b.hdnSeats} held for ${b.txtPassName1}. <button id="pay">Pay Now</button>`));
      }
      send('not found', 404);
    });
  });
  return { server, state };
}

module.exports = { createMockSite };

if (require.main === module) {
  const { server } = createMockSite();
  server.listen(Number(process.env.PORT || 8765), () => console.log('mock UTC site on http://localhost:' + server.address().port + '/start'));
}
