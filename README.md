# UTC seat alert (cloud, no login)

Watches the full **8:00 PM UTC Smart AC Non Stop bus (612I1345), Delhi Anand Vihar → Pithoragarh, Thu 24 Dec 2026**. When a seat frees up, it sends an **urgent push to your phone**, so you can book it in the Pathik app.

- Runs on GitHub's servers, checking about every 2 minutes. Nothing runs on your phone or computer.
- Uses UTC's public bus search on utconline.uk.gov.in, so it needs no login.
- Alert only: it never books or pays.

## Pushes you get (ntfy app)

| push | when |
|---|---|
| **SEAT FREE: 8 PM bus to Pithoragarh** (urgent) | when a seat appears, when more appear, and every 10 minutes while seats stay free |
| Seat gone again | the free seat was taken |
| UTC seat alert is running | once, after the first successful check; also lists the other buses that night |
| Still watching | once a day, after 9 AM, with the other buses' seat counts |
| UTC seat alert cannot read the seats | 3 bad checks in a row, so a broken monitor never looks like a full bus |
| UTC seat alert may stop | GitHub refused to queue the next run (rare) |
| UTC seat alert stopped | after online booking closes on the 24th; the job then switches itself off |

## Phone setup (2 minutes)

1. Install **ntfy** from the Play Store or App Store.
2. Tap **+**, enter the topic `utc-pith-u47pk5jpph6q`, and subscribe. Keep the default server, ntfy.sh.
3. Optional (Android): in the topic's settings, let urgent pushes override Do Not Disturb.

## Test alert

To check that alerts reach your phone, open the repo's **Actions** tab, pick **UTC seat alert - test** and click **Run workflow**. It checks the 6:30 PM ordinary bus on the same night, which has free seats. Within about a minute you get **"SEAT FREE: TEST - 6:30 PM bus, not your 8 PM bus"**. The test leaves the real alert's state alone.

## How a check works

`alert/check.js` makes the same three requests UTC's home-page search does:

1. `GET /`
2. `POST` the From/To/Date form
3. `GET /services.aspx`

From the results it reads each bus's hidden fields: service id, departure, and whether booking is Open or Closed. It also reads the "Available Seats" number. It takes about 5 seconds and no browser.

UTC's server sometimes doesn't answer: there were 3 timeouts in about 65 checks on 16 Dec. In that case the check waits 15 seconds and tries once more. You only get the "cannot read the seats" push after 3 failed checks in a row.

`.github/workflows/seat-alert.yml` runs back to back. Each run first queues the next one, then checks 6 times about 100 seconds apart (about 10 minutes). GitHub holds the queued run until the current one ends, then starts it. That is a check about every 2 minutes, around the clock, without depending on GitHub's scheduler. GitHub's scheduler started no runs at all here on 17 Dec, and it is often late even when it works. It now runs only every 30 minutes, as a backup that restarts the chain if it ever stops.

When something changes (first run, failure, recovery, seat found), the job commits the HTML it got from UTC to `alert/debug/`. If UTC changes its site, that shows what changed.

Settings live in `alert/config.json`: stations (exact UTC names), date, service id and departure, seats wanted, ntfy topic and stop time.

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

- the parser, against a real UTC results page saved on 16 Dec 2026 (`test/fixtures/`);
- the whole check and push logic, against a mock of UTC's search flow (`test/mock-utc.js`).
