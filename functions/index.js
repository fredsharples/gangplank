// Firebase Cloud Function that backs the ferry board: Golden Gate Ferry and San Francisco Bay Ferry.
// Routes (all GET, served under /api/** via the Hosting rewrite in firebase.json):
//   /api/schedule  today's timetable for every route of both operators (511 GTFS)
//   /api/live      real-time departure predictions (511 StopMonitoring; SF Bay Ferry publishes them)
//   /api/alerts    service alerts (511 servicealerts, plus Golden Gate's own page)
//   /api/marine    NWS marine alerts for SF Bay zones (small craft advisories etc.)
//   /api/vessels   live boats: Golden Gate's from AIS (MarineTraffic API, or Open Waters AIS as
//                  fallback), SF Bay Ferry's as it reports them itself through 511
const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { defineSecret, defineString } = require("firebase-functions/params");
const L = require("./lib");

initializeApp();
// One document holds the AIS listener's state: { known: {mmsi: name}, fixes: {mmsi: fix}, updatedAt }.
const vesselDoc = () => getFirestore().doc("live/vessels");

const BAY511_KEY = defineSecret("BAY511_KEY");
const MARINETRAFFIC_KEY = defineSecret("MARINETRAFFIC_KEY"); // set to "-" if you don't have one
const OPENWATERS_KEY = defineSecret("OPENWATERS_KEY"); // Open Waters AIS token; set to "-" if you don't have one
// SF Bay Ferry's own real-time feed (GTFS-Realtime through Swiftly). Set to "-" to use 511 for its boats.
const SWIFTLY_KEY = defineSecret("SWIFTLY_API_KEY");
const SWIFTLY_AGENCY = defineString("SWIFTLY_AGENCY", { default: "sfbay-ferry" });
const OPERATOR = defineString("GG_OPERATOR_ID", { default: "GF" }); // 511 operator id for Golden Gate Ferry
// A second operator shown on the same board, with boats and predictions from 511. Empty = none.
const OPERATOR2 = defineString("SB_OPERATOR_ID", { default: "SB" }); // San Francisco Bay Ferry
const MARINE_ZONES = defineString("MARINE_ZONES", { default: "PZZ530,PZZ531" }); // SF Bay north and south of the Bay Bridge
const EXTRA_MMSIS = defineString("GG_MMSIS", { default: "" }); // optional comma list to pin vessels
const VESSEL_TTL = defineString("VESSEL_TTL_SECONDS", { default: "90" });
// Gate closures to apply whatever the alerts say, e.g. "C>B": Gate C is closed and boats use B.
const GATE_OVERRIDES = defineString("GATE_OVERRIDES", { default: "" });
// Stretches 511 files inside passenger trips that carry no riders (see parseEmptyHops in lib.js).
const EMPTY_HOPS = defineString("EMPTY_HOPS", { default: "Tiburon>Larkspur,Larkspur>Tiburon" });
const CONTACT = defineString("NWS_CONTACT", { default: "ggferry-board (contact: you@example.com)" });

const keyOf = (s) => {
  const v = (s.value() || "").trim();
  return v && v !== "-" ? v : null;
};

// ---- tiny cache: one instance (maxInstances: 1) so this also enforces 511's 60 req/hour limit ----
const cache = new Map();
async function cached(name, ttlSec, fn) {
  const hit = cache.get(name);
  const now = Date.now();
  if (hit && hit.value && now - hit.at < ttlSec * 1000) return { ...hit.value, cachedAt: new Date(hit.at).toISOString() };
  if (hit && hit.pending) return hit.pending;
  const pending = (async () => {
    try {
      const value = await fn();
      cache.set(name, { at: Date.now(), value });
      return { ...value, cachedAt: new Date().toISOString() };
    } catch (err) {
      console.error(name, err);
      if (hit && hit.value) {
        cache.set(name, hit); // keep stale copy
        return { ...hit.value, cachedAt: new Date(hit.at).toISOString(), stale: true, error: String(err.message || err) };
      }
      cache.delete(name);
      throw err;
    }
  })();
  cache.set(name, { ...(hit || {}), pending });
  return pending;
}

async function get(url, opts = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeout || 20000) });
  if (!res.ok) throw new Error(`${new URL(url).host} ${res.status}`);
  return res;
}
const u511 = (path, params) =>
  `https://api.511.org/transit/${path}?` + new URLSearchParams({ api_key: keyOf(BAY511_KEY) || "", ...params });

// ---- handlers ----

const gtfs = {}; // operator id -> { data, at, pending }
const blockMemory = new Map(); // mmsi -> GTFS block, so docked boats keep the trip chain they were on
const tripsRun = new Map(); // tripId -> { mmsi, name, at }: the boat seen sailing each trip today
const gatesSeen = {}; // terminal -> { gate: ISO time a GG boat was last seen tied up there } (this instance's memory)

