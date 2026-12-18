# UTC seat alert (cloud, no login)

Watches the **8:00 PM UTC Smart AC Non Stop bus (612I1345), Delhi Anand Vihar → Pithoragarh** on two nights. When a wanted seat frees up, it sends an **urgent push to your phone**, so you can book it in the Pathik app.

| journey | alerts on |
|---|---|
| **Thu 24 Dec 2026** | any free seat |
| **Wed 23 Dec 2026** | any free seat **except seat 15**. Seat 15 is in the back row, was the only free seat on 18 Dec, and isn't wanted. |

- Runs on GitHub's servers, checking about every 2 minutes. Nothing runs on your phone or computer.
- Uses UTC's public bus search on utconline.uk.gov.in, so it needs no login.
- Alert only: it never books or pays.

## Pushes you get (ntfy app)

| push | when |
|---|---|
Each title ends with the bus it is about, for example *8 PM bus, Wed 23 Dec*.

| push | when |
|---|---|
| **SEAT FREE: …** (urgent) | a wanted seat appears, with its number (for example "seat 7", or "seat 5 (ladies)"). Repeats when more seats or a different seat appear, and every 10 minutes while seats stay free |
| Seat gone again: … | the free seat was taken |
| UTC seat alert is running: … | once per journey, after its first successful check; also lists the other buses that night |
| Still watching: … | once a day per journey, after 9 AM, with the other buses' seat counts |
| UTC seat alert cannot read the seats: … | 3 bad checks in a row, so a broken monitor never looks like a full bus |
| UTC seat alert may stop | GitHub refused to queue the next run (rare) |
| UTC seat alert stopped: … | after online booking for that journey closes (7:30 PM that day); after the 24th the job switches itself off |

## Phone setup (2 minutes)

1. Install **ntfy** from the Play Store or App Store.
2. Tap **+**, enter the topic `utc-pith-u47pk5jpph6q`, and subscribe. Keep the default server, ntfy.sh.
3. Optional (Android): in the topic's settings, let urgent pushes override Do Not Disturb.

## Test alert

To check that alerts reach your phone, open the repo's **Actions** tab, pick **UTC seat alert - test** and click **Run workflow**. It checks the 6:30 PM ordinary bus on the same night, which has free seats. Within about a minute you get **"SEAT FREE: TEST - 6:30 PM bus, not your 8 PM bus"**. The test leaves the real alert's state alone.

## How a check works

For each journey, `alert/check.js` makes the same requests a visitor's browser makes on UTC's site:

1. `GET /`
2. `POST` the From/To/Date form
3. `GET /services.aspx`
4. Only when the bus shows free seats: **Book Now**, a postback on `services.aspx`. It answers with the seat selection page. No seat is selected or held.

From the results it reads each bus's hidden fields: service id, departure, and whether booking is Open or Closed. It also reads the "Available Seats" number. The seat selection page holds the seat map in hidden fields (`hfSeatStructLower` / `hfSeatStructupper`). Each entry is `column-row-seat-isSeat-type-bookableOnline-seatType-status-fare`, read the same way as UTC's own `assets/js/bus-seat-layout.js`. A seat is free when it is bookable online and its status isn't `A`. Type `F` is a ladies seat.

- A journey that takes any seat (24 Dec) decides on the seat count, as before. The seat map only adds seat numbers to the alert.
- A journey with `ignoreSeats` (23 Dec) decides on the seat map. If the map can't be read, it alerts only when the count alone proves another seat is free. Otherwise the check counts as failed.

A check takes a few seconds per journey, with no browser.

UTC's server sometimes doesn't answer: there were 3 timeouts in about 65 checks on 16 Dec. In that case the check waits 15 seconds and tries once more. You only get the "cannot read the seats" push after 3 failed checks in a row.

`.github/workflows/seat-alert.yml` runs back to back. Each run first queues the next one, then checks 6 times about 100 seconds apart (about 10 minutes). GitHub holds the queued run until the current one ends, then starts it. That is a check about every 2 minutes, around the clock, without depending on GitHub's scheduler. GitHub's scheduler started no runs at all here on 17 Dec, and it is often late even when it works. It now runs only every 30 minutes, as a backup that restarts the chain if it ever stops.

When something changes (first run, failure, recovery, seat found), the job commits the HTML it got from UTC to `alert/debug/<journey>/`. If UTC changes its site, that shows what changed.

Settings live in `alert/config.json`:

- shared: stations (exact UTC names), ntfy topic, checks per run;
- under `watches`, one entry per journey: date, service id and departure, seats wanted, `ignoreSeats` and stop time.

Note: the repository is public, so the route, date and ntfy topic in `alert/config.json` are visible to anyone.

## Run it yourself

```bash
node alert/check.js                        # one round of checks
NODE_USE_ENV_PROXY=1 node alert/check.js   # behind an HTTPS proxy (Node >= 22.21)
```

## Stop it early

GitHub → this repo → **Actions** → *UTC seat alert* → **⋯** → *Disable workflow*. A run that is already queued may still start once. After that, the chain stops.

## Tests

```bash
node test/test-check.js
```

The tests cover:

- the parsers, against real UTC pages in `test/fixtures/`: the results page saved on 16 Dec 2026, and the 8 PM bus's seat page for 23 Dec, saved on 18 Dec;
- the whole check and push logic for one and two journeys, against a mock of UTC's site (`test/mock-utc.js`). That includes the seat-15 rule, a broken seat page, and the saved state carrying over from the one-journey version.
