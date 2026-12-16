# UTC seat-cancellation monitor

Watches a **fully booked UTC bus** on [utconline.uk.gov.in](https://utconline.uk.gov.in/) and, the moment someone cancels:

1. alerts you (sound + desktop notification + **phone push** via ntfy),
2. opens the seat layout and **clicks a free seat**,
3. fills in the passenger details, ticks the terms, picks the boarding point,
4. clicks **Proceed / Confirm**, so the seat is blocked and you land on the payment page.

It **never pays**. You complete the payment yourself in the same browser window, quickly, before the site's hold expires (usually a few minutes).

Default setup: **Anand Vihar → Pithoragarh, 24 Dec 2026, 8:00 PM bus**.

## Why it runs on your computer

UTC login needs your mobile number, a **captcha** and an **OTP**, so nothing can log in for you unattended. The script opens a normal Chrome window. You log in and search once, then it keeps that session alive by re-running the search every ~60 seconds.

The computer must stay **on, awake and online**, with the browser window left open.

## Setup (once, ~5 minutes)

1. Install **Node.js 18 or newer**: https://nodejs.org (the LTS version).
2. Get this folder onto your computer (`git clone` this repo, or download it as a ZIP and unzip).
3. In a terminal inside the folder:
   ```bash
   npm install
   npx playwright install chromium   # only needed if you don't have Google Chrome
   node monitor.js                   # first run creates config.json, then exits
   ```
4. Edit **`config.json`**:
   - `passengers`: your real name, age, gender (`"M"` or `"F"`). Add more objects and raise `seatsWanted` for more people.
   - `contact.mobile` / `contact.email`: optional, filled only if the form asks.
   - `ntfyTopic`: phone alerts (recommended):
     1. Install the **ntfy** app (Android / iOS).
     2. Subscribe to a hard-to-guess topic name, e.g. `utc-pithoragarh-k8x3q9`.
     3. Put the same name here.
   - `avoidLadiesSeats`: set to `false` if the traveller is a woman (then ladies seats are allowed).
   - `stopAt`: the script stops by itself after this time.
5. Test the alerts: `node monitor.js --test-alert`. You should hear a sound and get a push on your phone.

## Running it

```bash
# macOS: caffeinate stops the Mac from sleeping
caffeinate -dims node monitor.js

# Windows / Linux (first set Power settings so the PC never sleeps)
node monitor.js
```

Then follow the prompts in the terminal:

1. In the Chrome window: **log in** (mobile, captcha, OTP), search **Anand Vihar → Pithoragarh, 24/12/2026**, wait for the bus list. Press **Enter** in the terminal.
2. The script shows the bus it found, for example `[0] seats=0 :: ... 20:00 ... PITHORAGARH`. Confirm it is the right one.
3. Click the **Search / Show Buses** button **once** in Chrome. The script learns that button and presses it on every check.
4. Leave it running. Every check is logged (`check #12: seats=0 — still full`).

When a seat appears you'll get the alarm and phone push. **Go to the computer and pay immediately.**

If the site logs you out, you get a "monitor needs you" push. Log in again, show the bus list, and press Enter in the terminal.

### Before relying on it, do a dry run today

Run it now, while the bus is still full, and check that:

- it finds the 8 PM bus and reads `seats=0`. If it shows `seats=?`, it still works, but it alerts on *any* change to that bus row instead of an exact count;
- `check #N ... still full` lines keep appearing for ~10 minutes, which means the refresh works and the session stays alive.

The script was written without access to the real UTC pages (only tested against a mock site), so the dry run matters. If something doesn't match, look in the **`snapshots/`** folder: every important step saves a screenshot plus the page HTML. Send those back and the selectors can be tuned. You can also set them yourself in `config.json` → `selectors`:

| selector | what it should point to |
|---|---|
| `refreshButton` | the Search / Show Buses button (CSS selector), instead of teaching it by clicking |
| `serviceRow` | one bus row in the results list |
| `openSeatLayoutButton` | the button inside the row that opens the seat layout |
| `availableSeat` | a free seat in the seat layout |
| `proceedButton` | the "Proceed and Confirm" button |

Other knobs:

- `serviceMatch`: a regex for the departure time, matching `20:00` / `8:00 PM` by default.
- `destinationMatch`: a regex for the destination.
- `pollSeconds`: how often to check, default 60 with ±20 % jitter. Please don't go much lower: it is a government site and fast polling may get you blocked.
- `autoHold: false`: alert only, no clicking.
- `autoProceedToPayment: false`: pick the seat and fill the form, but don't press Proceed.

## Tips

- Keep the UTC Pathik app open on your phone too. If a push arrives and you are away from the computer, try booking from the app directly.
- Cancellations often show up after the UTC cancellation-charge slabs change and on the day of travel, so keep it running until `stopAt`.
- `browser-profile/` stores the Chrome session (cookies). Delete it to start clean.

## Development

`npm test` runs an end-to-end test against `test/mock-site.js`, a small stand-in for the booking flow. The test covers:

- the bus list starts full;
- the session expires and you recover;
- a seat is cancelled and gets held on the payment page.