// ---- sailing log: which boat ran each sailing, one Firestore doc per service day ----
// sailings/{YYYYMMDD} = { runs: { tripId: { mmsi, name, key, block, at } }, blocks: { mmsi: block }, updatedAt }.
// Today's restores tripsRun and blockMemory after a restart or deploy; the last few weeks' give the
// boat that usually runs each sailing.
const USUAL_DAYS = 20; // same-kind days to learn from: 4 weeks of weekdays, 20 weekends
const sailingLog = { date: null, since: 0, runs: {}, saved: "", savedAt: 0, usual: new Map(), pending: null };
const logDoc = (date) => getFirestore().doc(`sailings/${date}`);
async function openSailingLog(date) {
  if (sailingLog.date === date) return;
  sailingLog.pending ||= (async () => {
    const [today, ...past] = await getFirestore().getAll(...[date, ...L.sameKindDates(date, USUAL_DAYS)].map(logDoc));
    const d = today.exists ? today.data() : {};
    // A new service day: boats don't keep yesterday's blocks (they're reassigned overnight).
    if (sailingLog.date) blockMemory.clear();
    sailingLog.runs = d.runs || {};
    sailingLog.saved = JSON.stringify({ runs: sailingLog.runs, blocks: d.blocks || {} });
    for (const [id, r] of Object.entries(sailingLog.runs)) {
      if (!tripsRun.has(id) && r.mmsi && r.at) tripsRun.set(id, { mmsi: r.mmsi, name: r.name, at: Date.parse(r.at), key: r.key, block: r.block });
    }
    for (const [mmsi, b] of Object.entries(d.blocks || {})) if (!blockMemory.has(mmsi)) blockMemory.set(mmsi, b);
    sailingLog.usual = L.usualBoats(past.filter((x) => x.exists).map((x) => x.data()));
    sailingLog.date = date;
    sailingLog.since = Date.now();
  })().finally(() => { sailingLog.pending = null; });
  await sailingLog.pending;
}
// SF Bay Ferry's runs: sbSailings/{YYYYMMDD} = { runs: { tripId: { name, at } } }. Kept apart from
// Golden Gate's log (which learns GG's usual boats and is rewritten whole on each save), and merged
// on write. Its feed says which boat is on a sailing only while it runs; this keeps it afterwards.
const sbLog = { date: null, runs: {}, dirty: false, savedAt: 0, pending: null };
const sbLogDoc = (date) => getFirestore().doc(`sbSailings/${date}`);
async function noteSbLog(date, boats) {
  if (sbLog.date !== date) {
    sbLog.pending ||= (async () => {
      const d = await sbLogDoc(date).get();
      sbLog.runs = (d.exists && d.data().runs) || {};
      sbLog.date = date;
      sbLog.dirty = false;
    })().finally(() => { sbLog.pending = null; });
    await sbLog.pending;
  }
  if (L.noteSbRuns(sbLog.runs, boats)) sbLog.dirty = true;
  if (!sbLog.dirty || Date.now() - sbLog.savedAt < 60000) return;
  sbLog.savedAt = Date.now();
  sbLog.dirty = false;
  await sbLogDoc(date).set({ runs: sbLog.runs, updatedAt: new Date().toISOString() }, { merge: true });
}

async function saveSailingLog() {
  // Not runs from the day before, still in memory just after the service day rolls over.
  const ran = new Map([...tripsRun].filter(([id, r]) => r.at >= sailingLog.since || id in sailingLog.runs));
  const before = sailingLog.runs;
  sailingLog.runs = L.logRuns(before, ran);
  const dropped = Object.fromEntries(Object.entries(before).filter(([id]) => !(id in sailingLog.runs)));
  const blocks = Object.fromEntries(blockMemory);
  const body = JSON.stringify({ runs: sailingLog.runs, blocks });
  if (body === sailingLog.saved || Date.now() - sailingLog.savedAt < 60000) return;
  sailingLog.savedAt = Date.now();
  // The recorder and the board's function both write the log: merge with what's stored.
  const ref = logDoc(sailingLog.date);
  const merged = await getFirestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const d = snap.exists ? snap.data() : {};
    const runs = L.mergeLogs(d.runs || {}, sailingLog.runs, dropped);
    tx.set(ref, { runs, blocks: { ...(d.blocks || {}), ...blocks }, updatedAt: new Date().toISOString() });
    return runs;
  });
  // Take in what the other writer saw.
  for (const [id, r] of Object.entries(merged)) {
    if (!tripsRun.has(id) && Date.now() - Date.parse(r.at) < L.RAN_KEEP_MIN * 60000) tripsRun.set(id, { mmsi: r.mmsi, name: r.name, at: Date.parse(r.at), key: r.key, block: r.block });
  }
  sailingLog.runs = merged;
  sailingLog.saved = JSON.stringify({ runs: merged, blocks });
}

