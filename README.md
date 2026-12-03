# Gangplank: Golden Gate Ferry board

A mobile-first page for Golden Gate Ferry riders on the Larkspur, Sausalito and Tiburon runs to San Francisco (Angel Island too). For each sailing it answers: when is it scheduled, when will it actually go (estimated from the boat's live position), and which boat it is. Link straight to a route with `?route=larkspur`, `?route=sausalito` or `?route=tiburon`. It shows:

- **Today's departures** from 511's GTFS feed, combined with 511 real-time predictions ("6 min late", "in 18 min"). You can switch routes and directions, and the page remembers your choice.
- **Live vessel positions** on a map, plus a list showing speed, heading and age of each fix.
- **Golden Gate Ferry service alerts** from 511. Alerts that affect the route you're viewing are highlighted.
- **SF Bay marine alerts** from the National Weather Service for zone PZZ530 (SF Bay north of the Bay Bridge, where every Golden Gate ferry sails). Advisories that fall outside sailing hours are shown muted. This includes Small Craft Advisories, Gale Warnings and Special Marine Warnings.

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
| `AISSTREAM_KEY` | | Free, from https://aisstream.io. Used only when there is no MarineTraffic key. AISstream is websocket-only, so a scheduled function (`aisListener`) stays connected for most of every 5 minutes from 5 AM to 10 PM Pacific and saves each GG ferry's latest fix to Firestore (`live/vessels`); `/api/vessels` reads that. |

MarineTraffic's own website gets its map data from private endpoints that you aren't allowed to call. PS06 is their supported route to the same positions.

## Deploy

Firebase Functions only allow requests to outside APIs (511, NOAA, MarineTraffic) on the **Blaze** plan. At this traffic level the cost should stay within the free quota.

```bash
npm i -g firebase-tools && firebase login
# put your project id in .firebaserc
cd functions && npm install && npm test && cd ..
firebase functions:secrets:set BAY511_KEY
firebase functions:secrets:set MARINETRAFFIC_KEY   # enter - if you don't have one
firebase functions:secrets:set AISSTREAM_KEY       # enter - if you don't have one
cp functions/.env.example functions/.env   # then set NWS_CONTACT to your email (NWS asks for a contact in the User-Agent)
firebase deploy
```

Then open `https://<project>.web.app` and add it to your home screen.

## Rate limits and caching

511 allows about 60 requests an hour per key. The function runs as a single instance (`maxInstances: 1`) with an in-memory cache, and the Hosting CDN caches responses too. That keeps usage to about 30 StopMonitoring calls, 12 alert calls and one GTFS download per hour, however many times you reload. If a 511 call fails, the function serves the last good copy, marked `stale`.

MarineTraffic bills in credits for each call. `VESSEL_TTL_SECONDS` (default 90) sets how often the function calls it.

## Check these on first deploy

I wrote these from the providers' docs. I couldn't call the live APIs from my sandbox, so they're untested against real responses:

1. **Operator ID.** Open `https://api.511.org/transit/gtfsoperators?api_key=KEY` and confirm Golden Gate Ferry is `GF`. If it isn't, change `GG_OPERATOR_ID` in `functions/.env`.
2. **`/api/schedule`** should list the Sausalito route with two directions.
3. **`/api/live`** returns `predictions` from StopMonitoring. If it's empty while boats are running, 511 may not publish real-time data for GF at that moment. The board then shows "Scheduled".
4. **`/api/vessels`** with MarineTraffic: check the field names in one raw response against `parseMarineTraffic` in `lib.js` (SPEED is in tenths of a knot). With AISstream, docked ferries only report every few minutes, so the list fills in over the first few refreshes. If another vessel shares a GG ferry name, put the real MMSIs in `GG_MMSIS`.

## Auto-deploy

`.github/workflows/deploy.yml` runs the tests and then `firebase deploy` on every push to `main`. You can also run it by hand from the Actions tab. One-time setup:

1. **Service account.** In the Google Cloud console for your Firebase project, go to IAM & Admin > Service Accounts and create one, e.g. `github-deploy`. Give it these roles: Firebase Admin, Cloud Functions Admin, Service Account User, Secret Manager Admin, Cloud Scheduler Admin and Artifact Registry Administrator. Then open it, go to Keys > Add key > JSON, and download the key.
2. **GitHub secret.** In the repo, go to Settings > Secrets and variables > Actions > New repository secret. Name it `FIREBASE_SERVICE_ACCOUNT` and paste the whole JSON key in as the value. Then delete the downloaded file.
3. **Settings.** On the same page, under the **Variables** tab, add any of the `functions/.env` settings you want to change from `.env.example`. They use the same names, e.g. `GATE_OVERRIDES` = `C>B` and `NWS_CONTACT` = your contact. The API keys stay in Secret Manager as before (`firebase functions:secrets:set`).

The project the workflow deploys to comes from `.firebaserc`.

## Boats under way and gate changes

Each boat under way on the selected route gets an **On the water now** card at the top of the board. It shows where the boat is, its estimated arrival and how late it is, ETAs at each stop on multi-stop runs, the gate it docks at, and its next run.

The timetable names a gate for each SF sailing, but gates close. The board decides which gate a sailing really uses from these sources, in order:

1. **The boat itself.** When it's tied up at SF, its AIS position is matched to the nearest gate in the GTFS feed. This needs the feed's gate stops to be at least 30 m apart.
2. **GG Ferry alerts.** These are checked for closures, e.g. "Gate C is closed ... ferries will depart from Gate B" (`gateNotices` in `lib.js`). If an alert closes a gate but names no replacement, the board shows the gate boats were most recently seen docked at, with a "?".
3. **`GATE_OVERRIDES`** in `functions/.env`, for closures that 511 doesn't publish: `C>B` means Gate C is closed and boats use B, and plain `C` means Gate C is closed with no set replacement. Separate several with commas.

A changed gate is shown in orange, with the timetable's gate next to it.

## Editing the page

Edit `public/index.src.html`, then rebuild `public/index.html`. The build inlines Leaflet's CSS:

```bash
npx clean-css-cli -o /tmp/l.css node_modules/leaflet/dist/leaflet.css  # or any copy of leaflet.css 1.9.4
python3 -c "s=open('public/index.src.html').read();open('public/index.html','w').write(s.replace('/*LEAFLET_CSS*/',open('/tmp/l.css').read()))"
```

Or edit `public/index.html` directly and ignore the .src file.

Not affiliated with Golden Gate Ferry. Map tiles © OpenStreetMap contributors.
