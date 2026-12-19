# Gangplank: San Francisco Ferry

A mobile-first page for riders of Golden Gate Ferry (Larkspur, Sausalito, Tiburon, Angel Island) and San Francisco Bay Ferry (Vallejo, Richmond, Oakland & Alameda, Alameda Seaplane, Harbor Bay, South San Francisco and the Oakland Alameda water shuttle). For each sailing it answers: when is it scheduled, when will it actually go (estimated from the boat's live position), and which boat it is. Link straight to a route with `?route=larkspur`, `?route=sausalito`, `?route=vallejo` and so on. It shows:

- **Today's departures** from 511's GTFS feed, combined with 511 real-time predictions ("6 min late", "in 18 min"). You can switch routes and directions, and the page remembers your choice.
- **Live vessel positions** on a map, plus a list showing speed, heading and age of each fix. Golden Gate's boats come from AIS and are matched to sailings by the tracker. SF Bay Ferry reports its own (which boat, where, on which sailing), so nothing is inferred for them: through its own GTFS-Realtime feed at Swiftly when `SWIFTLY_API_KEY` is set (positions a few seconds old, with speed and course, including boats tied up on no sailing), and through 511's copy when it isn't or that feed fails. Where AIS has a newer position for a boat 511 has named, the board shows that position, with speed and heading; the sailing still comes from 511.
- **Golden Gate Ferry service alerts** from 511, plus the ferry alerts on Golden Gate's own [Service Alerts page](https://www.goldengate.org/service-alerts/), such as ticketing, parking and king tides. An alert both sources publish is shown once. Alerts that affect the route you're viewing are highlighted.
- **SF Bay marine alerts** from the National Weather Service for zones PZZ530 and PZZ531 (SF Bay north and south of the Bay Bridge); each route shows the advisories for the water it crosses. Advisories that fall outside sailing hours are shown muted. This includes Small Craft Advisories, Gale Warnings and Special Marine Warnings.

The page refreshes live data every minute while it's open, and alerts every 5 minutes.

```
public/index.html        the page (built from index.src.html + inlined Leaflet CSS)
functions/index.js       Cloud Function "api": /api/schedule, /live, /alerts, /marine, /vessels
functions/lib.js         parsers (GTFS, SIRI StopMonitoring, GTFS-RT alerts, NWS, MarineTraffic, AIS)
functions/test.js        offline tests: cd functions && npm test
```

## Keys

| Secret | Required | Where |
|---|---|---|
| `BAY511_KEY` | yes | Free, from https://511.org/open-data/token |
| `MARINETRAFFIC_KEY` | one of these two | Paid MarineTraffic (Kpler) AIS API. Uses **PS06 "Vessel Positions of a Static Fleet"**: create a fleet in your MarineTraffic account containing the GG ferries (Del Norte, Mendocino, Napa, Golden Gate, Marin, Sonoma, San Francisco, plus Liwa when it's in service) and tie the key to it. |
| `OPENWATERS_KEY` | | Free personal token from https://openwaters.io/account/ais/tokens (Open Waters AIS; its `/v0/stream` speaks the format of AISstream.io, which shuts down 31 Dec 2026). Used only when there is no MarineTraffic key. The stream is websocket-only, so a scheduled function (`aisListener`) stays connected for most of every 5 minutes from 5 AM to 10 PM Pacific and saves each GG ferry's latest fix to Firestore (`live/vessels`); `/api/vessels` reads that. |

MarineTraffic's own website gets its map data from private endpoints that you aren't allowed to call. PS06 is their supported route to the same positions.

## Deploy

Firebase Functions only allow requests to outside APIs (511, NOAA, MarineTraffic) on the **Blaze** plan. At this traffic level the cost should stay within the free quota.

```bash
npm i -g firebase-tools && firebase login
# put your project id in .firebaserc
cd functions && npm install && npm test && cd ..
firebase functions:secrets:set BAY511_KEY
firebase functions:secrets:set MARINETRAFFIC_KEY   # enter - if you don't have one
firebase functions:secrets:set OPENWATERS_KEY      # enter - if you don't have one
firebase functions:secrets:set SWIFTLY_API_KEY     # SF Bay Ferry's own feed (goswift.ly/api-key); enter - to use 511 for its boats
cp functions/.env.example functions/.env   # then set NWS_CONTACT to your email (NWS asks for a contact in the User-Agent)
firebase deploy
```

Then open `https://<project>.web.app` and add it to your home screen.

## Rate limits and caching

511 allows about 60 requests an hour per key. The function runs as a single instance (`maxInstances: 1`) with an in-memory cache, and the Hosting CDN caches responses too. That keeps usage to about 36 StopMonitoring calls (SF Bay Ferry every 2 minutes; Golden Gate, which publishes no predictions, every 10) and 12 alert calls per hour, however many times you reload. The GTFS timetable is downloaded at most once every 8 hours (`GTFS_MAX_AGE_H` in `index.js`): the zip is kept in Firestore (`cache/gtfs` for Golden Gate and `cache/gtfsSB` for SF Bay Ferry, split into parts under 1 MiB), and every function and instance shares that copy. If a 511 call fails, the function serves the last good copy, marked `stale`.

Golden Gate's Service Alerts page is fetched at most once an hour (`GG_PAGE_MAX_AGE_MIN` in `index.js`). The copy is kept in Firestore (`cache/ggAlertsPage`) and shared by every function and instance. The page's ferry alerts and its rider-alert bulletins (sailings replaced by buses) both come from that copy. If the site doesn't answer, the last copy is used.

Swiftly allows 180 requests per 15 minutes per key. The board asks for SF Bay Ferry's vehicle positions and trip updates (2 requests) at most once a minute, the page's own refresh rate, about 30 per 15 minutes. Two safeguards keep it under the limit:

- **Shared budget:** every request is counted in Firestore (`quota/swiftly`), across every function and instance, and the board stops at 150 per window. Past that, it uses 511 for SF Bay Ferry until the window turns.
- **Back-off:** after a failed call, the board waits 60 seconds before asking Swiftly again. After a 429, it waits for as long as Swiftly's `Retry-After` header says, or 5 minutes if it says nothing.

MarineTraffic bills in credits for each call. `VESSEL_TTL_SECONDS` (default 90) sets how often the function calls it.

## Check these on first deploy

I wrote these from the providers' docs. I couldn't call the live APIs from my sandbox, so they're untested against real responses:

1. **Operator ID.** Open `https://api.511.org/transit/gtfsoperators?api_key=KEY` and confirm Golden Gate Ferry is `GF`. If it isn't, change `GG_OPERATOR_ID` in `functions/.env`.
2. **`/api/schedule`** should list the Sausalito route with two directions.
3. **`/api/live`** returns `predictions` from StopMonitoring. If it's empty while boats are running, 511 may not publish real-time data for GF at that moment. The board then shows "Scheduled".
4. **`/api/vessels`** with MarineTraffic: check the field names in one raw response against `parseMarineTraffic` in `lib.js` (SPEED is in tenths of a knot). With AISstream, docked ferries only report every few minutes, so the list fills in over the first few refreshes. If another vessel shares a GG ferry name, put the real MMSIs in `GG_MMSIS`.

## Auto-deploy

`.github/workflows/deploy.yml` runs the tests on every push and pull request, and runs `firebase deploy` whenever `main` changes. Changes made anywhere, Claude Code on mobile included, go live once they're on `main`. You can also start a deploy by hand from the Actions tab with **Run workflow**.

The workflow logs in to Google Cloud without a stored key (Workload Identity Federation), so nothing secret sits in GitHub. One-time setup:

1. **Deploy account.** From a machine with `gcloud` and `gh` logged in, run `scripts/setup-github-deploy.sh`. It creates a `github-deploy` service account with the roles `firebase deploy` needs, and lets only workflow runs from this repo's `main` branch use it. It also sets the repo variables `GCP_WIF_PROVIDER` and `GCP_DEPLOY_SA`. Until those are set, the workflow only runs the tests.
2. **Settings.** In the repo, go to Settings > Secrets and variables > Actions > **Variables** and add any of the `functions/.env` settings you want to change from `.env.example`. They use the same names, e.g. `NWS_CONTACT` = your contact and `GATE_OVERRIDES` = `C>B`. The API keys stay in Secret Manager as before (`firebase functions:secrets:set`).

The project the workflow deploys to comes from `.firebaserc`.

## Boats under way and gate changes

Each boat under way on the selected route gets an **On the water now** card at the top of the board. It shows where the boat is, its estimated arrival and how late it is, ETAs at each stop on multi-stop runs, the gate it docks at, and its next run.

The timetable names a gate for each SF sailing, but gates close. The board decides which gate a sailing really uses from these sources, in order:

1. **The boat itself.** When it's tied up at SF, its AIS position is matched to the nearest gate in the GTFS feed. This needs the feed's gate stops to be at least 30 m apart.
2. **GG Ferry alerts.** These are checked for closures, e.g. "Gate C is closed ... ferries will depart from Gate B" (`gateNotices` in `lib.js`). If an alert closes a gate but names no replacement, the board shows the gate boats were most recently seen docked at, with a "?". The ferry alerts on goldengate.org count too. One saying all service from SF departs a single gate, like "12/8 ALL GGFERRY SERVICE FROM SF DEPARTS GATE B", closes the other SF gates in the timetable. The closure lasts as long as the alert does.
3. **`GATE_OVERRIDES`** in `functions/.env`, for closures that 511 doesn't publish: `C>B` means Gate C is closed and boats use B, and plain `C` means Gate C is closed with no set replacement. Add `until 2027-01-08` and a closure lifts itself after that day. Separate several with commas.

A changed gate is shown in orange, with the timetable's gate next to it.

### Which boat is on which sailing

511 doesn't say which boat runs a sailing, so `trackVessels` in `lib.js` works it out from AIS positions. It leans toward the timetable:

- A match that would make a boat more than 25 minutes late is rejected, and lateness counts against a match.
- The fleet has two kinds of boat ([fleet page](https://www.goldengate.org/ferry/history-research/fleet/)). The Spaulding-class monohulls (Marin, Sonoma, San Francisco) work Sausalito and Tiburon and rarely Larkspur, which the catamarans (Del Norte, Mendocino, Napa, Golden Gate) run. A Spaulding boat goes on a Larkspur sailing only with clear evidence: it's never given one just because it's waiting at a terminal or was last heard there.
- A boat is expected on the sailings of the block it's already running today. Failing that, it's expected on the sailings it usually runs. A different boat takes a sailing only with clear evidence, such as being seen leaving on it.

Each match is logged in Firestore, one document per service day: `sailings/{YYYYMMDD}` holds `runs` (trip → boat) and `blocks` (boat → block). Today's log is reloaded after a restart or deploy. The last 20 days of the same kind (weekdays, Saturdays or Sundays) give the boat that usually runs each sailing: the boat that ran it on at least half of those days, and on at least 2 of them. A scheduled function, `sailingRecorder`, runs the matching every 15 minutes from 5 AM to 10 PM Pacific, so the log fills in even when nobody has the board open. It skips any run when no sailing is under way, or due to leave or arrive within 15 minutes, such as evenings after the last boat. It adds no 511 requests, because it uses the shared timetable copy. The board and the recorder both write the log, and each save merges with what's stored, in a transaction.

SF Bay Ferry's own feed says which boat is on a sailing only while it's running. The board notes each one as it sees it, in Firestore (`sbSailings/{YYYYMMDD}`, apart from Golden Gate's log), so past SF Bay Ferry sailings show the boat that ran them. Swiftly is only asked while someone has the board open, so SF Bay Ferry sailings that run while nobody is looking aren't recorded.

## Page tests

`tests/page.test.js` loads the built board in a real browser at phone size, against a saved snapshot of the API (`tests/fixtures/`, taken 17 December 2026), with the clock frozen at that moment. Each test is a bug a rider found: past sailings name the boat that ran them; a finished leg of a loop isn't left "under way"; sailings from a closed gate show the replacement; gate notices don't touch the other operator's gates; no Golden Gate sailing shows early; nothing runs off a phone screen; a schedule from yesterday is fetched again; "Report a problem" fills in an email to hello@happypath.io. They run on every push, before a deploy:

```
NODE_PATH=$(npm root -g) node tests/page.test.js     # needs Playwright with Chromium
PAGE=/path/to/other/index.html node tests/page.test.js   # test another build
```

To catch a new kind of bug, add a test. If the snapshot doesn't show the bug, take a new one from the live `/api/*` endpoints, and update `meta.json` and any trip ids the tests name.

## Monitoring

`node scripts/monitor.js` checks the live board, and is run every hour during service:

- the schedule is today's;
- Golden Gate's own alerts page matches the board's alerts, and any gate closure an alert describes has a gate notice;
- boats: no sailing claimed twice, no implausible lateness, no early Golden Gate ETAs, no Spaulding-class boat on a Larkspur sailing, no docked boat left on a sailing long gone;
- the page loads on a phone-sized screen with no script errors and no text running off the screen.

It needs Playwright for the page check (`--no-browser` skips it), and exits 1 on any error.

## Editing the page

Edit `public/index.src.html`, then rebuild `public/index.html`, which inlines Leaflet's CSS from `scripts/leaflet.css`:

```bash
node scripts/build-html.js
```

Commit both files. CI fails if they're out of step.

Not affiliated with Golden Gate Ferry. Map tiles © OpenStreetMap contributors.