// The timetable zip, kept in Firestore (in parts: a document holds at most 1 MiB) so every function
// and instance shares one copy, and 511 is asked for it only every GTFS_MAX_AGE_H hours.
const GTFS_MAX_AGE_H = 8;
const GTFS_PART = 900 * 1024;
async function fetchGtfs(op) {
  // The first operator's copy keeps the names it has always had.
  const base = op === OPERATOR.value() ? "cache/gtfs" : `cache/gtfs${op}`;
  const gtfsDoc = (k) => getFirestore().doc(k == null ? base : `${base}_${k}`);
  try {
    const head = await gtfsDoc().get();
    const at = head.exists ? Date.parse(head.get("at")) : 0;
    if (Date.now() - at < GTFS_MAX_AGE_H * 3600 * 1000) {
      const parts = await getFirestore().getAll(...Array.from({ length: head.get("parts") }, (_, k) => gtfsDoc(k)));
      return { data: L.loadGtfsZip(Buffer.concat(parts.map((p) => Buffer.from(p.get("data"))))), at };
    }
  } catch (err) { console.error("gtfs cache read", err); }
  const res = await get(u511("datafeeds", { operator_id: op }), { timeout: 45000 });
  const buf = Buffer.from(await res.arrayBuffer());
  const data = L.loadGtfsZip(buf), at = Date.now();
  try {
    const n = Math.ceil(buf.length / GTFS_PART);
    for (let k = 0; k < n; k++) await gtfsDoc(k).set({ data: buf.subarray(k * GTFS_PART, (k + 1) * GTFS_PART) });
    await gtfsDoc().set({ at: new Date(at).toISOString(), parts: n, bytes: buf.length });
  } catch (err) { console.error("gtfs cache write", err); }
  return { data, at };
}

// One operator's parsed feed, kept until it's GTFS_MAX_AGE_H old.
async function feed(op) {
  const f = (gtfs[op] ||= { data: null, at: 0, pending: null });
  if (!(f.data && Date.now() - f.at < GTFS_MAX_AGE_H * 3600 * 1000)) {
    try {
      f.pending ||= fetchGtfs(op);
      ({ data: f.data, at: f.at } = await f.pending);
    } catch (err) {
      console.error("gtfs", op, err);
      if (!f.data) throw err;
    } finally {
      f.pending = null;
    }
  }
  return f;
}
// Each operator's timetable (today, with tomorrow inside) built from its feed on each call, so
// midnight rolls over cleanly. The second operator is left out if its feed can't be had.
// -> { gf, sb } each { op, g, sched, at } (sb null when off or failed)
async function schedules() {
  const build = async (op, opts) => {
    const f = await feed(op);
    const sched = L.buildSchedule(f.data, new Date(), opts);
    // Tomorrow too, so the board can lead with it once today's last boat has gone.
    sched.tomorrow = L.buildSchedule(f.data, new Date(Date.now() + 24 * 3600 * 1000), opts);
    for (const s of [sched, sched.tomorrow]) for (const r of s.routes) r.marineZones = L.marineZonesFor(r, s.terminals);
    return { op, g: f.data, sched, at: f.at };
  };
  const op2 = OPERATOR2.value().trim();
  const [gf, sb] = await Promise.all([
    build(OPERATOR.value(), { emptyHops: L.parseEmptyHops(EMPTY_HOPS.value()) }),
    op2 ? build(op2, { through: true }).catch((err) => { console.error("schedule", op2, err); return null; }) : null,
  ]);
  return { gf, sb };
}
const routeTerminals = (sched) => sched.routes.map((x) => ({ id: x.id, terminals: [...new Set(x.directions.flatMap((d) => [d.from, d.to]))] }));

// ---- Swiftly's limit: 180 requests per 15 min per key ----
// Every request is counted in Firestore (quota/swiftly), shared by every function and instance, and
// the board stops at SWIFTLY_BUDGET, falling back to 511 until the window turns. After a failure
// this instance waits SWIFTLY_FAIL_PAUSE_S (a 429: its Retry-After, or SWIFTLY_429_PAUSE_S).
const SWIFTLY_BUDGET = 150, SWIFTLY_WINDOW_MS = 15 * 60000;
const SWIFTLY_FAIL_PAUSE_S = 60, SWIFTLY_429_PAUSE_S = 300;
const swiftlyPause = { until: 0 };
async function swiftlyBudget(n) {
  const ref = getFirestore().doc("quota/swiftly");
  try {
    return await getFirestore().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const r = L.budgetStep(snap.exists ? snap.data() : null, Date.now(), n, SWIFTLY_BUDGET, SWIFTLY_WINDOW_MS);
      if (r.ok) tx.set(ref, r.next);
      return r.ok;
    });
  } catch (err) {
    console.error("swiftlyBudget", err);
    return false; // can't count: don't risk it, use 511
  }
}

