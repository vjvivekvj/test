# UTC seat alert (cloud, no login)

Watches the **full 8:00 PM UTC bus from Anand Vihar (Delhi) to Pithoragarh on Thu 24 Dec 2026**. The moment a seat frees up, it sends an **urgent push to your phone**, so you can book it in the Pathik app.

- Runs on GitHub's servers every few minutes. Nothing runs on your phone or computer.
- Uses UTC's public seat-availability page, so it needs no login.
- Alert only: it never books or pays.

## What you get on your phone (ntfy app)

| push | when |
|---|---|
| **SEAT FREE: 8:00 PM bus to PITHORAGARH** (urgent) | every check that finds a free seat, until it's gone |
| UTC seat alert is running | once, after the first successful check |
| Still watching | once a day, after 9 AM |
| UTC seat alert cannot read the page | after 3 failed checks in a row, so a broken monitor never looks like a full bus |
| UTC seat alert stopped | after online booking closes on the 24th; the job then switches itself off |

## Setup on your phone (2 minutes)

1. Install **ntfy** from the Play Store or App Store.
2. Tap **+**, enter the topic `utc-pith-u47pk5jpph6q`, and subscribe. Keep the default server, ntfy.sh.
3. Optional (Android): open the topic's settings and allow urgent alerts to override Do Not Disturb.

## How it works

`.github/workflows/seat-alert.yml` runs `alert/check.js` every 5 minutes. GitHub may start runs a few minutes late, so each run checks twice, about 2.5 minutes apart. Each check:

1. opens UTC's seat-availability page in headless Chrome;
2. picks Anand Vihar → Pithoragarh and 24/12/2026, then presses Search;
3. reads the free-seat count of the 20:00 departure.

Settings are in `alert/config.json`: stations, date, departure time, seats wanted, ntfy topic and stop time.

When something changes (first run, failure, recovery, seat found), the job commits screenshots and the HTML of each step to `alert/debug/`. That makes it easy to see what the page looked like and to fix the checker if UTC changes its site.

Note: the repository is public, so the route, date and ntfy topic in `alert/config.json` are visible to anyone.

## Stop it early

GitHub → this repo → **Actions** → *UTC seat alert* → **⋯** → *Disable workflow*.

## Tests

```bash
node test/test-check.js
```

The test runs the checker against mock pages (`test/mock-utc.js`) in a few common page styles, including traps: another bus arriving at 20:00, a "Total Seats" column, a stray "08:00 PM" in the footer. It also checks which pushes go out in each situation.
