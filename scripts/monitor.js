#!/usr/bin/env node
// Hourly health check of the live board: node scripts/monitor.js [--no-browser]
// Compares what the board serves (/api/*) with Golden Gate's own alerts page and with itself
// (AIS-tracked boats vs the timetable, SF Bay Ferry's reported boats), then loads the page on a
// phone-sized screen and looks for script errors and text running out of its box.
// Prints one line per finding; exits 1 if any finding is an error.
const L = require("../functions/lib");

const SITE = process.env.SITE || "https://ggferry-board-ob8c.web.app";
const GG_ALERTS = "https://www.goldengate.org/service-alerts/";
const SPAULDING = ["MARIN", "SONOMA", "SAN FRANCISCO"];
const GG_FLEET = ["DEL NORTE", "MENDOCINO", "NAPA", "GOLDEN GATE", "MARIN", "SONOMA", "SAN FRANCISCO", "LIWA"];
const findings = [];
const add = (level, what) => findings.push({ level, what });
const hm = (m) => (m == null ? "-" : `${Math.floor(m / 60) % 24}:${String(Math.round(m) % 60).padStart(2, "0")}`);

async function get(url, json = true) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60000), headers: { "User-Agent": "gangplank-monitor", "Sec-Fetch-Site": "same-origin" } }); // /api/vessels serves the board only
  if (!res.ok) throw new Error(`${url} ${res.status}`);
  return json ? res.json() : res.text();
}