const handlers = {
  async schedule() {
    const { gf, sb } = await schedules();
    return { ...L.combineSchedules([gf.sched, sb?.sched]), feedFetchedAt: new Date(gf.at).toISOString() };
  },

  // Golden Gate publishes no predictions through 511 (asked rarely, in case it starts); SF Bay
  // Ferry's carry its boats too. 511 allows 60 requests an hour: 30 + 6 here, 12 for alerts.
  async live() {
    const one = (name, ttl, op) => cached(name, ttl, async () => {
      const res = await get(u511("StopMonitoring", { agency: op, format: "json" }));
      return { predictions: L.parseStopMonitoring(L.parseJson511(await res.text())) };
    }).catch((err) => ({ predictions: [], stale: true, error: String(err.message || err) }));
    const op2 = OPERATOR2.value().trim();
    // The second operator's own feed when we have a key for it (two requests each 60 s, against
    // Swiftly's 180 per 15 min); 511's copy of it when we don't, or when that fails or comes back empty.
    const sw = keyOf(SWIFTLY_KEY), agency = SWIFTLY_AGENCY.value().trim();
    const own = async () => {
      if (!op2 || !sw || !agency) return null;
      if (Date.now() < swiftlyPause.until) return null; // backing off after a failure: 511 meanwhile
      try {
        const r = await cached("liveSwiftly", 60, async () => {
          const g = (await feed(op2)).data;
          // Two requests, counted against the budget all instances share; over it, 511 instead.
          if (!(await swiftlyBudget(2))) throw new Error("Swiftly: request budget for this 15 min used up");
          const [vp, tu] = await Promise.all(["gtfs-rt-vehicle-positions", "gtfs-rt-trip-updates"].map(async (e) => {
            const res = await fetch(`https://api.goswift.ly/real-time/${encodeURIComponent(agency)}/${e}?format=json`, { headers: { Authorization: sw }, signal: AbortSignal.timeout(20000) });
            if (res.status === 429) {
              const wait = Number(res.headers.get("retry-after"));
              swiftlyPause.until = Date.now() + (Number.isFinite(wait) && wait > 0 ? wait * 1000 : SWIFTLY_429_PAUSE_S * 1000);
            }
            if (!res.ok) throw new Error(`api.goswift.ly ${res.status}`);
            return res.json();
          }));
          const out = L.swiftlyPredictions(vp, tu, g);
          if (!out.predictions.length && !out.idle.length) throw new Error("Swiftly: empty feed");
          return { ...out, feed: "Swiftly" };
        });
        return r.stale ? null : r;
      } catch (err) {
        console.error("live: Swiftly", err);
        // Don't let every page load retry at once: wait before asking Swiftly again.
        swiftlyPause.until = Math.max(swiftlyPause.until, Date.now() + SWIFTLY_FAIL_PAUSE_S * 1000);
        return null;
      }
    };
    const [a, b] = await Promise.all([one("live", 600, OPERATOR.value()), own().then((r) => r || (op2 ? one(`live${op2}`, 120, op2) : null))]);
    const stale = b ? b.stale : a.stale; // the feed that has predictions decides whether to retry
    return { predictions: [...a.predictions, ...(b?.predictions || [])], ...(b?.idle ? { idle: b.idle } : {}), ...(b ? { feed: b.feed || "511" } : {}), cachedAt: (b || a).cachedAt, ...(stale ? { stale } : {}) };
  },

  async alerts() {
    const one = alerts511;
    const op2 = OPERATOR2.value().trim();
    const [r, r2] = await Promise.all([one("alerts", OPERATOR.value()),
      op2 ? one(`alerts${op2}`, op2).catch((err) => { console.error("alerts", op2, err); return null; }) : null]);
    // Golden Gate's own ferry alerts too: it posts some (ticketing, parking, king tides) only there.
    let gg = [], gates = [];
    try {
      const { gf } = await schedules();
      gates = gf.sched.gates || [];
      gg = L.parseGgFerryAlerts((await ggAlertsPage()).html, routeTerminals(gf.sched)).map((a) => ({ ...a, operator: OPERATOR.value() }));
    } catch (err) { console.error("alerts: goldengate.org", err); }
    const alerts = L.mergeAlerts(r.alerts, gg);
    return { ...r, alerts: [...alerts, ...(r2?.alerts || [])], gateNotices: [...L.parseGateOverrides(GATE_OVERRIDES.value()), ...L.gateNotices(alerts, gates)].map((n) => ({ ...n, operator: OPERATOR.value() })) /* Golden Gate's gates only */, buses: await busSailings(), changes: sailingChanges };
  },

  async marine() {
    return cached("marine", 300, async () => {
      const zones = MARINE_ZONES.value();
      const res = await get(`https://api.weather.gov/alerts/active?zone=${encodeURIComponent(zones)}`, {
        headers: { "User-Agent": CONTACT.value(), Accept: "application/geo+json" },
      });
      return { zones: zones.split(","), alerts: L.parseNwsAlerts(await res.json()) };
    });
  },

  // sb: false leaves out the second operator's boats (the sailing recorder, which only logs AIS runs).
  async vessels({ sb: withSb = true } = {}) {
    const mt = keyOf(MARINETRAFFIC_KEY), ais = keyOf(OPENWATERS_KEY);
    // Raw fixes are cached (MarineTraffic bills per call; AIS fixes come from Firestore);
    // matching to trips runs on every request so estimates use the current minute.
    const { sbFixes = [], ...raw } = await cached("vesselFixes", mt ? Number(VESSEL_TTL.value()) || 90 : 30, async () => {
      const extra = EXTRA_MMSIS.value().split(",").map((s) => s.trim()).filter(Boolean);
      if (mt) return { provider: "MarineTraffic", vessels: await marineTraffic(mt, extra) };
      if (ais) return { provider: AIS_PROVIDER, ...(await storedAisFixes()) };
      return { provider: null, vessels: [], note: "Set MARINETRAFFIC_KEY or OPENWATERS_KEY to show vessels." };
    });
    // AIS boats are Golden Gate's and are matched against its timetable only.
    let sched = null, parts = null;
    try { parts = await schedules(); sched = parts.gf.sched; } catch (err) { console.error("vessels: schedule", err); }
    const g = parts?.gf.g;
    let logOpen = false;
    if (sched) {
      try { await openSailingLog(sched.serviceDate); logOpen = true; } catch (err) { console.error("vessels: sailing log", err); }
    }
    const usualIds = {}; // tripId -> MMSI of the boat that usually runs it
    const vessels = sched && g
      ? L.trackVessels(g, sched, raw.vessels, new Date(), blockMemory, tripsRun, new Set([...Object.keys((await busSailings())[sched.serviceDate] || {}).map((k) => k.split("|")[0]), ...cancelledToday(sched.serviceDate)]),
        logOpen ? sailingLog.usual : new Map(), usualIds)
      : L.trackVessels({ stops: [], shapes: [] }, { routes: [] }, raw.vessels); // still filters to live boats
    if (logOpen) await saveSailingLog().catch((err) => console.error("vessels: save sailing log", err));
    for (const v of vessels) if (v.atGate) (gatesSeen[v.nearest.terminal] ||= {})[v.atGate] = v.time;
    // Which boat ran each of today's sailings: the day's log (tripsRun forgets a run after
    // RAN_KEEP_MIN, which turned the morning's sailings into "no live data" by mid-afternoon), plus
    // anything matched since it was saved.
    const ran = {
      ...Object.fromEntries(Object.entries(logOpen ? sailingLog.runs : {}).map(([id, r]) => [id, r.name ? L.fleetName(r.name) : r.mmsi])),
      ...Object.fromEntries([...tripsRun].map(([id, r]) => [id, r.name ? L.fleetName(r.name) : r.mmsi])),
    };
    // Without the timetable (e.g. the first request after a cold start, if the feed failed) boats
    // can't be matched to sailings: say so, so the page retries and nothing caches this answer.
    const degraded = !(sched && g);
    for (const v of vessels) v.operator = OPERATOR.value();
    // The second operator's boats, as it reports them (which boat, where, on which sailing).
    let also = null;
    if (withSb && parts?.sb) {
      try {
        const live = await handlers.live();
        const boats = L.siriVessels(live.predictions, parts.sb.sched, parts.sb.g, new Date(), sbFixes, live.idle || [], OPERATOR2.value());
        vessels.push(...boats);
        also = live.feed || "511";
        await noteSbLog(parts.sb.sched.serviceDate, boats).catch((err) => console.error("vessels: SF Bay Ferry runs", err));
        for (const [id, r] of Object.entries(sbLog.date === parts.sb.sched.serviceDate ? sbLog.runs : {})) ran[id] ||= r.name;
        await learnSbFleet(boats.map((v) => v.name)).catch((err) => console.error("vessels: fleet names", err));
      } catch (err) { console.error("vessels: 511 boats", err); }
    }
    // The usual boat by name (names from boats heard today and the day's log), for sailings the board
    // has no boat for yet: shown as "usually SONOMA", a guess.
    const nameOf = new Map([...Object.values(logOpen ? sailingLog.runs : {}).map((r) => [r.mmsi, r.name]), ...raw.vessels.map((v) => [v.mmsi, v.name])]);
    const usual = Object.fromEntries(Object.entries(usualIds).map(([id, m]) => [id, nameOf.get(m) && L.fleetName(nameOf.get(m))]).filter(([, n]) => n));
    return { ...raw, ...(also ? { also } : {}), vessels, gatesSeen, tripsRun: ran, usual, liveWithinMin: L.LIVE_MAX_AGE_MIN, ...(degraded ? { degraded } : {}) };
  },
};

// Sailings Golden Gate has replaced with buses, read from the rider alerts linked on its Service
// Alerts page (511 doesn't publish them). -> { [serviceDate]: { tripId: { from, to, dep, pickup, maxMin, url } } }
// for today and tomorrow. Any failure leaves the timetable as it is: we never guess a bus.
const GG_ALERTS_PAGE = "https://www.goldengate.org/service-alerts/";
const WEB_HEADERS = { "User-Agent": "gangplank-board (+https://gangplank.io)" };
// The Service Alerts page, fetched at most once an hour and shared through Firestore by every
// function and instance (the board's and the sailing recorder's). -> { html, at }
const GG_PAGE_MAX_AGE_MIN = 60;
const ggPageDoc = () => getFirestore().doc("cache/ggAlertsPage");
function ggAlertsPage() {
  return cached("ggAlertsPage", GG_PAGE_MAX_AGE_MIN * 60, async () => {
    let stored = null;
    try {
      const d = await ggPageDoc().get();
      if (d.exists) stored = d.data();
      if (stored && Date.now() - Date.parse(stored.at) < GG_PAGE_MAX_AGE_MIN * 60000) return stored;
    } catch (err) { console.error("ggAlertsPage: cache read", err); }
    try {
      const html = await (await get(GG_ALERTS_PAGE, { headers: WEB_HEADERS, timeout: 15000 })).text();
      const page = { html, at: new Date().toISOString() };
      await ggPageDoc().set(page).catch((err) => console.error("ggAlertsPage: cache write", err));
      return page;
    } catch (err) {
      if (stored) return stored; // the last copy, until the site answers again
      throw err;
    }
  });
}
// Cancelled and retimed sailings from the same bulletins, by service day (set by busSailings).
let sailingChanges = {};
const cancelledToday = (ymd) => Object.entries(sailingChanges[ymd] || {}).filter(([, c]) => c.mode === "cancelled").map(([k]) => k.split("|")[0]);
// An operator's 511 service alerts, cached 10 minutes (the board's alerts and busSailings share them).
const alerts511 = (name, op) => cached(name, 600, async () => {
  const res = await get(u511("servicealerts", { agency: op, format: "json" }));
  return { alerts: L.parseServiceAlerts(L.parseJson511(await res.text())).map((a) => ({ ...a, operator: op })) };
});
async function busSailings() {
  try {
    const sched = (await schedules()).gf.sched;
    const names = [...new Set(sched.routes.flatMap((r) => r.directions.flatMap((d) => [d.from, d.to])))];
    const page = await ggAlertsPage();
    const key = `bulletins ${page.at}`; // read the bulletins again whenever the page is fetched again
    for (const k of cache.keys()) if (k.startsWith("bulletins ") && k !== key) cache.delete(k);
    const { bulletins } = await cached(key, GG_PAGE_MAX_AGE_MIN * 60, async () => {
      // The page's own rider alerts first, so a bulletin for the same day (with bus pickup spots) wins.
      const out = L.pageRiderAlerts(page.html, names, GG_ALERTS_PAGE).filter((b) => b.sailings.some((s) => s.mode !== "ferry" || s.leaves != null || s.arr != null));
      const texts = [];
      // Bulletins seen before as well as those on the page now (see rememberBulletins).
      const memDoc = getFirestore().doc("cache/ggBulletins");
      let mem = {};
      try { const d = await memDoc.get(); if (d.exists) mem = d.data().urls || {}; } catch (err) { console.error("bulletins: memory read", err); }
      const { remembered, urls } = L.rememberBulletins(mem, L.bulletinLinks(page.html));
      await memDoc.set({ urls: remembered }).catch((err) => console.error("bulletins: memory write", err));
      for (const url of urls) {
        try {
          const html = await (await get(url, { headers: WEB_HEADERS, timeout: 15000 })).text();
          const b = L.parseBusBulletin(html, names);
          if (b && b.sailings.some((s) => s.mode !== "ferry" || s.leaves != null || s.arr != null)) out.push({ ...b, url });
          texts.push({ header: "", description: L.htmlLines(L.inlineFree(html)).join("\n"), url, src: "bulletin" });
        } catch (err) { console.error("bulletin", url, err); }
      }
      // Golden Gate's 511 alerts say some of it in words ("The Larkspur route will be replaced by bus
      // until 12:35 PM") when its bulletin is gone from the page. Read first, so a bulletin wins.
      let gg511 = [];
      try { gg511 = (await alerts511("alerts", OPERATOR.value())).alerts; } catch (err) { console.error("busSailings: 511 alerts", err); }
      out.unshift(...L.routeBusUntil(gg511, names));
      // Whole routes cancelled for a day: from the bulletins' own words, else the page's headlines.
      out.push(...L.routeCancellations([...texts, ...L.parseGgFerryAlerts(page.html, routeTerminals(sched))], names));
      return { bulletins: out };
    });
    const days = [sched, sched.tomorrow].map((s) => [s.serviceDate, L.bulletinChanges(s, bulletins)]);
    sailingChanges = Object.fromEntries(days.map(([ymd, c]) => [ymd, c.changes]));
    return Object.fromEntries(days.map(([ymd, c]) => [ymd, c.buses]));
  } catch (err) {
    console.error("busSailings", err);
    return {};
  }
}