async function main() {
  const t = `?t=${Date.now()}`; // past the CDN, like the page's refresh button
  const [sched, alerts, vessels, live] = await Promise.all(["schedule", "alerts", "vessels", "live"].map((e) =>
    get(`${SITE}/api/${e}${t}`).catch((err) => { add("error", `/api/${e} failed: ${err.message}`); return null; })));
  const now = L.pacificNow();
  console.log(`checked ${new Date().toISOString()} (Pacific ${hm(now.minutes)} on ${now.ymd})`);

  // --- schedule ---
  if (sched) {
    if (sched.serviceDate !== now.ymd) add("error", `schedule is for ${sched.serviceDate}, today is ${now.ymd}`);
    if (!sched.tomorrow?.routes?.length) add("warn", "no tomorrow schedule");
    for (const r of sched.routes) if (r.carried) add("warn", `${r.operator} ${r.id}: timetable carried forward from its last published week`);
    const ops = new Set(sched.routes.map((r) => r.operator));
    for (const op of ["GF", "SB"]) if (!ops.has(op)) add("warn", `no ${op} routes in today's schedule`);
  }

  // --- alerts: Golden Gate's page vs the board, and gate closures ---
  let ggAlerts = [];
  try {
    const routes = (sched?.routes || []).filter((r) => r.operator === "GF").map((r) => ({ id: r.id, terminals: [...new Set(r.directions.flatMap((d) => [d.from, d.to]))] }));
    const ggHtml = await get(GG_ALERTS, false);
    ggAlerts = L.parseGgFerryAlerts(ggHtml, routes);
    // Sailings the page's rider alerts put on buses today: the board should show them as buses
    // (Monday 12/21's Tiburon list was on the page only, and the board missed it).
    if (sched && alerts) {
      const names = [...new Set(sched.routes.flatMap((r) => r.directions.flatMap((d) => [d.from, d.to])))];
      const want = Object.keys(L.bulletinChanges(sched, L.pageRiderAlerts(ggHtml, names)).buses);
      const have = new Set(Object.keys(alerts.buses?.[sched.serviceDate] || {}));
      const missing = want.filter((k) => !have.has(k));
      if (missing.length) add("error", `${missing.length} sailings Golden Gate's rider alerts put on buses today aren't shown as buses: ${missing.join(", ")}`);
    }
  } catch (err) { add("warn", `Golden Gate alerts page: ${err.message}`); }
  if (alerts) {
    const onBoard = new Set(alerts.alerts.map((a) => a.id));
    for (const a of ggAlerts) if (!onBoard.has(a.id)) add("warn", `GG alert not on the board yet (board reads the page hourly): ${a.header}`);
    for (const a of alerts.alerts) if (a.source === "goldengate.org" && ggAlerts.length && !ggAlerts.some((g) => g.id === a.id)) add("info", `board still shows a GG alert the page has dropped: ${a.header}`);
    const gateTalk = alerts.alerts.filter((a) => /\bgate\s+[a-z]\b/i.test(`${a.header} ${a.description}`) && /\b(closed|closure|out of|depart|trips|sailings|service)\b/i.test(`${a.header} ${a.description}`) && !/ticket/i.test(a.header));
    if (gateTalk.length && !alerts.gateNotices?.length) add("error", `alerts mention gates but the board has no gate notice: ${gateTalk.map((a) => a.header).join(" | ")}`);
    for (const n of alerts.gateNotices || []) add("info", `gate notice: ${n.closed.join(",")} closed${n.use ? `, use ${n.use}` : ""} (${n.text})`);
  }

  // --- boats: AIS-tracked Golden Gate boats and SF Bay Ferry's reported ones ---
  if (vessels) {
    if (vessels.degraded) add("error", "/api/vessels is degraded: boats not matched to sailings");
    // A boat's broadcast name can come through garbled ("MARIN BA-0"): the board should show the fleet name.
    for (const v of vessels.vessels || []) if ((v.operator || "GF") === "GF" && !GG_FLEET.includes(v.name)) add("error", `Golden Gate boat shown as "${v.name}", not a fleet name`);
    for (const n of new Set(Object.values(vessels.tripsRun || {}))) if (GG_FLEET.some((f) => String(n).startsWith(`${f} `))) add("error", `a sailing is recorded as run by "${n}", not a fleet name`);
    const vs = vessels.vessels || [];
    const fresh = vs.filter((v) => !v.stale);
    if (!fresh.length && now.minutes > 6 * 60 && now.minutes < 21 * 60) add("warn", "no live boats during service hours");
    // The AIS feed: Golden Gate's boats (and SF Bay Ferry's positions) come only from it. None heard
    // while Golden Gate sailings are running means the feed is down, not boats switched off.
    // Ferries only: a sailing run by bus or cancelled (30 Dec storm: all of the morning's) needs no boat.
    const offRow = (t) => { const k = `${t.tripId}|${t.dep}|${t.stops.at(-1)}`, d = sched?.serviceDate; return !!(alerts?.buses?.[d]?.[k] || alerts?.changes?.[d]?.[k]?.mode === "cancelled"); };
    const gfRunning = (sched?.routes || []).some((r) => r.operator === "GF" && r.directions.some((d) => d.trips.some((t) => !offRow(t) && t.dep - 30 <= now.minutes && now.minutes <= t.arr)));
    const ggBoats = vs.filter((v) => (v.operator || "GF") === "GF");
    if (gfRunning && !ggBoats.some((v) => v.ageSec < 30 * 60)) add("error", `AIS feed silent for Golden Gate: no GG boat heard in 30 min while GG sailings are due or under way (listener last saved ${vessels.listenerUpdatedAt || "?"}). Check Open Waters AIS (status.openwaters.io) and the aisListener logs.`);
    const claimed = new Map();
    for (const v of vs) {
      const tag = `${v.operator || "GF"} ${v.name}`;
      for (const k of ["trip", "next"]) if (v[k]) {
        const prev = claimed.get(v[k].tripId);
        if (prev) add("error", `${tag} and ${prev} both have sailing ${v[k].tripId} (${v[k].from} ${hm(v[k].dep)})`);
        claimed.set(v[k].tripId, tag);
      }
      if (v.stale) continue;
      if (v.trip && !v.trip.assumed && v.trip.arrDelay > 20) add("warn", `${tag}: ${v.trip.from}>${v.trip.to} ${hm(v.trip.dep)} shown ${v.trip.arrDelay} min late (check it isn't the wrong sailing)`);
      if (v.trip && v.trip.arrDelay < 0 && (v.operator || "GF") === "GF") add("warn", `${tag}: shown early (${v.trip.arrDelay}); GG ETAs shouldn't be early`);
      // Golden Gate's timetable does give the monohulls some Larkspur sailings (weekend evenings, timed
      // ~55 min against the catamarans' 35), so only a fast-timed one is suspect.
      if (SPAULDING.includes(v.name) && [v.trip, v.next].some((x) => x && x.stops?.includes("Larkspur") && x.arr - x.dep < 50)) add("warn", `${tag} (Spaulding class) on a Larkspur sailing`);
      if (v.state === "underway" && v.sog > 8 && !v.trip && (v.operator || "GF") === "GF") add("info", `${tag} under way at ${v.sog} kn on no sailing (repositioning, or a missed match)`);
      // Against when it's expected to leave: a sailing running late (SF Bay Ferry's feed had the 4:35
      // to Vallejo leaving at 5:20) isn't a boat stuck on a sailing long gone.
      const leaves = v.next?.estDep ?? v.next?.dep;
      if (v.next && v.state === "docked" && now.minutes > leaves + 15) add("warn", `${tag} docked, next ${hm(v.next.dep)} (expected ${hm(leaves)}) is ${now.minutes - leaves} min past`);
      // GG terminals: docked means at the dock. SF Bay Ferry lays boats up at its Alameda Point yard,
      // ~0.7 km from the Seaplane terminal, and Swiftly reports a boat "at stop" as it comes in.
      const dockKm = (v.operator || "GF") === "GF" ? 0.5 : 1.5;
      if (v.state === "docked" && v.nearest?.km > dockKm) add("warn", `${tag} docked but ${v.nearest.km} km from ${v.nearest.terminal}`);
    }
    console.log(`boats: ${vs.map((v) => `${v.name}[${v.operator || "GF"} ${v.state}${v.stale ? " stale" : ""}${v.trip ? ` on ${v.trip.from}>${v.trip.to} ${hm(v.trip.dep)} ${v.trip.arrDelay >= 0 ? "+" : ""}${v.trip.arrDelay}` : ""}${v.next ? ` next ${hm(v.next.dep)}` : ""}]`).join(" ")}`);
  }
  if (live && !Array.isArray(live.predictions)) add("warn", "/api/live returned no predictions list");
  // Golden Gate sailings already arrived with no boat on record: an AIS gap or a missed match
  // (the page then shows them as "Departed · no live data").
  if (sched && vessels) {
    const ran = vessels.tripsRun || {}, seen = new Set(), missed = [];
    // Sailings Golden Gate ran by bus or cancelled have no boat to record.
    const noFerry = new Set([...Object.keys(alerts?.buses?.[sched.serviceDate] || {}), ...Object.entries(alerts?.changes?.[sched.serviceDate] || {}).filter(([, c]) => c.mode === "cancelled").map(([k]) => k)].map((k) => k.split("|")[0]));
    for (const r of sched.routes.filter((x) => x.operator === "GF")) for (const d of r.directions) for (const t of d.trips) {
      if (seen.has(t.tripId) || noFerry.has(t.tripId)) continue;
      seen.add(t.tripId);
      if (t.arr < now.minutes - 10 && t.dep > 5 * 60 && !ran[t.tripId]) missed.push(`${r.id} ${d.from.split(" ")[0]} ${hm(t.dep)}`);
    }
    if (missed.length) add(missed.length > 4 ? "warn" : "info", `${missed.length} GG sailings today with no boat on record: ${missed.join(", ")}`);
  }

  // --- the page against the data: does each row say what the server knows? ---
  const ran = vessels?.tripsRun || {};
  const onBoat = new Map(); // tripId -> live boat assigned to it (Golden Gate's, from AIS)
  for (const v of vessels?.vessels || []) if (!v.stale && (v.operator || "GF") === "GF") for (const k of ["trip", "next"]) if (v[k]) onBoat.set(v[k].tripId, v.name);
  const closed = new Set((alerts?.gateNotices || []).filter((n) => !n.operator || n.operator === "GF").flatMap((n) => n.closed));
  const at = (r) => r.text.slice(0, 7).trim();
  function checkRow(where, r) {
    if (r.gone && ran[r.trip] && !r.text.includes(ran[r.trip])) add("error", `${where} ${at(r)}: sailed by ${ran[r.trip]} but the row doesn't say so: "${r.text.slice(0, 90)}"`);
    const boat = onBoat.get(r.trip);
    if (!r.gone && boat && !r.text.includes(boat)) add("warn", `${where} ${at(r)}: ${boat} is assigned but the row doesn't name it: "${r.text.slice(0, 90)}"`);
    if (boat && /no live data/.test(r.text)) add("error", `${where} ${at(r)}: says "no live data" though ${boat} is assigned`);
    const bus = /Golden Gate bus|Cancelled by Golden Gate/.test(r.text); // a bus doesn't use a ferry gate, nor a cancelled sailing
    if (!bus && !r.gone && !r.live && r.gate && closed.has(r.gate) && !new RegExp(`\\(not ${r.gate}\\)|timetable says ${r.gate}|alert says`).test(r.text)) add("error", `${where} ${at(r)}: from closed Gate ${r.gate} but the row doesn't show the change: "${r.text.slice(0, 90)}"`);
    // Into a closed gate: today's rows and Tomorrow's (Tomorrow's once left out "at Gate B (not C)").
    if (!bus && !r.gone && r.arrgate && closed.has(r.arrgate) && !new RegExp(`\\(not ${r.arrgate}\\)|timetable says ${r.arrgate}`).test(r.text)) add("error", `${where} ${at(r)}: into closed Gate ${r.arrgate} but the row doesn't show the change: "${r.text.slice(0, 90)}"`);
    // "Under way" with an arrival already well past: a leg that's over (e.g. SF -> Tiburon on a loop
    // that carries on to Angel Island) still shown as on the water.
    const arr = r.live && r.text.match(/Arriving [A-Za-z .]+?~(\d{1,2}):(\d{2}) (AM|PM)/);
    if (arr) {
      const m = (+arr[1] % 12 + (arr[3] === "PM" ? 12 : 0)) * 60 + +arr[2];
      if (now.minutes - m > 10) add("error", `${where} ${at(r)}: shown under way, arriving ${arr[1]}:${arr[2]} ${arr[3]}, ${now.minutes - m} min ago: "${r.text.slice(0, 90)}"`);
    }
    // "Arriving San Francisco … Then 10:15 AM to San Francisco": a loop named by its last stop.
    // Only for a loop back to where it started (SF): "Arriving Tiburon ... Then 5:35 PM to Tiburon"
    // is a real next sailing (SF -> Tiburon again), not a loop named by its last stop.
    const into = r.live && r.text.match(/Arriving (San Francisco) ~/);
    if (into && new RegExp(`Then \\d{1,2}:\\d{2} [AP]M to ${into[1].trim()}(?![A-Za-z])`).test(r.text)) add("error", `${where} ${at(r)}: next sailing shown as "to ${into[1].trim()}", where the boat is already going: "${r.text.slice(0, 120)}"`);
    if (/\b\d+ min early\b/.test(r.text) && onBoat.has(r.trip)) add("error", `${where} ${at(r)}: a Golden Gate sailing shown early: "${r.text.slice(0, 90)}"`);
  }

  // --- the page itself, on a phone ---
  if (!process.argv.includes("--no-browser")) {
    let chromium;
    try { ({ chromium } = require("playwright")); } catch { add("info", "playwright not installed: page not checked"); }
    if (chromium) {
      const b = await chromium.launch();
      const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
      const p = await ctx.newPage();
      const errors = [];
      p.on("pageerror", (e) => errors.push(e.message));
      for (const route of ["larkspur", "sausalito", "tiburon"]) {
        await p.goto(`${SITE}/?route=${route}`, { waitUntil: "networkidle", timeout: 60000 }).catch((e) => add("error", `page ${route}: ${e.message}`));
        await p.waitForTimeout(2500);
        for (let d = 0; d < 2; d++) {
          await p.evaluate((i) => document.querySelectorAll("#dirs button")[i]?.click(), d);
          await p.waitForTimeout(500);
          await p.$$eval("details", (ds) => ds.forEach((x) => (x.open = true)));
          const out = await p.evaluate(() => {
            const W = document.documentElement.clientWidth;
            return [...document.querySelectorAll("main *")].filter((e) => !e.closest("#routes") && e.children.length === 0 && e.textContent.trim() && e.getBoundingClientRect().right > W + 1)
              .map((e) => e.textContent.trim().replace(/\s+/g, " ").slice(0, 80));
          });
          const dir = await p.evaluate((i) => document.querySelectorAll("#dirs button")[i]?.textContent.trim(), d);
          for (const o of out) add("error", `${route} ${dir}: text runs off the screen: "${o}"`);
          // What each departure row says, against what the server knows about that sailing.
          const readRows = () => p.$$eval("[data-trip]", (ls) => ls.map((li) => ({ trip: li.dataset.trip, gate: li.dataset.gate, arrgate: li.dataset.arrgate, gone: li.classList.contains("gone"), live: li.classList.contains("live"), tmrw: li.classList.contains("tmrw"), text: li.textContent.replace(/\s+/g, " ").trim() })));
          for (const r of await readRows()) if (!r.tmrw) checkRow(`${route} ${dir}`, r);
          // Tomorrow's timetable: only the gate checks apply (no boats yet).
          await p.evaluate(() => document.querySelector('#daytog [data-day="tomorrow"]')?.click());
          await p.waitForTimeout(400);
          for (const r of await readRows()) if (r.tmrw) checkRow(`${route} ${dir} tomorrow`, { ...r, trip: `tomorrow:${r.trip}` });
          await p.evaluate(() => document.querySelector('#daytog [data-day="today"]')?.click());
          await p.waitForTimeout(400);
          const shown = await p.textContent("#board").catch(() => "");
          if (/Loading the schedule/.test(shown)) add("error", `${route} ${dir}: schedule never loaded`);
          if (/Leaves Now/.test(shown)) add("error", `${route} ${dir}: card reads "Leaves Now" (should be "Leaves now")`);
          // A hidden card still on screen, empty (the "Add to home screen" card once did this).
          const empty = await p.$$eval("main [hidden]", (es) => es.filter((e) => e.getBoundingClientRect().height > 0).map((e) => e.id || e.className));
          for (const e of empty) add("error", `${route} ${dir}: hidden element still on screen: ${e}`);
        }
      }
      for (const e of new Set(errors)) add("error", `page script error: ${e}`);
      await b.close();
    }
  }

  for (const f of findings) console.log(`${f.level.toUpperCase().padEnd(5)} ${f.what}`);
  if (!findings.length) console.log("OK    nothing to report");
  process.exitCode = findings.some((f) => f.level === "error") ? 1 : 0;
}

main().catch((err) => { console.error("monitor failed:", err); process.exitCode = 2; });