// MarineTraffic "Vessel Positions of a Static Fleet" (PS06). Add the GG ferries to a fleet in
// your MarineTraffic account; the API key is tied to that fleet. Falls back to per-vessel PS07
// calls when GG_MMSIS is set and the fleet call returns nothing.
async function marineTraffic(key, extra) {
  const base = "https://services.marinetraffic.com/api";
  const res = await get(`${base}/exportvessels/v:8/${key}/timespan:20/msgtype:extended/protocol:jsono`);
  let rows = await res.json();
  if (rows && rows.errors) throw new Error(`MarineTraffic: ${JSON.stringify(rows.errors)}`);
  let vessels = L.parseMarineTraffic(rows);
  if (!vessels.length && extra.length) {
    const each = await Promise.all(extra.map((m) =>
      get(`${base}/exportvessel/v:5/${key}/timespan:20/mmsi:${m}/protocol:jsono`).then((r) => r.json()).catch(() => [])));
    vessels = L.parseMarineTraffic(each.flat());
  }
  return vessels;
}

// Open Waters AIS (openwaters.io) replaces AISstream.io, which shuts down on 31 December 2026.
// Its /v0/stream speaks AISstream's wire format. Today its Bay data comes from AISHub, whose
// terms allow a credited display: AIS_PROVIDER is that credit, shown in the page footer.
const AIS_URL = "wss://ais.openwaters.io/v0/stream";
const AIS_SNAPSHOT_URL = "https://ais.openwaters.io/v1/vessels";
const AIS_PROVIDER = "Open Waters AIS (AISHub)";
const AIS_UA = "ggferry-board/1.0 (https://ggferry-board-ob8c.web.app)"; // Open Waters requires one
// The stream is websocket-only and wants a long-lived connection, which an HTTP function
// can't hold between requests. So the scheduled aisListener below stays connected for most of
// every 5 minutes during service hours and saves each GG ferry's latest fix to Firestore;
// /api/vessels just reads that document.
const FIX_MAX_AGE_MIN = 6 * 60; // keep each boat's last report this long, so the board can say where it was
async function storedAisFixes() {
  const snap = await vesselDoc().get();
  const d = snap.exists ? snap.data() : {};
  const cutoff = Date.now() - FIX_MAX_AGE_MIN * 60 * 1000;
  // Saved before a garbled broadcast name was caught ("MARIN BA-0"): shown by fleet name.
  const vessels = Object.values(d.fixes || {}).filter((v) => Date.parse(v.time) >= cutoff).map((v) => ({ ...v, name: L.fleetName(v.name) }));
  return { vessels, sbFixes: Object.values(d.sbFixes || {}), listenerUpdatedAt: d.updatedAt || null };
}

// Boat names SF Bay Ferry has reported through 511, so the AIS listener knows which vessels are its.
const sbFleetDoc = () => getFirestore().doc("live/sbFleet");
let sbFleetSeen = null;
async function sbFleetNames() {
  if (!sbFleetSeen) { const snap = await sbFleetDoc().get(); sbFleetSeen = new Set([...L.SB_FLEET, ...((snap.exists && snap.data().names) || [])]); }
  return sbFleetSeen;
}
async function learnSbFleet(names) {
  const seen = await sbFleetNames(), fresh = [...new Set(names.map(L.normName))].filter((n) => n && !seen.has(n));
  if (!fresh.length) return;
  fresh.forEach((n) => seen.add(n));
  await sbFleetDoc().set({ names: [...seen].filter((n) => !L.SB_FLEET.includes(n)) }, { merge: true });
}

function applyAis(state, msg, extra, sbNames) {
  // Golden Gate's boats as before: only inside the central Bay box.
  const { latitude: lat, longitude: lon } = msg.MetaData || {};
  if ((!sbNames || lat == null || L.inBox(lat, lon)) && L.applyAisMessage(state, msg, extra)) state.dirty = true;
  if (sbNames && L.applyFleetAisMessage(state.sb, msg, sbNames)) state.dirty = true;
}

// Open Waters sends each boat's position about every 5 minutes, so one can fall in the gap between
// two listener runs and the board would show it 10+ minutes stale. Each run starts from Open Waters'
// snapshot of the latest positions (older reports than ours are ignored).
async function aisSnapshot(key, state, extra, sbNames) {
  const [[aLat, aLon], [bLat, bLon]] = sbNames ? L.AIS_BOX : L.BAY_BOX;
  const box = [Math.min(aLat, bLat), Math.min(aLon, bLon), Math.max(aLat, bLat), Math.max(aLon, bLon)].join(",");
  try {
    const res = await fetch(`${AIS_SNAPSHOT_URL}?bbox=${box}&max_age=30m`, { headers: { "User-Agent": AIS_UA, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const feats = (await res.json()).features || [];
    for (const f of feats) { const msg = L.snapshotToAisMessage(f); if (msg) applyAis(state, msg, extra, sbNames); }
    return feats.length;
  } catch (err) { console.error("ais snapshot", err.message); return 0; }
}

const LISTEN_SECONDS = 280; // of each 5-minute slot; the function times out at 300
function listenAis(key, state, extra, until, sbNames) {
  return new Promise((resolve) => {
    const ws = new WebSocket(AIS_URL, { headers: { "User-Agent": AIS_UA } });
    let finished = false, timer;
    const done = (why) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; // close() can re-fire these synchronously
      try { ws.close(); } catch {}
      resolve(why);
    };
    timer = setTimeout(() => done("timeout"), Math.max(0, until - Date.now())); // includes the (sometimes 30 s+) handshake
    ws.onopen = () => ws.send(JSON.stringify({
      APIKey: key,
      BoundingBoxes: [sbNames ? L.AIS_BOX : L.BAY_BOX],
      FilterMessageTypes: ["PositionReport", "StandardClassBPositionReport", "ShipStaticData"],
    }));
    ws.onmessage = async (ev) => {
      try {
        const text = typeof ev.data === "string" ? ev.data : await ev.data.text();
        const msg = JSON.parse(text);
        if (msg.error) { console.error("ais stream", msg.error); return done("error"); }
        if (msg.MessageType === "SubscriptionConfirmation") return;
        state.heard++;
        applyAis(state, msg, extra, sbNames);
      } catch (err) { console.error("ais stream message", err); }
    };
    ws.onerror = (e) => { console.error("ais stream", e && e.message); done("error"); };
    ws.onclose = () => done("closed");
  });
}

exports.aisListener = onSchedule(
  {
    schedule: "*/5 5-21 * * *", // 5:00 AM to 9:55 PM Pacific, when GG ferries run
    timeZone: L.TZ,
    region: "us-central1",
    timeoutSeconds: 300,
    memory: "256MiB",
    cpu: "gcf_gen1", // ~1/6 vCPU: plenty for one websocket, and ~6x cheaper than the default 1 vCPU
    maxInstances: 1,
    retryCount: 0,
    secrets: [OPENWATERS_KEY],
  },
  async () => {
    const key = keyOf(OPENWATERS_KEY);
    if (!key) return;
    const extra = EXTRA_MMSIS.value().split(",").map((s) => s.trim()).filter(Boolean);
    const snap = await vesselDoc().get();
    const prev = snap.exists ? snap.data() : {};
    const state = { known: prev.known || {}, fixes: prev.fixes || {}, sb: { known: prev.sbKnown || {}, fixes: prev.sbFixes || {} }, heard: 0, dirty: false };
    sbFleetSeen = null; // re-read each run: /api/vessels adds the names 511 reports
    const sbNames = OPERATOR2.value() ? [...(await sbFleetNames().catch(() => new Set(L.SB_FLEET)))] : null;
    const save = async () => {
      const cutoff = Date.now() - FIX_MAX_AGE_MIN * 60 * 1000;
      for (const [m, v] of Object.entries(state.fixes)) if (Date.parse(v.time) < cutoff) delete state.fixes[m];
      for (const [m, v] of Object.entries(state.sb.fixes)) if (Date.parse(v.time) < cutoff) delete state.sb.fixes[m];
      await vesselDoc().set({ known: state.known, fixes: state.fixes, sbKnown: state.sb.known, sbFixes: state.sb.fixes, updatedAt: new Date().toISOString() });
      state.dirty = false;
    };
    // Save every 20 s so the board sees fixes while we're still listening.
    const flusher = setInterval(() => { if (state.dirty) save().catch((e) => console.error("save", e)); }, 20000);
    const until = Date.now() + LISTEN_SECONDS * 1000;
    let why, tries = 0;
    const snapped = await aisSnapshot(key, state, extra, sbNames);
    try {
      // Reconnect if the server closes, but slowly and only a few times: Open Waters allows 20
      // connects a minute and penalises tight reconnect loops.
      while (Date.now() < until - 30000 && tries++ < 4) {
        why = await listenAis(key, state, extra, until, sbNames);
        if (why === "timeout" || why === "error") break;
        await new Promise((r) => setTimeout(r, 15000)); // server closed: reconnect
      }
    } finally {
      clearInterval(flusher);
      await save();
    }
    console.log(`aisListener: ${why}, ${snapped} in snapshot, heard ${state.heard} messages, tracking ${Object.keys(state.fixes).length} GG ferries and ${Object.keys(state.sb.fixes).length} SF Bay Ferry boats`);
  }
);

// Runs the tracker every 15 min so the sailing log fills in whether or not anyone has the board open.
// Uses the shared timetable copy (see fetchGtfs), so it adds no 511 requests of its own.
exports.sailingRecorder = onSchedule(
  {
    schedule: "7,22,37,52 5-21 * * *", // every 15 min, 5 AM to 10 PM Pacific, while the AIS listener runs
    timeZone: L.TZ,
    region: "us-central1",
    timeoutSeconds: 120,
    memory: "512MiB",
    maxInstances: 1,
    retryCount: 0,
    secrets: [BAY511_KEY, MARINETRAFFIC_KEY, OPENWATERS_KEY, SWIFTLY_KEY],
  },
  async () => {
    // Only while boats are running: nothing to record in the evening after the last sailing.
    if (!L.sailingNear((await schedules()).gf.sched)) return console.log("sailingRecorder: no sailings now, skipped");
    const r = await handlers.vessels({ sb: false });
    console.log(`sailingRecorder: ${r.vessels.length} boats, ${Object.keys(r.tripsRun || {}).length} sailings run today`);
  }
);

const TTL_HEADER = { schedule: 3600, live: 60, alerts: 180, marine: 180, vessels: 30 };

exports.api = onRequest(
  {
    region: "us-central1",
    maxInstances: 1, // single instance = one shared cache = predictable 511/MarineTraffic usage
    timeoutSeconds: 60,
    memory: "512MiB",
    secrets: [BAY511_KEY, MARINETRAFFIC_KEY, OPENWATERS_KEY, SWIFTLY_KEY],
  },
  async (req, res) => {
    const name = req.path.replace(/^\/(api\/)?/, "").replace(/\/$/, "");
    const handler = handlers[name];
    // Boat positions are for the board's own page (see L.fromBoard): no other sites, no CDN copies.
    const boardOnly = name === "vessels";
    if (!boardOnly) res.set("Access-Control-Allow-Origin", "*");
    if (!handler) return res.status(404).json({ error: "unknown endpoint", endpoints: Object.keys(handlers) });
    if (boardOnly && !L.fromBoard(req.headers)) {
      res.set("Cache-Control", "no-store");
      return res.status(403).json({ error: "Boat positions are shown on the GangPlank board only." });
    }
    try {
      const data = await handler();
      // A partial or stale answer is served but never cached: the next request should try again.
      // The schedule is today's: never let the CDN keep it past midnight (Pacific).
      const ttl = name === "schedule" ? Math.max(60, Math.min(TTL_HEADER.schedule, (1440 - L.pacificNow().minutes) * 60 - 30)) : TTL_HEADER[name];
      res.set("Cache-Control", data && (data.degraded || data.stale) ? "no-store" : boardOnly ? "private, max-age=30" : `public, max-age=30, s-maxage=${ttl}`);
      res.json(data);
    } catch (err) {
      res.set("Cache-Control", "no-store");
      res.status(502).json({ error: String(err.message || err) });
    }
  }
);
