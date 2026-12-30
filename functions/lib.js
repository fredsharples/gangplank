// Pure data logic for the GG Ferry board. No Firebase imports here so it can be unit-tested.
const { unzipSync, strFromU8 } = require("fflate");

const TZ = "America/Los_Angeles";

// ---------- small helpers ----------

// 511 responses start with a UTF-8 byte-order mark, which breaks JSON.parse.
function parseJson511(text) {
  return JSON.parse(String(text).replace(/^﻿/, ""));
}

// Case-insensitive property lookup (511 mixes PascalCase/camelCase/snake_case).
function pick(obj, ...names) {
  if (!obj || typeof obj !== "object") return undefined;
  const keys = Object.keys(obj);
  for (const n of names) {
    const want = n.toLowerCase().replace(/_/g, "");
    const k = keys.find((k) => k.toLowerCase().replace(/_/g, "") === want);
    if (k !== undefined && obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
}
const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);

// Text from a GTFS-RT TranslatedString in any casing; prefers English.
function translated(ts) {
  if (!ts) return "";
  if (typeof ts === "string") return ts;
  const list = arr(pick(ts, "Translations", "translation"));
  const en = list.find((t) => /^en/i.test(pick(t, "Language") || "")) || list[0];
  return en ? String(pick(en, "Text") || "") : "";
}

// Today's date parts in Pacific time.
function pacificNow(now = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
      weekday: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(now).map((x) => [x.type, x.value])
  );
  return {
    ymd: `${p.year}${p.month}${p.day}`,
    weekday: p.weekday.toLowerCase(),
    minutes: Number(p.hour) * 60 + Number(p.minute),
  };
}

// ---------- GTFS (static schedule) ----------

function parseCsv(text) {
  text = text.replace(/^﻿/, "");
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  const head = (rows.shift() || []).map((h) => h.trim());
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? "").trim()])));
}

// "25:10:00" -> 1510 minutes after service-day midnight.
const gtfsMinutes = (t) => {
  const [h, m] = String(t).split(":").map(Number);
  return Number.isFinite(h) ? h * 60 + (m || 0) : null;
};

function loadGtfsZip(buf) {
  const files = unzipSync(new Uint8Array(buf));
  const get = (name) => {
    const key = Object.keys(files).find((k) => k.split("/").pop() === name);
    return key ? parseCsv(strFromU8(files[key])) : [];
  };
  return {
    agency: get("agency.txt"), routes: get("routes.txt"), trips: get("trips.txt"),
    stops: get("stops.txt"), stopTimes: get("stop_times.txt"),
    calendar: get("calendar.txt"), calendarDates: get("calendar_dates.txt"),
    directions: get("directions.txt"), // GTFS+ extension 511 includes: direction names per route
    shapes: get("shapes.txt"),
  };
}

// 511's GF stop names carry gate and service notes: "San Francisco-Gate B",
// "Tiburon-No Service to Angel Island". Strip them to the terminal name.
// SF Bay Ferry's are long: "San Francisco Ferry Building Gate E", "Main Street Alameda Ferry
// Terminal", "Oakland Jack London Square Water Shuttle Dock". Both operators' SF stops come out as
// "San Francisco".
const TERMINAL_NAMES = {
  "Main Street Alameda": "Alameda Main St", "Alameda Seaplane Lagoon": "Alameda Seaplane",
  "Oakland Jack London Square": "Jack London Square", "Alameda Bohol Circle Immigrant Park": "Alameda Bohol Circle",
  "San Francisco Pier 41": "Pier 41",
};
const terminalName = (n) => {
  const t = String(n).replace(/\s*[-,]\s*(Gate\s+\w+|No Service\b.*)$/i, "")
    .replace(/\s+Ferry Building(\s+Gate\s+\w+)?$/i, "").replace(/\s+(Ferry Terminal|Water Shuttle Dock|Ferry Dock|Dock)$/i, "").trim();
  return TERMINAL_NAMES[t] || t;
};

function activeServices(g, ymd, weekday) {
  const on = new Set();
  for (const c of g.calendar) {
    if (c[weekday] === "1" && c.start_date <= ymd && ymd <= c.end_date) on.add(c.service_id);
  }
  for (const d of g.calendarDates) {
    if (d.date !== ymd) continue;
    if (d.exception_type === "1") on.add(d.service_id);
    if (d.exception_type === "2") on.delete(d.service_id);
  }
  return on;
}

// An operator's feed can lapse: its calendars end before it publishes the next one, and then no day
// has service. Until the new feed arrives the board carries the last published week forward (the
// same weekday's regular pattern, without that week's holiday exceptions) and says so.
// -> { services, carried: the feed's last day } or null. Not on Christmas or New Year's Day, when
// neither operator sails, and not for longer than CARRY_MAX_DAYS.
const CARRY_MAX_DAYS = 28;
const ymdAdd = (ymd, n) => new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8) + n)).toISOString().slice(0, 10).replace(/-/g, "");
function carriedServices(g, ymd, weekday) {
  const last = g.calendar.map((c) => c.end_date).sort().at(-1);
  if (!last || ymd <= last || ymd > ymdAdd(last, CARRY_MAX_DAYS) || /(1225|0101)$/.test(ymd)) return null;
  let d = ymd;
  while (d > last) d = ymdAdd(d, -7);
  const services = new Set(g.calendar.filter((c) => c[weekday] === "1" && c.start_date <= d && d <= c.end_date).map((c) => c.service_id));
  return services.size ? { services, carried: last } : null;
}

// Each GTFS shape as a light [lat, lon] path for the page's map: points at least ~150 m apart.
const pathCache = new WeakMap();
function shapePaths(g) {
  if (pathCache.has(g)) return pathCache.get(g);
  const by = {};
  for (const p of g.shapes || []) (by[p.shape_id] ||= []).push(p);
  const out = {};
  for (const [id, pts] of Object.entries(by)) {
    pts.sort((a, b) => Number(a.shape_pt_sequence) - Number(b.shape_pt_sequence));
    const ll = pts.map((p) => [Math.round(Number(p.shape_pt_lat) * 1e5) / 1e5, Math.round(Number(p.shape_pt_lon) * 1e5) / 1e5]);
    const keep = [ll[0]];
    for (let i = 1; i < ll.length; i++) {
      const a = keep[keep.length - 1], b = ll[i];
      if (i === ll.length - 1 || Math.hypot((b[0] - a[0]) * 110.57, (b[1] - a[1]) * 87.9) >= 0.15) keep.push(b);
    }
    out[id] = keep;
  }
  pathCache.set(g, out);
  return out;
}

// Every gate the feed knows ("San Francisco-Gate B" etc.) with its position, so a docked boat can
// be placed at the gate it is actually tied up at.
function gateStops(g) {
  const seen = new Map();
  for (const s of g.stops || []) {
    const m = /\bGate\s+(\w+)/i.exec(s.stop_name || "");
    const lat = Number(s.stop_lat), lon = Number(s.stop_lon);
    if (!m || !Number.isFinite(lat) || !Number.isFinite(lon) || (!lat && !lon)) continue;
    if (/^Gate\b/i.test(s.stop_name)) continue; // SF Bay Ferry's "Gate EF" etc. are walkway entrances
    const terminal = terminalName(s.stop_name), gate = m[1].toUpperCase();
    seen.set(`${terminal}|${gate}`, { terminal, gate, lat, lon });
  }
  return [...seen.values()];
}

// GTFS pickup_type / drop_off_type: 1 = none (e.g. the empty end-of-day leg back to Larkspur that
// 511 files as part of a passenger trip). 0, 2 and 3 all let riders on or off.
const pickup = (st) => String(st.pickup_type ?? "").trim() !== "1";
const dropOff = (st) => String(st.drop_off_type ?? "").trim() !== "1";

// Builds today's departures for every route, grouped by route + direction.
// "Tiburon>Larkspur,Larkspur>Tiburon" -> [["Tiburon", "Larkspur"], ...]: stretches between
// consecutive stops that never carry riders though 511 files them inside passenger trips.
function parseEmptyHops(s) {
  return String(s || "").split(",").map((x) => x.split(">").map((y) => y.trim())).filter((h) => h.length === 2 && h[0] && h[1]);
}

// opts.emptyHops: see parseEmptyHops. No sailing is offered across one of those stretches.
const SHORT_HOP_MIN = 15;
const THROUGH_MAX_MIN = 10;
function buildSchedule(g, now = new Date(), opts = {}) {
  const emptyHops = opts.emptyHops || [];
  const emptyHop = (a, b) => emptyHops.some(([x, y]) => x === a && y === b);
  const { ymd, weekday } = pacificNow(now);
  let services = activeServices(g, ymd, weekday);
  const carry = services.size ? null : carriedServices(g, ymd, weekday);
  if (carry) services = carry.services;
  const stopName = Object.fromEntries(g.stops.map((s) => [s.stop_id, s.stop_name]));
  const byTrip = new Map();
  for (const st of g.stopTimes) {
    if (!byTrip.has(st.trip_id)) byTrip.set(st.trip_id, []);
    byTrip.get(st.trip_id).push(st);
  }
  const agency = (g.agency || [])[0] || {};
  const routes = g.routes.map((r) => ({
    id: r.route_id,
    operator: r.agency_id || agency.agency_id || null,
    operatorName: agency.agency_name || null,
    name: r.route_long_name || r.route_short_name || r.route_id,
    short: r.route_short_name || "",
    color: r.route_color ? `#${r.route_color}` : null,
    directions: {},
  }));
  const routeById = Object.fromEntries(routes.map((r) => [r.id, r]));
  const gateOf = (stopId) => { const m = /\bGate\s+(\w+)/i.exec(stopName[stopId] || ""); return m ? m[1] : null; };
  const multi = []; // trips calling at 3+ terminals; folded into the routes they serve below
  const inBlock = {}; // opts.through: every trip by block, to find the ones riders stay aboard across

  for (const t of g.trips) {
    if (!services.has(t.service_id)) continue;
    const route = routeById[t.route_id];
    const sts = (byTrip.get(t.trip_id) || []).sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence));
    if (!route || sts.length < 2) continue;
    const names = sts.map((s) => terminalName(stopName[s.stop_id] || s.stop_id));
    const times = sts.map((s) => [gtfsMinutes(s.arrival_time || s.departure_time), gtfsMinutes(s.departure_time || s.arrival_time)]);
    const base = {
      tripId: t.trip_id,
      block: t.block_id || null, // one boat runs every trip in a block, in order
      shape: t.shape_id || null,
      bikes: t.bikes_allowed === "1" ? true : t.bikes_allowed === "2" ? false : null,
    };
    if (opts.through && base.block) (inBlock[base.block] ||= []).push({ sts, names, times, base });
    if (sts.length > 2) { multi.push({ sts, names, times, base, routeId: t.route_id }); continue; }
    const first = sts[0], last = sts[sts.length - 1];
    // No pickup at the start or no drop-off at the end: a boat repositioning, not a sailing.
    if (!pickup(first) || !dropOff(last) || emptyHop(names[0], names[1])) continue;
    const rawFrom = stopName[first.stop_id] || first.stop_id;
    const from = terminalName(rawFrom);
    const to = terminalName(stopName[last.stop_id] || last.stop_id);
    // Group by GTFS direction_id: GF departs SF from several gates (separate stop_ids), which
    // would otherwise split one direction into "Gate B → X" and "Gate C → X".
    // Trips of one direction_id that link different terminals (SF Bay Ferry: SF -> Oakland and
    // SF -> Alameda Main St are both "direction 0") are separate directions; see below.
    const dirId = t.direction_id !== undefined && t.direction_id !== "" ? `dir${t.direction_id}` : null;
    const key = `${dirId || ""}|${from} → ${to}`;
    const d = (route.directions[key] ||= { dirId, trips: [], _from: {}, _to: {} });
    d._from[`${from}\n${first.stop_id}`] = (d._from[`${from}\n${first.stop_id}`] || 0) + 1;
    d._to[`${to}\n${last.stop_id}`] = (d._to[`${to}\n${last.stop_id}`] || 0) + 1;
    const gate = /\bGate\s+(\w+)/i.exec(rawFrom);
    d.trips.push({
      ...base,
      headsign: t.trip_headsign || to,
      fromStop: first.stop_id,
      gate: gate ? gate[1] : null,
      toStop: last.stop_id,
      arrGate: gateOf(last.stop_id), // the gate it docks at (SF has several)
      dep: times[0][1],
      arr: times[times.length - 1][0],
      stops: names,
      board: 0, alight: names.length - 1, // indexes into the full trip's stops
    });
  }
  // Label each direction by its most common origin/destination terminal.
  const mode = (counts) => Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0].split("\n");
  for (const r of routes) {
    // The busiest terminal pair of each direction_id keeps the id "dir0"/"dir1"; any other pair is
    // named by its terminals.
    const built = Object.values(r.directions).sort((a, b) => b.trips.length - a.trips.length);
    r.directions = {};
    for (const d of built) {
      const [f0] = mode(d._from), [t0] = mode(d._to);
      r.directions[d.dirId && !r.directions[d.dirId] ? d.dirId : `${f0} → ${t0}`] = d;
    }
    for (const [k, d] of Object.entries(r.directions)) {
      const [from, fromStop] = mode(d._from);
      const [to, toStop] = mode(d._to);
      d.trips.sort((a, b) => a.dep - b.dep);
      // The direction's usual track (its most common shape), for drawing the route on the map.
      const shapeUse = {};
      for (const t of d.trips) if (t.shape) shapeUse[t.shape] = (shapeUse[t.shape] || 0) + 1;
      const top = Object.entries(shapeUse).sort((a, b) => b[1] - a[1])[0];
      const path = top ? shapePaths(g)[top[0]] || null : null;
      r.directions[k] = { id: k, from, to, fromStop, toStop, path, trips: d.trips };
    }
  }
  // Multi-stop trips (511 files GF's under a "Triangle Ferry" route riders don't know) go on every
  // route whose two terminals they connect, timed at the rider's stop: e.g. SF 7:15 PM -> Sausalito
  // 7:50 -> Tiburon 8:05 is both a Sausalito boat and a Tiburon boat. A route left with no trips of
  // its own then drops out.
  const routeForPair = {};
  const ownRoutes = new Set(routes.filter((r) => Object.keys(r.directions).length).map((r) => r.id));
  for (const r of routes) for (const d of Object.values(r.directions)) if (d.from !== d.to) routeForPair[[d.from, d.to].sort().join("|")] ||= r;
  // A route with no sailings of its own today still links the terminals its name gives ("Angel
  // Island - San Francisco Ferry"): at weekends every Golden Gate call at Angel Island is part of a
  // loop, and without this the board had no Angel Island route those days.
  for (const r of routes) {
    const m = !Object.keys(r.directions).length && /^(.+?)\s+-\s+(.+?)(?:\s+Ferry)?$/i.exec(r.name);
    if (m) routeForPair[[terminalName(m[1]), terminalName(m[2])].sort().join("|")] ||= r;
  }
  for (const { sts, names, times, base, routeId } of multi) {
    const empty = names.slice(1).map((n, k) => emptyHop(names[k], n)); // empty[k]: the hop k -> k+1
    const full = { stops: names, times, gate: gateOf(sts[0].stop_id), gates: sts.map((s) => gateOf(s.stop_id)),
      on: sts.map(pickup), off: sts.map(dropOff), empty };
    const ride = (i, j) => full.on[i] && full.off[j] && !empty.slice(i, j).some(Boolean);
    for (let i = 0; i < names.length - 1; i++) for (let j = i + 1; j < names.length; j++) {
      if (!ride(i, j)) continue; // can't board at i, get off at j, or ride the stretch between
      // No route links the two: the trip's own route, if it is one riders know (it has sailings
      // of its own, e.g. Oakland & Alameda's Alameda Main St -> Oakland -> SF; not "Triangle").
      const r = names[i] !== names[j] && (routeForPair[[names[i], names[j]].sort().join("|")] || (ownRoutes.has(routeId) ? routeById[routeId] : null));
      if (!r) continue;
      let d = Object.values(r.directions).find((x) => x.from === names[i] && x.to === names[j]);
      if (!d) {
        const k = `${names[i]} → ${names[j]}`;
        d = r.directions[k] = { id: k, from: names[i], to: names[j], fromStop: sts[i].stop_id, toStop: sts[j].stop_id, path: null, trips: [] };
      }
      d.trips.push({ ...base, headsign: names[names.length - 1], fromStop: sts[i].stop_id, gate: gateOf(sts[i].stop_id), toStop: sts[j].stop_id, arrGate: gateOf(sts[j].stop_id),
        dep: times[i][1], arr: times[j][0], stops: names.slice(i, j + 1), continues: names.slice(j + 1).filter((_, k) => ride(i, j + 1 + k)), board: i, alight: j, full });
    }
  }
  // opts.through: a boat that ends one trip and starts the next from the same dock within
  // THROUGH_MAX_MIN carries its riders on, e.g. SF Bay Ferry's weekend loop SF -> Alameda Main St,
  // then Alameda Main St -> Oakland -> SF, is how you sail SF -> Oakland. Offered only on a route
  // that already links the two terminals. The leg keeps the first trip's id (where you board) and
  // names the second in "through".
  for (const b of Object.values(inBlock)) {
    b.sort((x, y) => x.times[0][1] - y.times[0][1]);
    for (let k = 0; k + 1 < b.length; k++) {
      const A = b[k], B = b[k + 1], nA = A.names.length;
      const wait = B.times[0][1] - A.times[nA - 1][0];
      if (A.names[nA - 1] !== B.names[0] || wait < 0 || wait > THROUGH_MAX_MIN) continue;
      for (let i = 0; i < nA - 1; i++) for (let j = 1; j < B.names.length; j++) {
        const from = A.names[i], to = B.names[j];
        if (from === to || A.names.includes(to) || B.names.slice(0, j).includes(from) || !pickup(A.sts[i]) || !dropOff(B.sts[j])) continue;
        const r = routeForPair[[from, to].sort().join("|")];
        if (!r) continue;
        let d = Object.values(r.directions).find((x) => x.from === from && x.to === to);
        if (!d) {
          const id = `${from} → ${to}`;
          d = r.directions[id] = { id, from, to, fromStop: A.sts[i].stop_id, toStop: B.sts[j].stop_id, path: null, trips: [] };
        }
        d.trips.push({ ...A.base, through: B.base.tripId, headsign: to, fromStop: A.sts[i].stop_id, gate: gateOf(A.sts[i].stop_id), toStop: B.sts[j].stop_id, arrGate: gateOf(B.sts[j].stop_id),
          dep: A.times[i][1], arr: B.times[j][0], stops: [...A.names.slice(i), ...B.names.slice(1, j + 1)], board: i, alight: nA - 1 });
      }
    }
  }
  for (const r of routes) for (const d of Object.values(r.directions)) d.trips.sort((a, b) => a.dep - b.dep);
  // A route with real crossings doesn't list its short hops between neighbouring docks (Mare Island
  // -> Vallejo, Alameda Main St -> Oakland) as directions of their own.
  const typical = (d) => { const m = d.trips.map((t) => t.arr - t.dep).sort((a, b) => a - b); return m[Math.floor(m.length / 2)] ?? 0; };
  for (const r of routes) {
    const ds = Object.entries(r.directions);
    if (ds.some(([, d]) => typical(d) >= SHORT_HOP_MIN)) for (const [k, d] of ds) if (typical(d) < SHORT_HOP_MIN) delete r.directions[k];
  }
  // Where each terminal in use is, for the page's map.
  const terminals = {};
  const used = new Set(routes.flatMap((r) => Object.values(r.directions).flatMap((d) => d.trips.flatMap((t) => t.stops))));
  for (const s of g.stops) {
    const n = terminalName(s.stop_name), lat = Number(s.stop_lat), lon = Number(s.stop_lon);
    if (used.has(n) && !terminals[n] && Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon)) terminals[n] = [lat, lon];
  }
  return {
    serviceDate: ymd,
    terminals,
    gates: gateStops(g),
    routes: routes
      .filter((r) => Object.keys(r.directions).length)
      .map((r) => ({ ...r, ...(carry ? { carried: carry.carried } : {}), directions: Object.values(r.directions) })),
  };
}

// Several operators' schedules (each from buildSchedule, with its "tomorrow") as one board.
function combineSchedules(list) {
  const ok = list.filter(Boolean);
  const join = (ss) => ({
    serviceDate: ss[0]?.serviceDate,
    terminals: Object.assign({}, ...ss.map((s) => s.terminals).reverse()), // the first operator's spot for a shared terminal
    gates: ss.flatMap((s) => s.gates || []),
    routes: ss.flatMap((s) => s.routes),
  });
  return { ...join(ok), tomorrow: join(ok.map((s) => s.tomorrow).filter(Boolean)) };
}

// ---------- 511 real-time ----------

const num = (x) => { const n = Number(x); return x != null && x !== "" && Number.isFinite(n) ? n : null; };
// StopMonitoring (SIRI JSON) -> { tripId: { stopId: {aimed, expected} } } plus a flat list.
function parseStopMonitoring(json) {
  const sd = pick(json, "ServiceDelivery") || json;
  const deliveries = arr(pick(sd, "StopMonitoringDelivery"));
  const out = [];
  for (const d of deliveries) {
    for (const v of arr(pick(d, "MonitoredStopVisit"))) {
      const j = pick(v, "MonitoredVehicleJourney") || {};
      const call = pick(j, "MonitoredCall") || {};
      const fvj = pick(j, "FramedVehicleJourneyRef") || {};
      out.push({
        tripId: String(pick(fvj, "DatedVehicleJourneyRef") || ""),
        line: String(pick(j, "LineRef") || ""),
        stopId: String(pick(call, "StopPointRef") || ""),
        stopName: String(pick(call, "StopPointName") || ""),
        destination: String(pick(j, "DestinationName") || ""),
        vehicle: String(pick(j, "VehicleRef") || ""),
        operator: String(pick(j, "OperatorRef") || ""),
        lat: num(pick(pick(j, "VehicleLocation") || {}, "Latitude")), lon: num(pick(pick(j, "VehicleLocation") || {}, "Longitude")),
        atStop: String(pick(call, "VehicleAtStop") || "") === "true",
        recordedAt: pick(v, "RecordedAtTime") || null,
        aimedArr: pick(call, "AimedArrivalTime") || null,
        expectedArr: pick(call, "ExpectedArrivalTime") || null,
        aimedDep: pick(call, "AimedDepartureTime") || pick(call, "AimedArrivalTime") || null,
        expectedDep: pick(call, "ExpectedDepartureTime") || pick(call, "ExpectedArrivalTime") || null,
      });
    }
  }
  return out.filter((x) => x.tripId);
}

// 511 servicealerts (GTFS-RT as JSON) -> simple alert list.
function parseServiceAlerts(json, now = Date.now()) {
  const entities = arr(pick(json, "Entities", "entity"));
  const nowS = now / 1000;
  return entities
    .map((e) => {
      const a = pick(e, "Alert") || {};
      const periods = arr(pick(a, "ActivePeriods", "active_period")).map((p) => ({
        start: Number(pick(p, "Start")) || null,
        end: Number(pick(p, "End")) || null,
      }));
      const informed = arr(pick(a, "InformedEntities", "informed_entity")).map((i) => ({
        agency: pick(i, "AgencyId") || null,
        route: pick(i, "RouteId") || null,
        stop: pick(i, "StopId") || null,
      }));
      return {
        id: String(pick(e, "Id") || ""),
        header: tidyText(translated(pick(a, "HeaderText"))),
        description: tidyText(translated(pick(a, "DescriptionText"))),
        url: translated(pick(a, "Url")).trim() || null,
        effect: pick(a, "Effect") || null,
        periods, informed,
      };
    })
    .filter((a) => a.header || a.description)
    .filter((a) => !a.periods.length || a.periods.some((p) => (!p.start || p.start <= nowS) && (!p.end || p.end >= nowS)));
}

// Gate closures and moves in GG Ferry alerts, e.g. "Gate C at the SF Ferry Building is closed for
// repairs; all departures will board at Gate B". -> [{ closed: ["C"], use: "B" | null, alertId, text }]
// Alerts name the gate and what happened to it in many wordings, so this looks for a gate letter
// near a closure word, and for "Gate X" after a board/use/relocated-to phrase.
const CLOSED_RE = /\bGates?\s+([A-Z](?:\s*(?:,|and|&)\s*[A-Z])*)\b(?:(?!\bGate)[^.;]){0,80}?\b(?:is|are|will be|remains?|has been|have been)?\s*(?:temporarily\s+)?(?:closed|closure|out of service|not in service|unavailable|inaccessible|disabled|off-?line|under (?:repair|construction|maintenance))/gi;
const CLOSED_RE2 = /\b(?:closure|closing|shutdown)\s+of\s+Gates?\s+([A-Z](?:\s*(?:,|and|&)\s*[A-Z])*)\b/gi;
const USE_RE = /\b(?:board(?:ing)?|depart(?:ing|ures?)?|arriv(?:e|ing|als?)|dock(?:ing)?|use|using|relocated|moved|operat(?:e|ing))\b[^.;]{0,40}?\b(?:at|from|to|out of|via)\s+Gate\s+([A-Z])\b/gi;
const letters = (s) => s.toUpperCase().match(/\b[A-Z]\b/g) || [];
// "12/8 ALL GGFERRY SERVICE FROM SF DEPARTS GATE B", "12/17 ALL GGFERRY TRIPS FROM SF OUT OF GATE B":
// every SF sailing leaves from one gate, so
// the terminal's other gates are out of use (Golden Gate's way of saying Gate C is closed).
const ALL_FROM_RE = /\ball\b[^.;]{0,40}?(?:\b|gg)(?:service|sailings?|trips?|ferries|ferry|departures|boats)\b[^.;]{0,30}?\bfrom\s+(SF|San Francisco)\b[^.;]{0,25}?(?:\b(?:departs?|depart(?:ing|ures?)|leaves?|leaving|boards?|boarding|operates?|operating|uses?|using)\b[^.;]{0,15}?)?\b(?:from|at|out of|via)?\s*Gate\s+([A-Z])\b/i;
// gates: the timetable's gate stops ([{ terminal, gate }], gateStops), to name the gates an
// "all sailings use Gate X" alert closes.
function gateNotices(alerts, gates = []) {
  const out = [];
  for (const a of alerts || []) {
    const text = `${a.header || ""}. ${a.description || ""}`;
    const closed = new Set();
    for (const re of [CLOSED_RE, CLOSED_RE2]) for (const m of text.matchAll(re)) letters(m[1]).forEach((g) => closed.add(g));
    const all = text.match(ALL_FROM_RE);
    if (all && !closed.size) {
      const use = all[2].toUpperCase();
      const others = gates.filter((g) => g.terminal === "San Francisco" && g.gate !== use).map((g) => g.gate);
      if (others.length) out.push({ closed: [...new Set(others)], use, alertId: a.id || null, text: a.header || a.description || "" });
      continue;
    }
    if (!closed.size) continue;
    const use = [...text.matchAll(USE_RE)].map((m) => m[1].toUpperCase()).find((g) => !closed.has(g)) || null;
    out.push({ closed: [...closed], use, alertId: a.id || null, text: a.header || a.description || "" });
  }
  return out;
}

// GATE_OVERRIDES param, e.g. "C>B" (Gate C closed, boats use B) or "C" (closed, no set replacement).
// "C>B until 2027-01-08": the closure lifts itself after that day (Pacific); undated ones stay.
function parseGateOverrides(s, now = new Date()) {
  const today = pacificNow(now).ymd;
  return String(s || "").split(",").map((x) => x.trim()).filter(Boolean).map((x) => {
    const m = x.match(/^(.*?)(?:\s+until\s+(\d{4})-?(\d{2})-?(\d{2}))?$/i);
    const rule = m[1], until = m[2] ? m[2] + m[3] + m[4] : null;
    if (until && today > until) return null;
    const [c, u] = rule.split(">").map((y) => y.trim().toUpperCase());
    return { closed: letters(c), use: u && /^[A-Z]$/.test(u) ? u : null, alertId: null, source: "config",
      text: "Set by the board's operator" + (until ? `, through ${+until.slice(4, 6)}/${+until.slice(6)}` : ""), until };
  }).filter((n) => n && n.closed.length);
}

// ---------- NWS marine ----------

function parseNwsAlerts(geojson) {
  return arr(geojson && geojson.features).map((f) => {
    const p = f.properties || {};
    return {
      id: p.id, event: p.event, severity: p.severity, headline: p.headline,
      description: p.description, instruction: p.instruction,
      areas: p.areaDesc, zones: arr(p.geocode && p.geocode.UGC), onset: p.onset || p.effective, ends: p.ends || p.expires,
      smallCraft: /small craft/i.test(p.event || ""),
    };
  });
}

// ---------- vessels ----------

const GG_FLEET = ["DEL NORTE", "MENDOCINO", "NAPA", "GOLDEN GATE", "MARIN", "SONOMA", "SAN FRANCISCO", "LIWA"];
// goldengate.org/ferry/history-research/fleet/: the three Spaulding-class monohulls (20.5 kn) work
// the Sausalito and Tiburon runs and rarely Larkspur, which the four 36 kn catamarans run.
const SPAULDING = ["MARIN", "SONOMA", "SAN FRANCISCO"];
const MULTIHULLS = ["DEL NORTE", "MENDOCINO", "NAPA", "GOLDEN GATE"];
const vesselClass = (name) => (SPAULDING.includes(normName(name)) ? "spaulding" : MULTIHULLS.includes(normName(name)) ? "multihull" : null);
// Does this boat normally work this sailing's route?
const fitsRoute = (name, t) => !(vesselClass(name) === "spaulding" && t.stops.includes("Larkspur"));
// Central Bay box covering Larkspur, Sausalito and the SF Ferry Building.
const BAY_BOX = [[37.775, -122.53], [37.965, -122.38]];

const normName = (s) => String(s || "").replace(/^(M\/?V|M\/?S|MV|MS)\s+/i, "").replace(/\s+/g, " ").trim().toUpperCase();

// A Golden Gate boat's fleet name from a garbled one ("MARIN BA-0" -> "MARIN"), for names already
// recorded; anything else as it is.
function fleetName(name) {
  const n = normName(name);
  return GG_FLEET.includes(n) ? n : GG_FLEET.find((f) => n.startsWith(`${f} `)) || name;
}

function isGgVessel(name, mmsi, extraMmsis = []) {
  if (extraMmsis.includes(String(mmsi))) return true;
  return GG_FLEET.includes(normName(name));
}

function inBox(lat, lon, box = BAY_BOX) {
  return lat >= box[0][0] && lat <= box[1][0] && lon >= box[0][1] && lon <= box[1][1];
}

// MarineTraffic exportvessels/exportvessel (protocol:jsono) rows -> common shape.
// MarineTraffic reports SPEED in tenths of a knot.
function parseMarineTraffic(rows) {
  return arr(rows).map((r) => ({
    mmsi: String(pick(r, "MMSI") || ""),
    name: normName(pick(r, "SHIPNAME")),
    lat: Number(pick(r, "LAT")), lon: Number(pick(r, "LON")),
    sog: pick(r, "SPEED") != null ? Number(pick(r, "SPEED")) / 10 : null,
    cog: pick(r, "COURSE") != null ? Number(pick(r, "COURSE")) : null,
    heading: [null, undefined, 511, "511"].includes(pick(r, "HEADING")) ? null : Number(pick(r, "HEADING")),
    status: pick(r, "STATUS") ?? null,
    time: pick(r, "TIMESTAMP") ? new Date(String(pick(r, "TIMESTAMP")).replace(" ", "T") + (String(pick(r, "TIMESTAMP")).endsWith("Z") ? "" : "Z")).toISOString() : null,
    source: "MarineTraffic",
  })).filter((v) => Number.isFinite(v.lat) && Number.isFinite(v.lon));
}

// One vessel from Open Waters' REST snapshot (/v1/vessels, GeoJSON) -> an AISstream-shaped position
// message, so it goes through the same code as the stream.
function snapshotToAisMessage(f) {
  const p = (f && f.properties) || {}, [lon, lat] = (f && f.geometry && f.geometry.coordinates) || [];
  if (!p.mmsi || !Number.isFinite(lat) || !Number.isFinite(lon) || !p.seen) return null;
  return {
    MessageType: "PositionReport",
    MetaData: { MMSI: p.mmsi, ShipName: p.name || "", latitude: lat, longitude: lon, time_utc: p.seen },
    Message: { PositionReport: { Latitude: lat, Longitude: lon, Sog: p.sog, Cog: p.cog, TrueHeading: p.heading, NavigationalStatus: p.nav_status ?? p.status } },
  };
}

// One AIS websocket message in AISstream's format (Open Waters /v0/stream) -> common shape (or null).
function parseAisMessage(msg) {
  const meta = msg && msg.MetaData;
  const body = msg && msg.Message && (msg.Message.PositionReport || msg.Message.StandardClassBPositionReport);
  if (!meta || !body) return null;
  const heading = body.TrueHeading;
  return {
    mmsi: String(meta.MMSI),
    name: normName(meta.ShipName),
    lat: Number(body.Latitude ?? meta.latitude), lon: Number(body.Longitude ?? meta.longitude),
    // AIS "not available": speed 102.3 kn (1023), course 360, heading 511. A boat "at 102.3 kn"
    // would get arrival estimates from that speed.
    sog: body.Sog == null || body.Sog >= 102.2 ? null : body.Sog, cog: body.Cog == null || body.Cog >= 360 ? null : body.Cog,
    heading: heading == null || heading === 511 ? null : heading,
    status: body.NavigationalStatus ?? null,
    time: meta.time_utc ? new Date(String(meta.time_utc).replace(/ \+0000 UTC$/, "Z").replace(" ", "T").replace(/(\.\d{3})\d*/, "$1")).toISOString() : new Date().toISOString(),
    source: "AIS",
  };
}

// Folds one AISstream message into state = { known: {mmsi: name}, fixes: {mmsi: fix} }.
// Many position messages arrive with an empty ShipName, so once an MMSI has been seen with a
// GG ferry name (in a position or ShipStaticData message) its nameless fixes count too.
// Returns true when a GG fix was recorded.
function applyAisMessage(state, msg, extra = []) {
  const meta = msg && msg.MetaData;
  const stat = msg && msg.Message && msg.Message.ShipStaticData;
  if (meta && stat) {
    const mmsi = String(meta.MMSI), name = normName(stat.Name || meta.ShipName);
    if (isGgVessel(name, mmsi, extra)) state.known[mmsi] = name;
    return false;
  }
  const v = parseAisMessage(msg);
  if (!v) return false;
  if (v.name && isGgVessel(v.name, v.mmsi, extra)) state.known[v.mmsi] = v.name;
  if (!(v.mmsi in state.known) && !extra.includes(v.mmsi)) return false;
  // The name a boat broadcasts can come through garbled ("MARIN BA-0", 20 Dec): once its MMSI is
  // known, it goes by its fleet name.
  if (state.known[v.mmsi] && !GG_FLEET.includes(v.name)) v.name = state.known[v.mmsi];
  v.name ||= state.known[v.mmsi] || "";
  const prev = state.fixes[v.mmsi];
  if (prev && Date.parse(v.time) < Date.parse(prev.time)) return false; // an older report (a snapshot replay)
  // Remember where the boat last stopped and when it started moving again, so the tracker can
  // tell which terminal a boat left from and whether it left before a sailing's departure time.
  if (v.sog == null) { v.stopAt = prev?.stopAt || null; v.movingSince = prev?.movingSince; } // speed not available: no news
  else if (v.sog < MOVING_KN) v.stopAt = { lat: v.lat, lon: v.lon, time: v.time };
  else {
    v.stopAt = prev?.stopAt || null;
    v.movingSince = prev && (prev.sog == null || prev.sog >= MOVING_KN) && prev.movingSince ? prev.movingSince : v.time;
  }
  state.fixes[v.mmsi] = v;
  return true;
}

// SF Bay Ferry's boats also broadcast AIS. 511 still says which boat is on which sailing; AIS only
// gives a fresher position for a boat 511 has already named (see siriVessels). The listener learns
// further names from 511's reports, so this list is just a start.
const SB_FLEET = ["ARGO", "BAY BREEZE", "CARINA", "CETUS", "DELPHINUS", "DORADO", "GEMINI", "HYDRUS", "INTINTOLI", "KARL", "LYRA", "MARE ISLAND",
  "PERALTA", "PISCES", "PYXIS", "SCORPIO", "TAURUS", "VELA", "WOODSTOCK", "ZALOPHUS"];
// The whole Bay its routes cover: South San Francisco up to Vallejo. (Golden Gate's stay in BAY_BOX.)
const AIS_BOX = [[37.60, -122.55], [38.15, -122.20]];
// Folds one AISstream message into state = { known: {mmsi: name}, fixes: {mmsi: fix} } for boats
// whose name is in `names` (normName'd). Returns true when a fix was recorded.
function applyFleetAisMessage(state, msg, names = SB_FLEET) {
  const meta = msg && msg.MetaData;
  const stat = msg && msg.Message && msg.Message.ShipStaticData;
  if (meta && stat) {
    const name = normName(stat.Name || meta.ShipName);
    if (names.includes(name)) state.known[String(meta.MMSI)] = name;
    return false;
  }
  const v = parseAisMessage(msg);
  if (!v || !Number.isFinite(v.lat) || !Number.isFinite(v.lon)) return false;
  if (v.name && names.includes(v.name)) state.known[v.mmsi] = v.name;
  if (!(v.mmsi in state.known)) return false;
  v.name ||= state.known[v.mmsi];
  const prev = state.fixes[v.mmsi];
  if (prev && Date.parse(v.time) < Date.parse(prev.time)) return false;
  state.fixes[v.mmsi] = v;
  return true;
}
// The AIS fix to show for a boat 511 reported at (lat, lon) at `time`: same name, newer, still live,
// and no farther from 511's position than the boat could have sailed since (another vessel can
// share a name like LYRA). Null when 511's own position should stand.
const AT_STOP_KM = 0.8;
const AIS_SLACK_KM = 2, AIS_KM_PER_MIN = 1.3; // ~42 kn
function aisFixFor(name, lat, lon, time, fixes, now = new Date()) {
  const want = normName(name), t0 = Date.parse(time), at = toXY(lat, lon);
  let best = null;
  for (const f of fixes || []) {
    const t = Date.parse(f.time);
    if (normName(f.name) !== want || !(t > t0) || now - t > LIVE_MAX_AGE_MIN * 60000) continue;
    const q = toXY(f.lat, f.lon);
    if (Math.hypot(q[0] - at[0], q[1] - at[1]) > AIS_SLACK_KM + AIS_KM_PER_MIN * (t - t0) / 60000) continue;
    if (!best || t > Date.parse(best.time)) best = f;
  }
  return best;
}

// ---------- Golden Gate rider alerts: ferry sailings replaced by buses ----------
// 511 doesn't say which sailings become buses. Golden Gate's Service Alerts page
// (goldengate.org/service-alerts/) links rider alerts it emails out through GovDelivery, and a
// bus-replacement one lists every sailing as "5:45 AM via bus" or "6:30 AM via ferry" under route
// headings like "Larkspur - San Francisco". We only act on sailings a bulletin names as a bus.
const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ",
  ndash: "\u2013", mdash: "\u2014", minus: "-", hyphen: "-", lsquo: "\u2018", rsquo: "\u2019", sbquo: ",",
  ldquo: "\u201c", rdquo: "\u201d", hellip: "...", bull: "\u2022", middot: "\u00b7", rarr: "\u2192", larr: "\u2190",
  deg: "\u00b0", frac12: "\u00bd", frac14: "\u00bc", frac34: "\u00be", times: "x", copy: "(c)", reg: "", trade: "",
  shy: "", zwnj: "", zwj: "", lrm: "", rlm: "",
};
// HTML entities -> characters. Twice, since some text arrives double-encoded ("&amp;ndash;"). An
// entity we don't know is dropped rather than shown as "&thing;".
function decodeEntities(str) {
  const once = (x) => x.replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]*);/gi, (m, e) => {
    if (e[0] !== "#") return ENTITIES[e] ?? ENTITIES[e.toLowerCase()] ?? " ";
    const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : +e.slice(1);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
  });
  return once(once(String(str ?? "")));
}
// Alert text as the board shows it: entities decoded, invisible and broken characters removed, and
// a dash jammed between two words ("SAUS\u2013SF") written as the plain hyphen used elsewhere ("SF-SAUS").
function tidyText(str) {
  return decodeEntities(str)
    .replace(/[\u00ad\u200b-\u200f\u2028\u2029\u2060\ufeff\ufffd]/g, "")
    .replace(/\u00a0/g, " ")
    .replace(/(?<=[A-Za-z0-9])[\u2010-\u2015\u2212](?=[A-Za-z0-9])/g, "-")
    .replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").trim();
}
function htmlLines(html) {
  return String(html || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d|td|span|strong|b|a)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .split("\n").map(decodeEntities).join("\n")
    .split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
}
// Ferry alerts on goldengate.org's Service Alerts page, under "Ferry Alerts By Route": a section per
// route ("General Ferry Alerts", "Larkspur Ferry", "Angel Island", ...), each with alert items that
// carry GG's alert id (<a name="557">). An alert in several sections is one alert. routes: the
// board's routes, [{ id, terminals: [names] }]; a section goes with the routes serving the terminal
// it names, and "General" ones with every route. -> alerts shaped like parseServiceAlerts'.
function parseGgFerryAlerts(html, routes = []) {
  const s = String(html || "");
  const start = s.indexOf("Ferry Alerts By Route");
  if (start < 0) return [];
  const end = s.indexOf('class="alert-type', start);
  const block = s.slice(start, end > 0 ? end : undefined);
  const text = (h) => htmlLines(String(h).replace(/<(?!br\b)[^>]*>/gi, "")).join(" ").replace(/\s+/g, " ").trim(); // inline tags don't break lines
  const byId = new Map();
  const sections = block.split(/<div class="service-name">/).slice(1);
  for (const sec of sections) {
    const name = text(sec.slice(0, sec.indexOf("</div>")));
    const general = /general/i.test(name);
    const ids = general ? [] : routes.filter((r) => r.terminals.some((t) => t !== "San Francisco" && name.toLowerCase().includes(t.toLowerCase()))).map((r) => r.id);
    if (!general && !ids.length) continue; // a service the board doesn't show (e.g. Oracle Park)
    for (const m of sec.matchAll(/name="(\d+)"><\/a>\s*<div class="alert-item">([\s\S]*?)<\/div>/g)) {
      const [, id, body] = m;
      const paras = [...body.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map((p) => text(p[1])).filter(Boolean);
      const bold = body.match(/<b>([\s\S]*?)<\/b>/);
      const header = bold ? text(bold[1]) : paras[0] || "";
      // "MORE INFO HERE >" is just the link, which the board shows as "More information".
      const description = paras.filter((p) => p !== header).join("\n").replace(/\s*(MORE INFO\s*)?HERE\s*>\s*$/i, "").replace(/^MORE INFO$/i, "").trim();
      const href = decodeEntities((body.match(/href="([^"]+)"/) || [])[1] || "") || null;
      const a = byId.get(id) || { id: `gg-${id}`, header: tidyText(header), description: tidyText(description), url: href, effect: null, periods: [], informed: null, source: "goldengate.org" };
      // General = every route (no informed entities); otherwise the routes of every section it's in.
      a.informed = general || a.informed?.length === 0 ? [] : [...(a.informed || []), ...ids.map((route) => ({ agency: null, route, stop: null }))];
      byId.set(id, a);
    }
  }
  return [...byId.values()].filter((a) => a.header);
}
// 511's alerts plus GG's own, without the ones both publish (same headline).
function mergeAlerts(a511, gg) {
  const norm = (h) => String(h || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const seen = new Set(a511.map((a) => norm(a.header)));
  return [...a511, ...gg.filter((a) => !seen.has(norm(a.header)))];
}

// Bulletin links the page has shown, kept for BULLETIN_KEEP_H after it drops them: on 30 Dec Golden
// Gate took the Larkspur bus bulletin off the page overnight while its alert still said "replaced by
// bus until 12:35 PM", and the board went back to showing ferries. A bulletin only applies to the
// day it names, and one still on the page is read after the remembered ones, so it wins.
// remembered: { url: first seen (ms) } -> { remembered, urls }
const BULLETIN_KEEP_H = 36;
function rememberBulletins(remembered = {}, pageLinks = [], now = Date.now()) {
  const kept = {};
  for (const [u, at] of Object.entries(remembered || {})) if (now - at < BULLETIN_KEEP_H * 3600000) kept[u] = at;
  for (const u of pageLinks) kept[u] = kept[u] ?? now;
  const onPage = new Set(pageLinks);
  const urls = [...Object.keys(kept).filter((u) => !onPage.has(u)), ...pageLinks].slice(-12);
  return { remembered: kept, urls };
}
// Rider-alert bulletin links on goldengate.org's Service Alerts page.
function bulletinLinks(html) {
  const re = /https:\/\/content\.govdelivery\.com\/accounts\/CAGOLDEN\/bulletins\/[0-9a-z]+/gi;
  return [...new Set(String(html || "").match(re) || [])];
}
// -> { month, day, sailings: [{ from, to, dep, mode }], pickups: [{ terminal, at }], maxMin } or null.
// terminals: known terminal names, to read "Bus pickup location in San Francisco Embarcadero & Washington".
// Inline tags don't end a line: GG bolds words mid-line ("7:15 AM delayed <strong>departure to 7:30
// AM</strong> via bus", "Sausalito service <strong>CANCELED</strong> through noon").
const inlineFree = (html) => String(html || "").replace(/<\/?(span|strong|b|em|i|u|font|a)\b[^>]*>/gi, "");
function parseBusBulletin(html, terminals = []) {
  const lines = htmlLines(inlineFree(html));
  const dateLine = lines.find((l) => /rider alert/i.test(l) && !/sent this bulletin/i.test(l) && /\b\d{1,2}\/\d{1,2}\b/.test(l));
  const dm = dateLine && dateLine.match(/\b(\d{1,2})\/(\d{1,2})\b/);
  if (!dm) return null; // no date, no way to know which day it means: ignore it
  const sailings = [];
  let route = null;
  // "Golden Gate Ferry service is cancelled tomorrow until 12:35pm ... see morning bus schedule below"
  // (30 Dec): the times listed after it are buses, with no "via bus", and every ferry before that
  // time is off. -> ferryOffUntil (minutes).
  const offM = lines.join(" ").match(/ferry service is cancell?ed[^.]*?\buntil\s+(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m/i);
  const ferryOffUntil = offM ? (+offM[1] % 12 + (/p/i.test(offM[3]) ? 12 : 0)) * 60 + +(offM[2] || 0) : null;
  for (const l of lines) {
    if (/^back to regular ferry service/i.test(l)) { route = null; continue; }
    const head = l.match(/^([A-Za-z][A-Za-z .']*?)\s+[-\u2013\u2014]\s+([A-Za-z][A-Za-z .']*?)$/);
    if (head) { route = { from: head[1].trim(), to: head[2].trim() }; continue; }
    if (ferryOffUntil != null && route) {
      const bare = l.match(/^(\d{1,2}):(\d{2})\s*([AP])\.?\s*M\.?$/i);
      if (bare) { sailings.push({ ...route, dep: (+bare[1] % 12 + (bare[3].toUpperCase() === "P" ? 12 : 0)) * 60 + +bare[2], mode: "bus" }); continue; }
    }
    // "5:45 AM via bus", "6:30 AM ferry", "5:15 PM CANCELLED", "12:10 PM added ferry service",
    // "8:00 AM ferry, departing 8:15, arriving at 9:10 AM".
    const t = l.match(/^(\d{1,2}):(\d{2})\s*([AP])\.?\s*M\.?\s+(.+)$/i);
    if (!t || !route) continue;
    const dep = (+t[1] % 12 + (t[3].toUpperCase() === "P" ? 12 : 0)) * 60 + +t[2], rest = t[4];
    // "via bus" may come after a new time: "9:35AM Delayed to 9:55 AM via bus".
    const mode = /cancel/i.test(rest) ? "cancelled" : /^added\b/i.test(rest) ? "added"
      : ((rest.match(/^(?:(?:via|by)\s+)?(bus|ferry)\b/i) || rest.match(/\b(?:via|by)\s+(bus|ferry)\b/i) || [])[1] || "").toLowerCase();
    if (!mode) continue;
    // A stated time after the listed one, within 12 hours of it ("arriving at 9:10" has no AM/PM).
    const later = (re) => { const m = rest.match(re); if (!m) return null; const x = (+m[1] % 12) * 60 + +m[2]; return [x, x + 720].find((v) => v >= dep) ?? null; };
    // When it leaves instead: "departing 8:15", "Delayed to 9:55 AM", "delayed departure to 7:40",
    // "Departs earlier at 5:10pm". AM/PM if given, else the reading nearest the listed time.
    // "3pm" with no minutes counts only with its am/pm.
    const mv = rest.match(/(?:delayed(?:\s+departure)?\s+to|depart(?:ing|s|ure)?(?:\s+(?:earlier|later))?(?:\s+(?:at|to))?)\s+(\d{1,2})(?::(\d{2}))?\s*([ap])?\.?\s*m?\b/i);
    const moved = mv && (mv[2] != null || mv[3]) ? mv : null;
    const at = moved && (+moved[1] % 12) * 60 + +(moved[2] || 0);
    // A stated AM/PM that puts it more than 6 hours off is a typo ("6:30 AM delayed departure to 6:45
    // PM via bus", 29 Dec): the nearer reading.
    const near12 = [at, at + 720].sort((a, b) => Math.abs(a - dep) - Math.abs(b - dep))[0];
    const stated = moved && moved[3] ? at + (/p/i.test(moved[3]) ? 720 : 0) : null;
    // "departs 5 minutes earlier", "departs 20 minutes earlier via bus": relative to the listed time.
    const rel = rest.match(/depart\w*\s+(\d{1,3})\s+min(?:ute)?s?\s+(earlier|later)/i);
    const leaves = moved ? (stated != null && Math.abs(stated - dep) <= 360 ? stated : near12) : rel ? dep + (/earlier/i.test(rel[2]) ? -1 : 1) * +rel[1] : null;
    const arr = later(/arriv(?:ing|es)?\s+(?:in\s+[A-Za-z .]+?\s+)?(?:at\s+)?(\d{1,2}):(\d{2})/i);
    sailings.push({ ...route, dep, mode, ...(leaves != null ? { leaves } : {}), ...(arr != null ? { arr } : {}) });
  }
  const pickups = [];
  for (const l of lines) {
    const p = l.match(/bus pick-?up(?: location)?\s+(?:in|at)\s+(.+)$/i);
    if (!p) continue;
    const term = terminals.find((n) => p[1].toLowerCase().startsWith(n.toLowerCase()));
    pickups.push(term ? { terminal: term, at: p[1].slice(term.length).replace(/^[\s:,-]+/, "").replace(/^(is\s+)?at\s+/i, "") } : { terminal: null, at: p[1] });
  }
  const mm = lines.join(" ").match(/up to (\d+) minutes/i);
  return { month: +dm[1], day: +dm[2], sailings, pickups, maxMin: mm ? +mm[1] : null, ...(ferryOffUntil != null ? { ferryOffUntil } : {}) };
}
// Rider alerts written out on goldengate.org's Service Alerts page itself, not only in a linked
// bulletin (Monday 12/21's Tiburon bus list was on the page alone). An alert can cover several days
// ("1. Rider Alert! Sunday, 12/20 ... 2. Rider Alert! Monday, 12/21 ..."): one bulletin per day.
function pageRiderAlerts(html, terminals = [], url = null) {
  const out = [], seen = new Set(); // the same alert sits under every route it concerns
  for (const m of String(html || "").matchAll(/<div class="alert-item">([\s\S]*?)<\/div>/g)) {
    for (const part of m[1].split(/(?=<p>(?:\s|&nbsp;)*(?:\d+\.\s*)?Rider Alert)/i)) {
      if (!/Rider Alert/i.test(part)) continue;
      const b = parseBusBulletin(part, terminals);
      const k = b && JSON.stringify([b.month, b.day, b.sailings]);
      if (b && b.sailings.length && !seen.has(k)) { seen.add(k); out.push({ ...b, url: (part.match(/href="(https:\/\/content\.govdelivery\.com[^"?]+)/) || [])[1] || url }); }
    }
  }
  return out;
}
// Whole routes Golden Gate has cancelled for a day, from its alert headlines and text:
// "12/29 GGFERRY ANGEL ISLAND, TIB, SAUS SERVICE CANCELLED", "All Angel Island, Tiburon and Sausalito
// service is cancelled." (the 29 December storm; the board kept showing those ferries). Read
// narrowly, since a route wrongly shown as cancelled is worse than none: the sentence must say
// "service ... cancelled", name nothing but terminals (abbreviations like TIB, SAUS count), and
// carry no times or "some"/"trips" ("The Larkspur route will be replaced by bus and have some
// cancelled trips" cancels nothing). San Francisco is never cancelled whole.
// -> [{ month, day, cancelAll: [terminal names], sailings: [], pickups: [], maxMin: null, url }]
function routeCancellations(alerts, terminals = []) {
  const out = [];
  const names = terminals.filter((n) => !/^san francisco/i.test(n));
  const match = (tok) => {
    const t = tok.toLowerCase().replace(/[^a-z ]/g, "").replace(/\s+/g, " ").trim();
    if (!t) return "";
    return names.find((n) => n.toLowerCase() === t || (t.length >= 3 && n.toLowerCase().startsWith(t))) || null;
  };
  for (const a of alerts || []) {
    // Not the bulletin's "sent this bulletin at 12/29/2026 04:24 PM" (a full date is never the service day).
    const text = `${a.header || ""}. ${a.description || ""}`.split("\n").filter((l) => !/sent this bulletin/i.test(l)).join("\n");
    // Every day it names: "12/29 & 12/30 ... SERVICE CANCELED" is both days.
    const dates = [...new Map([...text.matchAll(/\b(\d{1,2})\/(\d{1,2})\b(?!\/\d)/g)].map((m) => [`${+m[1]}/${+m[2]}`, [+m[1], +m[2]]])).values()];
    if (!dates.length) continue;
    for (const sentence of text.split(/[.!;\n]+/)) {
      if (!/\bservice\b/i.test(sentence) || !/\bcancell?ed\b/i.test(sentence)) continue;
      // "through noon", "until 12:35pm": cancelled up to then (30 Dec: Sausalito "CANCELED through noon").
      const cut = sentence.match(/\b(?:through|until|till)\s+(noon|(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\b)/i);
      const until = !cut ? null : /noon/i.test(cut[1]) ? 720 : (+cut[2] % 12 + (/p/i.test(cut[4]) ? 12 : 0)) * 60 + +(cut[3] || 0);
      const rest = cut ? sentence.replace(cut[0], " ") : sentence;
      if (/\b(some|trips?|sailings?|departures?|after|before|until|through|between|delayed|may|bus)\b|\d{1,2}:\d{2}|\d\s*[ap]\.?m\b/i.test(rest)) continue;
      const lead = rest.slice(0, rest.search(/\bservice\b/i))
        .replace(/\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/g, " ")
        .replace(/\b(all|ggferry|golden gate|ferry|ferries|the|routes?|monday|tuesday|wednesday|thursday|friday|saturday|sunday|rider alert)\b/gi, " ");
      const toks = lead.split(/,|&|\band\b/i).map((x) => x.trim()).filter(Boolean);
      const hit = toks.map(match);
      if (!toks.length || hit.some((h) => h === null)) continue; // a word we can't place: leave it
      const cancelAll = [...new Set(hit.filter(Boolean))];
      if (!cancelAll.length) continue;
      // A time limit belongs to the last day the sentence names ("cancelled for Tuesday, December 29 and
      // through noon on Wednesday, December 30" is all Tuesday and Wednesday morning); the header's
      // dates otherwise.
      for (const [month, day] of dates) {
        const last = dates.length > 1 && month === dates.at(-1)[0] && day === dates.at(-1)[1];
        out.push({ month, day, cancelAll, until: until != null && (dates.length === 1 || last) ? until : null, src: a.src || "page", sailings: [], pickups: [], maxMin: null, url: a.url || null });
      }
    }
  }
  // A bulletin's own words beat a headline's for the same day: the page's "12/29 & 12/30 ... SERVICE
  // CANCELED" has no "through noon", its 12/30 bulletin does.
  const byDay = (x) => `${x.month}/${x.day}`;
  const bulletinDays = new Set(out.filter((x) => x.src === "bulletin").map(byDay));
  return out.filter((x) => x.src === "bulletin" || !bulletinDays.has(byDay(x)));
}
// "The Larkspur route will be replaced by bus until 12:35 PM" (Golden Gate's 511 alert, 30 Dec, after
// the bulletin with the bus times left its page): every sailing calling there before that time is a
// bus, times as the ferry's. A bulletin with the bus times, read after, replaces these.
// -> [{ month, day, busUntil, busTerminals, sailings: [], pickups: [], maxMin: null, url }]
function routeBusUntil(alerts, terminals = []) {
  const out = [];
  const names = terminals.filter((n) => !/^san francisco/i.test(n));
  for (const a of alerts || []) {
    const text = `${a.header || ""}. ${a.description || ""}`;
    const dates = [...new Map([...text.matchAll(/\b(\d{1,2})\/(\d{1,2})\b(?!\/\d)/g)].map((m) => [`${+m[1]}/${+m[2]}`, [+m[1], +m[2]]])).values()];
    if (!dates.length) continue;
    for (const m of text.matchAll(/\b([A-Za-z][A-Za-z .]*?)\s+route\s+will\s+be\s+replaced\s+(?:by\s+)?bus(?:es)?\b[^.]*?\buntil\s+(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m/gi)) {
      const word = m[1].replace(/^.*\b(the)\s+/i, "").trim().toLowerCase();
      const term = names.find((n) => n.toLowerCase() === word || n.toLowerCase().startsWith(word));
      if (!term) continue;
      const [month, day] = dates.at(-1); // "...on Tuesday, December 29 and ... until 12:35 PM on Wednesday": the last day named
      out.push({ month, day, busUntil: (+m[2] % 12 + (/p/i.test(m[4]) ? 12 : 0)) * 60 + +(m[3] || 0), busTerminals: [term], sailings: [], pickups: [], maxMin: null, url: a.url || null });
    }
  }
  return out;
}
// What the bulletins for a built schedule's day say about its sailings.
// -> { buses: key -> { from, to, dep, sched, pickup, maxMin, url }, changes: key -> { mode, ... } }
// key: sailingRowKey, one row of the board (a loop trip is several rows with one trip id).
// buses: sailings run by bus; dep is when the bus leaves (a bus can leave later than the ferry it
// replaces), sched the ferry's time. changes: "cancelled" sailings, and "ferry" sailings the bulletin
// gives another time for ({ dep, arr } as stated). A listed time that is in the timetable is that
// sailing; one that isn't goes with the nearest sailing the bulletin leaves unlisted, in the same
// direction, within BULLETIN_SHIFT_MIN. "Added" service has no sailing to go with and is left out.
const BULLETIN_SHIFT_MIN = 25;
const sailingRowKey = (t) => `${t.tripId}|${t.dep}|${t.stops.at(-1)}`;
function bulletinChanges(schedule, bulletins) {
  const buses = {}, changes = {};
  if (!schedule) return { buses, changes };
  const month = +schedule.serviceDate.slice(4, 6), day = +schedule.serviceDate.slice(6, 8);
  const norm = (n) => terminalName(n).toLowerCase();
  for (const b of bulletins) {
    if (b.month !== month || b.day !== day) continue;
    // A route run by bus up to a time (routeBusUntil): its sailings before then, at the ferry's times.
    if (b.busTerminals?.length) {
      const hit = new Set(b.busTerminals.map(norm));
      for (const r of schedule.routes) for (const d of r.directions) for (const t of d.trips) {
        const k = sailingRowKey(t);
        if (t.dep <= b.busUntil && !changes[k] && [d.from, ...t.stops].some((n) => hit.has(norm(n)))) buses[k] = { from: d.from, to: t.stops.at(-1), sched: t.dep, url: b.url || null, dep: t.dep, pickup: null, maxMin: null, approx: true }; // "until 12:35 PM" includes the 12:35 (its bulletin listed a 12:35 bus)
      }
      continue;
    }
    // A whole route cancelled (routeCancellations): every sailing calling at one of its terminals.
    if (b.cancelAll?.length) {
      const hit = new Set(b.cancelAll.map(norm));
      for (const r of schedule.routes) for (const d of r.directions) for (const t of d.trips) {
        const k = sailingRowKey(t);
        if (b.until != null && t.dep >= b.until) continue; // "through noon": the afternoon runs
        if (!buses[k] && [d.from, ...t.stops].some((n) => hit.has(norm(n)))) changes[k] = { from: d.from, to: t.stops.at(-1), sched: t.dep, url: b.url || null, mode: "cancelled", dep: t.dep };
      }
      continue;
    }
    const dirs = new Map();
    for (const s of b.sailings) { const k = `${norm(s.from)}|${norm(s.to)}`; if (!dirs.has(k)) dirs.set(k, []); dirs.get(k).push(s); }
    for (const [k, listed] of dirs) {
      const trips = [];
      for (const r of schedule.routes) for (const d of r.directions) for (const t of d.trips) if (`${norm(d.from)}|${norm(t.stops.at(-1))}` === k) trips.push({ t, from: d.from });
      const pairs = [], free = new Set(trips);
      const rest = listed.filter((s) => {
        if (s.mode === "added") return false;
        const hit = [...free].find((x) => x.t.dep === s.dep);
        if (hit) { free.delete(hit); pairs.push([s, hit]); }
        return !hit;
      });
      // A bulletin replacing the morning's ferries with its own bus timetable (30 Dec) pairs a bus with
      // a ferry further away (the 8:10 bus for the 8:40 ferry).
      const window = b.ferryOffUntil != null ? 35 : BULLETIN_SHIFT_MIN;
      for (const s of rest) {
        const near = [...free].filter((x) => b.ferryOffUntil == null || x.t.dep <= b.ferryOffUntil).map((x) => [Math.abs(x.t.dep - s.dep), x]).filter(([gap]) => gap <= window).sort((a, b) => a[0] - b[0])[0];
        if (near) { free.delete(near[1]); pairs.push([s, near[1]]); }
      }
      // ...and every ferry before its time that no bus stands for is cancelled.
      if (b.ferryOffUntil != null) for (const x of free) if (x.t.dep < b.ferryOffUntil) pairs.push([{ mode: "cancelled", dep: x.t.dep }, x]);
      for (const [s, { t, from }] of pairs) {
        const base = { from, to: t.stops.at(-1), sched: t.dep, url: b.url || null };
        if (s.mode === "bus") {
          const pickup = b.pickups.find((p) => p.terminal && norm(p.terminal) === norm(from));
          buses[sailingRowKey(t)] = { ...base, dep: s.leaves ?? s.dep, pickup: pickup ? pickup.at : null, maxMin: b.maxMin };
        } else if (s.mode === "cancelled") { changes[sailingRowKey(t)] = { ...base, mode: "cancelled", dep: t.dep }; delete buses[sailingRowKey(t)]; } // replaces an earlier stand-in bus (routeBusUntil)
        else if (s.mode === "ferry") {
          const dep = s.leaves ?? s.dep, arr = s.arr ?? null;
          if (dep !== t.dep || (arr != null && arr !== t.arr)) changes[sailingRowKey(t)] = { ...base, mode: "ferry", dep, arr };
        }
      }
    }
  }
  return { buses, changes };
}
const busReplacements = (schedule, bulletins) => bulletinChanges(schedule, bulletins).buses;

// ---------- live vessels against the schedule ----------
// Matches each live boat to the trip it is running (by its position on the trip's GTFS shape and
// its course), estimates arrival from distance left along the shape and its speed, then follows
// the GTFS block to the boat's next departure. 511 publishes no GF real-time, so this is the
// only lateness signal there is.
const DOCKED_HOLD_MIN = 30; // a boat silent at the dock keeps its next sailing this long
const LIVE_MAX_AGE_MIN = 10; // older fixes of boats not under way aren't matched to sailings; the board shows them as last reported
// A moving boat not heard for this long is shown as "last reported". Open Waters (AISHub) reports
// each boat about every 5 minutes and a minute or two late, so 5 marked boats stale between reports.
const STALE_UNDERWAY_MIN = 9;
// AIS goes quiet for long stretches on some runs (e.g. out of Larkspur). A moving boat's last fix is
// still matched to the run it was on for this long, judged as of when it was reported.
const MATCH_UNDERWAY_MAX_MIN = 30;
const MOVING_KN = 1.5;
// Below this a boat is in a slow zone (the Larkspur channel, docking): its speed then says little
// about the rest of the run, so arrival estimates use the timetable's pace instead.
const CRUISE_KN = 15;
const paceKmPerMin = (v, t, line) => (v.sog >= CRUISE_KN ? (v.sog * 1.852) / 60 : line.total / Math.max(1, t.arr - t.dep));
const DOCKING_MIN = 2;       // slowing down and tying up after the last cruising-speed stretch
const TURNAROUND_MIN = 5;    // minimum time at the dock between arrival and the next departure
const LAT0 = 37.85;
const toXY = (lat, lon) => [lon * Math.cos(LAT0 * Math.PI / 180) * 111.32, lat * 110.57]; // km
const angleOff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

const shapeCache = new WeakMap();
function shapeLines(g) {
  if (shapeCache.has(g)) return shapeCache.get(g);
  const by = {};
  for (const p of g.shapes || []) (by[p.shape_id] ||= []).push(p);
  const lines = {};
  for (const [id, pts] of Object.entries(by)) {
    pts.sort((a, b) => Number(a.shape_pt_sequence) - Number(b.shape_pt_sequence));
    const xy = pts.map((p) => toXY(Number(p.shape_pt_lat), Number(p.shape_pt_lon)));
    const cum = [0];
    for (let i = 1; i < xy.length; i++) cum.push(cum[i - 1] + Math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]));
    if (xy.length > 1) lines[id] = { xy, cum, total: cum[cum.length - 1] };
  }
  shapeCache.set(g, lines);
  return lines;
}

// Nearest point on a polyline at or beyond minAlong km: distance off it, distance along it, and the
// line's bearing there. (minAlong keeps a loop's later stops from snapping to its start.) With a
// course, only stretches running within 60° of it count: a round trip passes some places twice in
// different directions (in to Tiburon from SF, then out to Angel Island), and the nearest stretch
// may be the wrong one.
function project(line, p, minAlong = 0, course = null) {
  let best = null;
  for (let i = 1; i < line.xy.length; i++) {
    if (line.cum[i] < minAlong) continue;
    const [ax, ay] = line.xy[i - 1], [bx, by] = line.xy[i];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    if (course != null && len2 && angleOff(course, (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360) > 60) continue;
    const t = len2 ? Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / len2)) : 0;
    const d = Math.hypot(p[0] - (ax + t * dx), p[1] - (ay + t * dy));
    if (!best || d < best.d) best = { d, along: line.cum[i - 1] + t * Math.sqrt(len2), bearing: (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360 };
  }
  return best;
}

// The gate a boat tied up at a terminal is at: the nearest of that terminal's gates, if it is within
// 300 m and clearly (30 m+) nearer than the next one. Null when the feed can't tell them apart.
function gateAt(gates, terminal, xy) {
  const near = (gates || []).filter((g) => g.terminal === terminal)
    .map((g) => { const p = toXY(g.lat, g.lon); return [g.gate, Math.hypot(p[0] - xy[0], p[1] - xy[1])]; })
    .sort((a, b) => a[1] - b[1]);
  if (!near.length || near[0][1] > 0.3) return null;
  if (near.length > 1 && near[1][1] - near[0][1] < 0.03) return null;
  return near[0][0];
}

// A sailing as riders know it, stable across timetable reloads (GTFS trip and block ids aren't).
const sailingKey = (t) => `${t.from}>${t.to}@${t.dep}`;
// The boat that has run this sailing on most past days, if it did on at least half of them and twice.
function usualBoat(usual, key) {
  const seen = usual.get(key);
  if (!seen) return null;
  const total = Object.values(seen).reduce((a, b) => a + b, 0);
  const [mmsi, n] = Object.entries(seen).sort((a, b) => b[1] - a[1])[0] || [];
  return n >= 2 && n * 2 >= total ? mmsi : null;
}
// usual from past days' logs: [{ runs: { tripId: { mmsi, key } } }] -> Map key -> { mmsi: days }.
function usualBoats(days) {
  const usual = new Map();
  for (const d of days) for (const r of Object.values(d?.runs || {})) {
    if (!r?.key || !r.mmsi) continue;
    const seen = usual.get(r.key) || {};
    seen[r.mmsi] = (seen[r.mmsi] || 0) + 1;
    usual.set(r.key, seen);
  }
  return usual;
}

// The last n dates before ymd (YYYYMMDD) of the same kind (weekday, Saturday, Sunday): GG runs a
// different timetable, and different boats, on each.
function sameKindDates(ymd, n) {
  const day = (d) => d.getUTCDay(), kind = (w) => (w === 0 ? 0 : w === 6 ? 6 : 1);
  const d = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)));
  const want = kind(day(d)), out = [];
  for (let k = 1; out.length < n && k <= n * 7; k++) {
    const x = new Date(d - k * 86400000);
    if (kind(day(x)) === want) out.push(x.toISOString().slice(0, 10).replace(/-/g, ""));
  }
  return out;
}
// The day's log of sailings, updated from the tracker's ran map: each trip and the boat seen on it.
// A claim the tracker has since dropped (it went to another boat, or the boat can't have run it)
// comes out; ones it has only aged out of memory stay.
function logRuns(log, ran, now = Date.now()) {
  const out = { ...log };
  for (const [id, r] of Object.entries(out)) if (!ran.has(id) && now - Date.parse(r.at) < (RAN_KEEP_MIN - 1) * 60000) delete out[id];
  for (const [id, r] of ran) out[id] = { mmsi: r.mmsi, name: r.name || "", key: r.key || null, block: r.block || null, at: new Date(r.at).toISOString() };
  return out;
}

// Is any sailing under way, or leaving or arriving within padMin? The recorder does nothing outside
// those times (evenings after the last boat, gaps in the timetable).
function sailingNear(schedule, now = new Date(), padMin = 15) {
  const { minutes } = pacificNow(now);
  return (schedule?.routes || []).some((r) => r.directions.some((d) => d.trips.some((t) => {
    const m = t.dep >= 1440 && minutes < 240 ? minutes + 1440 : minutes; // after-midnight trips
    return m >= t.dep - padMin && m <= t.arr + padMin;
  })));
}

// SF Bay Ferry's runs, as its own feed reports them: the boat on each sailing, noted while the
// sailing is under way (the feed forgets it afterwards). runs: { tripId: { name, at } }, changed in
// place. Returns whether anything changed.
function noteSbRuns(runs, boats, now = new Date()) {
  let changed = false;
  for (const v of boats) {
    const id = v.trip?.tripId;
    if (!id || v.stale || v.trip.assumed || !v.name) continue;
    if (runs[id]?.name === v.name) continue;
    runs[id] = { name: v.name, at: now.toISOString() };
    changed = true;
  }
  return changed;
}

// A request budget per fixed window (Swiftly allows 180 requests per 15 min): state is
// { window, used } as stored; returns whether n more requests fit, and the state to store.
function budgetStep(state, now, n, limit, windowMs) {
  const window = Math.floor(now / windowMs) * windowMs;
  const used = state && state.window === window ? state.used || 0 : 0;
  if (used + n > limit) return { ok: false, next: { window, used } };
  return { ok: true, next: { window, used: used + n } };
}

// Two writers (the board's function and the sailing recorder) each hold a copy of the day's log.
// Merge ours into what's stored: the later claim on a trip wins; one we dropped goes only if the
// stored copy is still that same claim.
function mergeLogs(theirs, ours, dropped = {}) {
  const out = { ...theirs };
  for (const [id, r] of Object.entries(ours)) if (!out[id] || Date.parse(r.at) >= Date.parse(out[id].at)) out[id] = r;
  for (const [id, r] of Object.entries(dropped)) if (out[id] && out[id].mmsi === r.mmsi && out[id].at === r.at && !(id in ours)) delete out[id];
  return out;
}

// Index of the last stop riders can get off at, going no further than a hop that runs empty.
function passengerEnd(f) {
  let end = 0;
  for (let j = 1; j < f.stops.length; j++) {
    if (f.empty?.[j - 1]) break;
    if (!f.off || f.off[j]) end = j;
  }
  return end || f.stops.length - 1;
}

// A shape cut short at the last of the given stop positions (found in order along it).
function cutLine(line, stopXys) {
  if (!line) return line;
  let along = 0;
  for (const xy of stopXys.slice(1)) if (xy) along = project(line, xy, along)?.along ?? along;
  if (!(along > 0) || along >= line.total) return line;
  const xy = [], cum = [];
  for (let i = 0; i < line.xy.length && line.cum[i] < along; i++) { xy.push(line.xy[i]); cum.push(line.cum[i]); }
  const i = xy.length, f = (along - line.cum[i - 1]) / (line.cum[i] - line.cum[i - 1]);
  const [ax, ay] = line.xy[i - 1], [bx, by] = line.xy[i];
  xy.push([ax + f * (bx - ax), ay + f * (by - ay)]); cum.push(along);
  return { xy, cum, total: along };
}

// g: loaded GTFS; schedule: buildSchedule(g); vessels: fixes in the common shape.
// memory (Map mmsi -> block) carries block assignments between calls so docked boats keep theirs.
// ran (Map tripId -> { mmsi, name, at }) remembers which boat was seen sailing each trip: once a
// boat has run a trip, no other boat can be matched to it (GG often swaps boats between blocks, so
// the timetable's block isn't always the boat that sails it).
const RAN_KEEP_MIN = 6 * 60;
const EARLY_DEP_MIN = 5, MAX_KM_PER_MIN = 1.2; // boats leave at most a few minutes early, and none tops ~39 kn
const FIRST_LOOKAHEAD_MIN = 60; // a boat heading in is matched to a terminal's first sailing this far ahead
const MAX_MATCH_LATE_MIN = 25; // a boat further behind than this is treated as not on that run
// skip: tripIds no boat can be on (sailings Golden Gate has replaced with buses).
// usual (Map sailingKey -> { mmsi: days seen running it }, from past days' logs): the boat that
// normally runs each sailing, our best guess when today's data is thin.
// usualOut (optional, {}): filled with tripId -> the MMSI that usually runs each sailing (usualBoat),
// for the board to name as a guess where no boat is seen on it yet.
function trackVessels(g, schedule, vessels, now = new Date(), memory = new Map(), ran = new Map(), skip = new Set(), usual = new Map(), usualOut = null) {
  for (const [id, r] of ran) if (now - r.at > RAN_KEEP_MIN * 60000) ran.delete(id);
  const ranByOther = (tripId, mmsi) => { const r = ran.get(tripId); return !!r && r.mmsi !== mmsi; };
  const { minutes } = pacificNow(now);
  const lines = shapeLines(g);
  const terminals = {};
  for (const s of g.stops) terminals[terminalName(s.stop_name)] ||= toXY(Number(s.stop_lat), Number(s.stop_lon));
  // Whole trips (a multi-stop trip appears as several legs on the board; track it once).
  const whole = new Map();
  for (const r of schedule.routes) for (const d of r.directions) for (const t of d.trips) {
    if (whole.has(t.tripId)) continue;
    const f = t.full || { stops: t.stops, times: [[t.dep, t.dep], [t.arr, t.arr]], gate: t.gate, gates: [t.gate, t.arrGate ?? null] };
    // Track a trip only as far as riders can go on it: past its last drop-off, or across a hop that
    // runs empty (Tiburon -> Larkspur), the boat is repositioning, and a boat bound for Larkspur
    // shouldn't fit an SF -> Tiburon sailing because the timetable carries on there empty.
    const n = passengerEnd(f);
    const stops = f.stops.slice(0, n + 1), times = f.times.slice(0, n + 1), gates = (f.gates || []).slice(0, n + 1);
    const line = n < f.stops.length - 1 ? cutLine(lines[t.shape], stops.map((s) => terminals[s])) : lines[t.shape];
    whole.set(t.tripId, { tripId: t.tripId, route: r.id, block: t.block, shape: t.shape, line, stops, times, gate: f.gate,
      gates, arrGate: gates.at(-1) ?? null,
      dep: times[0][1], arr: times[times.length - 1][0], from: stops[0], to: stops[stops.length - 1] });
  }
  const trips = [...whole.values()].filter((t) => !skip.has(t.tripId));
  // Not a boat seen working another block today (SONOMA, on the Sausalito run all day, was the
  // "usual" boat for Tiburon's 1:15): it can't be in two places.
  if (usualOut) for (const t of trips) { const m = usualBoat(usual, sailingKey(t)); if (m && !(memory.has(m) && t.block && memory.get(m) !== t.block)) usualOut[t.tripId] = m; }
  const byBlock = {};
  for (const t of trips) if (t.block) (byBlock[t.block] ||= []).push(t);
  for (const b of Object.values(byBlock)) b.sort((a, b) => a.dep - b.dep);
  // The boat we'd expect on a sailing before looking at positions: the one on its block today, else
  // the one that usually runs it. Boats do get swapped, but a guess from a single weak fix shouldn't
  // overrule this; it takes a clear sighting (seen leaving on it) to.
  const blockBoat = new Map([...memory].map(([mmsi, b]) => [b, mmsi]));
  const expectedBoat = (t) => (t.block && blockBoat.get(t.block)) || usualBoat(usual, sailingKey(t));
  const nextInBlock = (t, mmsi) => (t.block && byBlock[t.block].find((x) => x.dep > t.dep && !ranByOther(x.tripId, mmsi))) || null;
  const nowFor = (t) => (t.dep >= 1440 && minutes < 240 ? minutes + 1440 : minutes); // after-midnight trips
  const tripOut = (t) => ({ tripId: t.tripId, route: t.route, block: t.block, from: t.from, to: t.to, stops: t.stops, dep: t.dep, arr: t.arr, gate: t.gate, arrGate: t.arrGate, gates: t.gates });

  const nearestTerminal = (xy) => Object.entries(terminals).map(([n, t]) => [n, Math.hypot(t[0] - xy[0], t[1] - xy[1])]).sort((a, b) => a[1] - b[1])[0] || [null, Infinity];
  const all = vessels
    .filter((v) => v.time && Number.isFinite(Date.parse(v.time)))
    .map((v) => {
      const xy = toXY(v.lat, v.lon);
      const [terminal, km] = nearestTerminal(xy);
      const sog = v.sog ?? 0;
      const ageSec = Math.max(0, Math.round((now - Date.parse(v.time)) / 1000));
      const state = sog < MOVING_KN && km < 0.5 ? "docked" : sog < MOVING_KN ? "stopped" : "underway";
      // The terminal it last pulled away from, and the latest it can have left (its first moving fix).
      let departed = null;
      if (v.stopAt && v.movingSince && now - Date.parse(v.stopAt.time) < 90 * 60000) {
        const [dt, dkm] = nearestTerminal(toXY(v.stopAt.lat, v.stopAt.lon));
        const agoMin = (now - Date.parse(v.movingSince)) / 60000;
        // Heading back to where it left from, well after leaving: it has been somewhere and is
        // returning, and the feed missed its stop at the far end. That departure is out of date.
        const course = v.cog ?? v.heading, txy = terminals[dt];
        const toward = txy && (Math.atan2(txy[0] - xy[0], txy[1] - xy[1]) * 180 / Math.PI + 360) % 360;
        const returning = agoMin > 15 && course != null && sog >= 3 && txy && angleOff(course, toward) < 60;
        // It left somewhere between its last stopped fix and its first moving one; after a gap in
        // the feed those can be many minutes apart, so keep both ends.
        const earliestAgoMin = Math.max(agoMin, (now - Date.parse(v.stopAt.time)) / 60000);
        if (dkm < 0.5 && !returning) departed = { terminal: dt, agoMin, earliestAgoMin };
      }
      return { ...v, xy, ageSec, stale: ageSec > (state === "underway" ? STALE_UNDERWAY_MIN : LIVE_MAX_AGE_MIN) * 60,
        nearest: { terminal, km: Math.round(km * 100) / 100 }, state, departed, trip: null, next: null };
    });
  const live = all.filter((v) => v.ageSec <= LIVE_MAX_AGE_MIN * 60);
  // A boat that pulled away from a terminal can only be on a sailing that leaves that terminal,
  // and not before its departure time (GG boats don't leave early).
  const leftConsistent = (v, t, m) => {
    if (!v.departed) return true;
    const k = t.stops.indexOf(v.departed.terminal);
    if (k < 0 || k === t.stops.length - 1) return false;
    // Not before departure time (GG boats don't leave early), nor so long after it that it's
    // surely a later sailing: a boat that left SF at 4:38 is on the 4:30, not the 3:50.
    const latest = m - v.departed.agoMin, earliest = m - (v.departed.earliestAgoMin ?? v.departed.agoMin), dep = t.times[k][1];
    return latest >= dep - 1 && earliest <= dep + MAX_MATCH_LATE_MIN;
  };
  // How late the boat left on this sailing, at least: two sailings minutes apart from the same
  // terminal both fit a boat that left after both, and it's on the later one (SF 5:25 and 5:35; a
  // boat that left at 5:40 is on the 5:35, and the 5:25's boat left before it was heard).
  const leftLateMin = (v, t, m) => {
    const k = v.departed ? t.stops.indexOf(v.departed.terminal) : -1;
    return k < 0 ? 0 : Math.max(0, m - (v.departed.earliestAgoMin ?? v.departed.agoMin) - t.times[k][1]);
  };
  // Seen leaving this sailing's terminal within its departure window: strong evidence, so the boat
  // may be further off the timetable's drawn track (boats take different lines across open water).
  const leftOnTime = (v, t) => !!v.departed && t.stops.slice(0, -1).includes(v.departed.terminal);

  const expectPenalty = (v, t) => { const e = expectedBoat(t); return !e ? 0 : e === v.mmsi ? -0.5 : 0.5; };
  // A Spaulding boat on a Larkspur run takes clear evidence (seen leaving on it, right on its track).
  const classPenalty = (v, t) => (fitsRoute(v.name, t) ? 0 : 1.5);

  // 1. Boats under way -> the trip they are on. Best (closest, on-course, plausible timing) first.
  const cands = [];
  for (const v of all) {
    if (v.state !== "underway" || v.ageSec > MATCH_UNDERWAY_MAX_MIN * 60) continue;
    const course = v.cog ?? v.heading;
    for (const t of trips) {
      const line = t.line;
      const m = nowFor(t) - v.ageSec / 60; // as of the fix
      // Seen pulling away from this sailing's first terminal at or after its departure time: firmer
      // than an earlier match to another boat (e.g. a boat repositioning along the same channel).
      const leftHere = !!v.departed && t.stops[0] === v.departed.terminal && v.departed.agoMin <= 20;
      if (!line || m < t.dep - 10 || m > t.arr + 60 || (ranByOther(t.tripId, v.mmsi) && !leftHere) || !leftConsistent(v, t, nowFor(t))) continue;
      const p = project(line, v.xy, 0, course != null && v.sog >= 3 ? course : null);
      if (!p || p.d > (leftOnTime(v, t) ? 2 : 0.8)) continue;
      // Not further along than it could have sailed since leaving (at most a few minutes early):
      // MARIN, idling off the SF Ferry Building at 9:20, was taken for the 9:25 from Larkspur,
      // "arriving".
      if (p.along > Math.max(0, m - (t.dep - EARLY_DEP_MIN)) * MAX_KM_PER_MIN + 1) continue;
      const f = Math.max(0, Math.min(1, (m - t.dep) / Math.max(1, t.arr - t.dep)));
      const behindKm = line.total * f - p.along; // negative = ahead of schedule
      // Boats repositioning between terminals (no passengers, not in the timetable) follow the same
      // channels as real runs. A match that would put a boat far behind schedule is almost always one
      // of those, e.g. a boat leaving Larkspur at 6:30 isn't the 5:45 running 45 minutes late.
      if (behindKm / (line.total / Math.max(1, t.arr - t.dep)) > MAX_MATCH_LATE_MIN) continue;
      // A fix that fits two runs equally (e.g. both already past their arrival time) belongs to the
      // later one: prefer the run that makes the boat least overdue.
      const overdueMin = Math.max(0, m - t.arr);
      // How late it would get in on this run. Boats mostly keep to the timetable: a match that
      // needs one far behind it is more likely the wrong run (a boat 1 km out of Larkspur at 5:00
      // is the 4:30 a bit early, not the 3:50 39 min late), and lateness costs in the score.
      const delayMin = m + Math.max(0, line.total - p.along) / paceKmPerMin(v, t, line) + DOCKING_MIN - t.arr;
      if (delayMin > MAX_MATCH_LATE_MIN) continue;
      // An old fix whose boat should have arrived by now: it has, most likely, unheard.
      if (v.ageSec > LIVE_MAX_AGE_MIN * 60) {
        const kmPerMin = paceKmPerMin(v, t, line);
        if (m + Math.max(0, line.total - p.along) / kmPerMin + DOCKING_MIN < nowFor(t) - 5) continue;
      }
      // Running late is the less likely story: lean toward the run the boat is on time for.
      cands.push({ v, t, p, line, score: p.d + Math.max(0, -behindKm) * 0.5 + Math.max(0, behindKm) * 0.25 + overdueMin * 0.02 + Math.max(0, delayMin) * 0.05 + leftLateMin(v, t, nowFor(t)) * 0.1 - (leftHere ? 1 : 0) + expectPenalty(v, t) + classPenalty(v, t) });
    }
  }
  cands.sort((a, b) => a.score - b.score);
  const taken = new Set();
  for (const { v, t, p, line } of cands) {
    if (v.trip || taken.has(t.tripId)) continue;
    taken.add(t.tripId);
    const m = nowFor(t) - v.ageSec / 60; // as of the fix
    const remainingKm = Math.max(0, line.total - p.along);
    const kmPerMin = paceKmPerMin(v, t, line);
    // ETA at every stop still ahead: distance along the track, plus docking at each stop and the
    // scheduled dwell there (a boat waits for its departure time; at least 1 min if it's late).
    const nStops = t.stops.length;
    const alongs = [0];
    for (let k = 1; k < nStops; k++) {
      const xy = terminals[t.stops[k]];
      alongs.push(k === nStops - 1 || !xy ? (k === nStops - 1 ? line.total : alongs[k - 1]) : (project(line, xy, alongs[k - 1])?.along ?? alongs[k - 1]));
    }
    const stopEtas = [];
    let clock = m, at = p.along; // the position is from the fix, so count from then
    for (let k = 0; k < nStops; k++) {
      const [sArr, sDep] = t.times[k];
      if (k < nStops - 1 && alongs[k] <= p.along + 0.05) { stopEtas.push({ name: t.stops[k], arr: sArr, dep: sDep, passed: true, eta: null, km: 0 }); continue; }
      const dist = Math.max(0, alongs[k] - at);
      // Below cruising speed, each leg goes at its own timetabled pace (leave the last stop to reach
      // this one): the whole trip's average counts the waits at each stop as sailing time, and made
      // a loop on time at Tiburon look 17 min late back at SF.
      const legKm = k > 0 ? alongs[k] - alongs[k - 1] : 0, legMin = k > 0 ? sArr - t.times[k - 1][1] - DOCKING_MIN : 0;
      const pace = v.sog >= CRUISE_KN || legKm <= 0.3 || legMin < 1 ? kmPerMin : legKm / legMin;
      clock += dist / pace + (dist > 0.3 ? DOCKING_MIN : 0);
      at = Math.max(at, alongs[k]);
      // Boats are rarely early: running ahead of the timetable mostly means slowing down, waiting
      // for a slip or tying up. The estimate can show a boat late, never early.
      clock = Math.max(clock, sArr);
      stopEtas.push({ name: t.stops[k], arr: sArr, dep: sDep, passed: false, eta: Math.round(clock), km: Math.round(Math.max(0, alongs[k] - p.along) * 100) / 100 });
      if (k < nStops - 1) clock = Math.max(clock + 1, sDep);
    }
    const eta = stopEtas[nStops - 1].eta;
    v.trip = { ...tripOut(t), remainingKm: Math.round(remainingKm * 100) / 100, eta, arrDelay: eta - t.arr, stopEtas };
    // A boat can't sail two trips at once or go back to a later one: drop its claims that clash.
    // The boat it was taken from loses it (and its trip and next run) for the same reason.
    const prev = ran.get(t.tripId);
    if (prev && prev.mmsi !== v.mmsi) {
      memory.delete(prev.mmsi);
      for (const o of all) if (o.mmsi === prev.mmsi && o.trip?.tripId === t.tripId) o.trip = o.next = null;
    }
    for (const [id, r] of ran) {
      const x = whole.get(id);
      if (r.mmsi === v.mmsi && id !== t.tripId && (!x || x.dep >= t.dep || x.arr > t.dep)) ran.delete(id);
    }
    ran.set(t.tripId, { mmsi: v.mmsi, name: v.name, at: now.getTime(), key: sailingKey(t), block: t.block || null });
    const n = nextInBlock(t, v.mmsi);
    if (n) {
      taken.add(n.tripId);
      const estDep = Math.max(n.dep, eta + TURNAROUND_MIN);
      v.next = { ...tripOut(n), estDep, depDelay: estDep - n.dep };
    }
    if (t.block) {
      // Seen sailing this block: no other boat is still "the boat for it" (one remembered on it
      // from an earlier run, or from yesterday, would otherwise claim its later sailings from the
      // dock and leave the sailings it's really for without a boat).
      for (const [mmsi, b] of memory) if (b === t.block && mmsi !== v.mmsi) memory.delete(mmsi);
      memory.set(v.mmsi, t.block);
    }
  }

  // 1b. A boat tied up at a stop partway along a sailing it was seen running (a loop's Angel Island
  // or Tiburon call) is still on that sailing until it gets back, even past its arrival time:
  // SONOMA, held at Angel Island at 3:20 on the 2:05 loop due back at 3:05, dropped off it, and the
  // board lost it and its next sailings ("Vessel not known yet").
  for (const v of all) {
    if (v.trip || v.state !== "docked" || v.ageSec > LIVE_MAX_AGE_MIN * 60) continue;
    const t = trips.find((x) => {
      const k = x.stops.indexOf(v.nearest.terminal), r = ran.get(x.tripId), m = nowFor(x);
      return k > 0 && k < x.stops.length - 1 && r && r.mmsi === v.mmsi && !taken.has(x.tripId)
        && m >= x.times[k][0] - 15 && m <= x.arr + MAX_MATCH_LATE_MIN;
    });
    if (!t) continue;
    taken.add(t.tripId);
    const k = t.stops.indexOf(v.nearest.terminal), m = nowFor(t);
    // From here on at the timetable's pace: leave at its departure time (or in a minute, if late).
    let clock = Math.max(t.times[k][1], m + 1);
    const stopEtas = t.stops.map((name, j) => {
      const [sArr, sDep] = t.times[j];
      if (j < k) return { name, arr: sArr, dep: sDep, passed: true, eta: null, km: 0 };
      if (j === k) return { name, arr: sArr, dep: sDep, passed: false, eta: Math.round(m), km: 0, here: true };
      clock += sArr - t.times[j - 1][1];
      const eta = Math.round(clock);
      if (j < t.stops.length - 1) clock = Math.max(clock + 1, sDep);
      return { name, arr: sArr, dep: sDep, passed: false, eta, km: null };
    });
    const eta = stopEtas.at(-1).eta;
    const p = t.line && project(t.line, v.xy, 0, null);
    v.trip = { ...tripOut(t), atStop: v.nearest.terminal, remainingKm: p ? Math.round(Math.max(0, t.line.total - p.along) * 100) / 100 : null, eta, arrDelay: eta - t.arr, stopEtas };
    const n = nextInBlock(t, v.mmsi);
    if (n && !taken.has(n.tripId)) {
      taken.add(n.tripId);
      const estDep = Math.max(n.dep, eta + TURNAROUND_MIN);
      v.next = { ...tripOut(n), estDep, depDelay: estDep - n.dep };
    }
  }

  // 2. Docked boats -> their next departure from this terminal (same block if we know it). So are
  // boats holding or creeping just off one (within 1 km, under 3 kn) that aren't on a run: they're
  // about to tie up or have just let go, and are no less the boat for that terminal's next sailing.
  // A boat tied up at a terminal often goes quiet on AIS: it stays that terminal's boat for up to
  // DOCKED_HOLD_MIN of silence, for sailings not yet due (once one is, step 4 assumes it left).
  for (const v of all) {
    if (v.trip?.atStop) continue; // partway along a sailing (1b)
    const quiet = v.ageSec > LIVE_MAX_AGE_MIN * 60;
    if (quiet && !(v.state === "docked" && v.ageSec <= DOCKED_HOLD_MIN * 60)) continue;
    const atTerminal = v.state === "docked" || (!v.trip && !v.next && v.nearest.km < 1 && (v.sog ?? 0) < 3);
    if (!atTerminal) continue;
    // Quiet since just before a sailing from here left: it most likely left on it (step 4 assumes so).
    const heardAt = minutes - v.ageSec / 60;
    if (quiet && trips.some((x) => x.from === v.nearest.terminal && x.dep >= heardAt - 2 && x.dep < nowFor(x) && !ranByOther(x.tripId, v.mmsi))) continue;
    if (v.state === "docked") v.atGate = gateAt(schedule.gates, v.nearest.terminal, v.xy);
    const options = trips
      // Up to 10 min past departure time a docked boat counts as departing late; beyond that it's
      // more likely that sailing left on a boat we can't see, and this one is waiting for the next.
      .filter((t) => t.from === v.nearest.terminal && !taken.has(t.tripId) && !ranByOther(t.tripId, v.mmsi) && nowFor(t) <= t.dep + (quiet ? 0 : 10) && t.dep <= nowFor(t) + 120)
      .sort((a, b) => a.dep - b.dep);
    const known = memory.get(v.mmsi);
    // Without a known block (e.g. after the function restarts), prefer a sailing that hasn't left
    // more than 5 min ago: at 5:35 a boat still tied up at SF is for the 5:35, not the 5:25 that
    // left on another boat the feed didn't hear go; but at 5:48 MARIN is for the 5:45 to
    // Sausalito, leaving a little late, not the 6:55 to Larkspur.
    // Not a run its class doesn't work (MARIN at SF in the morning is for Sausalito or Tiburon, not
    // Larkspur), unless it's the block we've seen it on.
    const fit = options.filter((t) => fitsRoute(v.name, t));
    const soon = fit.filter((t) => t.dep >= nowFor(t) - 5);
    // Not, if it can be helped, a sailing on a block another boat has been seen working today:
    // that boat is coming back for it. (GOLDEN GATE, tied up at Larkspur at 6:10 and usually on the
    // 7:15, isn't for the 7:15 on the day MENDOCINO is out on that block; it's for the 6:30.)
    const others = (t) => !!t.block && [...memory].some(([mmsi, b]) => b === t.block && mmsi !== v.mmsi);
    const free = soon.filter((t) => !others(t));
    // The sailing it usually runs stands for its block: the boat starts with that block's first
    // sailing still to leave (GOLDEN GATE at Larkspur at 5:20, usually on the 7:15, was put on the
    // 7:15 and the 5:45 of the same block left with no boat).
    const usually = (list) => { const t = list.find((x) => usualBoat(usual, sailingKey(x)) === v.mmsi); return t && t.block ? list.find((x) => x.block === t.block) : t; };
    const n = options.find((t) => known && t.block === known) || usually(free) || free[0] || usually(soon) || soon[0] || fit[0];
    if (!n) continue;
    taken.add(n.tripId);
    const m = nowFor(n);
    const estDep = Math.max(n.dep, m + (m > n.dep ? 1 : 0)); // still tied up after departure time = late
    v.next = { ...tripOut(n), estDep, depDelay: estDep - n.dep };
    // Not remembered as the boat's block: this is a guess, and a wrong one would stick (SONOMA,
    // wrongly given the 5:25 to Larkspur, was then shown for that block's 6:55 too).
  }
  // 3. Boats on no sailing, heading into a terminal (within 4 km and pointing at it), that will tie
  // up before a departure from there in the next 30 min: the boat for that departure (repositioning
  // to start a run, e.g. the first Sausalito sailing of the morning).
  for (const v of live) {
    if (v.trip || v.next || v.state !== "underway" || v.sog < 3) continue;
    const course = v.cog ?? v.heading;
    if (course == null) continue;
    const [name, t] = Object.entries(terminals)
      .map(([n, xy]) => [n, xy, Math.hypot(xy[0] - v.xy[0], xy[1] - v.xy[1])])
      .filter(([, , km]) => km < 4).sort((a, b) => a[2] - b[2])[0] || [];
    if (!name) continue;
    const dx = t[0] - v.xy[0], dy = t[1] - v.xy[1], km = Math.hypot(dx, dy);
    const bearing = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
    if (Math.abs(((course - bearing + 540) % 360) - 180) > 35) continue;
    const arrive = minutes - v.ageSec / 60 + km / ((v.sog * 1.852) / 60) + DOCKING_MIN;
    const known = memory.get(v.mmsi);
    // A terminal's first sailing of the day is looked for an hour ahead: boats come out to it early
    // (SONOMA heading over to Sausalito at 6:30 for the 7:05 showed no boat until 6:35).
    const firstFrom = (x) => !trips.some((y) => y.from === x.from && y.dep < x.dep);
    const options = trips
      .filter((x) => x.from === name && !taken.has(x.tripId) && !ranByOther(x.tripId, v.mmsi) && x.dep >= nowFor(x) - 5 && x.dep <= nowFor(x) + (firstFrom(x) ? FIRST_LOOKAHEAD_MIN : 30))
      .sort((a, b) => a.dep - b.dep);
    const fit = options.filter((x) => fitsRoute(v.name, x));
    const n = options.find((x) => known && x.block === known) || fit.find((x) => usualBoat(usual, sailingKey(x)) === v.mmsi) || fit[0];
    if (!n) continue;
    taken.add(n.tripId);
    const estDep = Math.max(n.dep, Math.ceil(arrive) + 1);
    v.next = { ...tripOut(n), estDep, depDelay: estDep - n.dep };
    v.approaching = name;
    if (n.block) memory.set(v.mmsi, n.block);
  }
  // 4. Boats last heard tied up at a terminal just before a departure from there, silent since:
  // AIS often loses a boat as it leaves. Assume it left on that sailing on time (marked assumed),
  // rather than lose it from the board, until it's heard again or should have arrived.
  for (const v of all) {
    if (v.trip || v.next || v.state !== "docked" || v.ageSec <= LIVE_MAX_AGE_MIN * 60 || v.ageSec > 45 * 60) continue;
    const heardAt = minutes - v.ageSec / 60;
    const t = trips
      .filter((x) => x.from === v.nearest.terminal && !taken.has(x.tripId) && !ranByOther(x.tripId, v.mmsi) && fitsRoute(v.name, x)
        && x.dep >= heardAt - 2 && x.dep <= heardAt + 10 && x.dep <= nowFor(x) && nowFor(x) <= x.arr + 5)
      .sort((a, b) => a.dep - b.dep)[0];
    if (!t) continue;
    taken.add(t.tripId);
    const m = nowFor(t), line = t.line;
    const frac = Math.max(0, Math.min(1, (m - t.dep) / Math.max(1, t.arr - t.dep)));
    const stopEtas = t.stops.map((name, k) => {
      const [arr, dep] = t.times[k];
      const passed = k < t.stops.length - 1 && dep <= m;
      return { name, arr, dep, passed, eta: passed ? null : arr, km: null };
    });
    v.trip = { ...tripOut(t), assumed: true, eta: t.arr, arrDelay: 0, stopEtas,
      remainingKm: line ? Math.round(line.total * (1 - frac) * 100) / 100 : null };
    const n = nextInBlock(t, v.mmsi);
    if (n) { taken.add(n.tripId); const estDep = Math.max(n.dep, t.arr + TURNAROUND_MIN); v.next = { ...tripOut(n), estDep, depDelay: estDep - n.dep }; }
  }
  // Boats with no sailing now: the route they were last on, so the board can still show them there.
  for (const v of all) {
    if (v.trip || v.next) continue;
    const b = memory.get(v.mmsi);
    v.lastRoute = (b && byBlock[b]?.[0]?.route) || null;
  }
  return all.map(({ xy, departed, ...v }) => v);
}

// ---------- boats an operator reports itself (511 StopMonitoring) ----------
// SF Bay Ferry's predictions name the boat on each sailing under way or boarding, with its position.
// -> boats shaped like trackVessels', so the board shows both operators' the same way. No guessing:
// the operator says which boat is on which sailing. schedule: that operator's buildSchedule; g: its feed.
// fixes: AIS fixes of its fleet; a newer one replaces the position 511 gave (and adds speed and course).
// SF Bay Ferry's own real-time feed (GTFS-Realtime through Swiftly, as JSON): vehicle positions and
// trip updates -> predictions shaped like parseStopMonitoring's, so siriVessels reads either. The
// boat's position, speed (m/s in the feed) and course ride on the records of the trip it is on;
// its later trips' records carry no position. idle: boats on no trip, where they last reported.
// g: the operator's GTFS (for stop names).
function swiftlyPredictions(positions, updates, g, feed = "Swiftly") {
  const iso = (sec) => (Number(sec) > 0 ? new Date(Number(sec) * 1000).toISOString() : null);
  const stopName = new Map((g?.stops || []).map((x) => [String(x.stop_id), x.stop_name]));
  const real = (id) => !!id && !/schedBasedVehicle/i.test(id); // Swiftly's stand-in for a boat it can't see
  const byTrip = new Map();
  for (const e of arr(pick(updates || {}, "entity"))) {
    const u = pick(e, "tripUpdate", "trip_update"); if (!u) continue;
    const tripId = String(pick(pick(u, "trip") || {}, "tripId", "trip_id") || ""), veh = String(pick(pick(u, "vehicle") || {}, "label", "id") || "");
    if (!tripId || !real(veh)) continue;
    byTrip.set(`${veh}|${tripId}`, arr(pick(u, "stopTimeUpdate", "stop_time_update")).map((x) => ({
      stopId: String(pick(x, "stopId", "stop_id") || ""),
      arr: iso(pick(pick(x, "arrival") || {}, "time")), dep: iso(pick(pick(x, "departure") || {}, "time")),
    })).filter((x) => x.stopId));
  }
  const out = [], idle = [], on = new Set();
  for (const e of arr(pick(positions || {}, "entity"))) {
    const v = pick(e, "vehicle"); if (!v) continue;
    const name = String(pick(pick(v, "vehicle") || {}, "label", "id") || ""), pos = pick(v, "position") || {};
    const lat = num(pick(pos, "latitude")), lon = num(pick(pos, "longitude"));
    if (!real(name) || lat == null || lon == null) continue;
    const speed = num(pick(pos, "speed")), at = { lat, lon, recordedAt: iso(pick(v, "timestamp")), sog: speed != null ? Math.round(speed * 1.94384 * 10) / 10 : null, cog: num(pick(pos, "bearing")) };
    const tripId = String(pick(pick(v, "trip") || {}, "tripId", "trip_id") || "");
    if (!tripId) { idle.push({ name, ...at, time: at.recordedAt }); continue; }
    const key = `${name}|${tripId}`, stopId = String(pick(v, "stopId", "stop_id") || "");
    const stopped = /STOPPED_AT/i.test(String(pick(v, "currentStatus", "current_status") || ""));
    const calls = [...(byTrip.get(key) || [])];
    if (stopId && !calls.some((c) => c.stopId === stopId)) calls.unshift({ stopId, arr: null, dep: null }); // where it is, or is heading
    on.add(key);
    for (const c of calls) out.push({ tripId, line: "", stopId: c.stopId, stopName: stopName.get(c.stopId) || "", destination: "", vehicle: name, operator: "", feed,
      ...at, atStop: stopped && c.stopId === stopId, aimedArr: null, expectedArr: c.arr, aimedDep: null, expectedDep: c.dep || c.arr });
  }
  for (const [key, calls] of byTrip) {
    if (on.has(key)) continue;
    const [vehicle, tripId] = key.split("|");
    for (const c of calls) out.push({ tripId, line: "", stopId: c.stopId, stopName: stopName.get(c.stopId) || "", destination: "", vehicle, operator: "", feed,
      lat: null, lon: null, atStop: false, recordedAt: null, aimedArr: null, expectedArr: c.arr, aimedDep: null, expectedDep: c.dep || c.arr });
  }
  return { predictions: out, idle };
}

// idle: the operator's boats on no sailing ([{ name, lat, lon, time, sog, cog }], swiftlyPredictions),
// shown where they last reported.
// operator: the operator's id, for days its timetable has no routes (Christmas): its boats then
// came out with no operator, and the board listed them among Golden Gate's.
function siriVessels(predictions, schedule, g, now = new Date(), fixes = [], idle = [], operator = null) {
  const op = operator || schedule.routes[0]?.operator || null;
  const { minutes } = pacificNow(now);
  const whole = new Map();
  for (const r of schedule.routes) for (const d of r.directions) for (const t of d.trips) {
    if (t.through || whole.has(t.tripId)) continue;
    const f = t.full || { stops: t.stops, times: [[t.dep, t.dep], [t.arr, t.arr]], gate: t.gate, gates: [t.gate, t.arrGate ?? null] };
    whole.set(t.tripId, { tripId: t.tripId, route: r.id, block: t.block, shape: t.shape, stops: f.stops, times: f.times, gate: f.gate,
      gates: f.gates || [], arrGate: (f.gates || []).at(-1) ?? null,
      dep: f.times[0][1], arr: f.times[f.times.length - 1][0], from: f.stops[0], to: f.stops[f.stops.length - 1] });
  }
  const byBlock = {};
  for (const t of whole.values()) if (t.block) (byBlock[t.block] ||= []).push(t);
  for (const b of Object.values(byBlock)) b.sort((a, b) => a.dep - b.dep);
  const tripOut = (t) => ({ tripId: t.tripId, route: t.route, block: t.block, from: t.from, to: t.to, stops: t.stops, dep: t.dep, arr: t.arr, gate: t.gate, arrGate: t.arrGate, gates: t.gates });
  const lines = shapeLines(g);
  const terminals = Object.entries(schedule.terminals || {}).map(([n, [lat, lon]]) => [n, toXY(lat, lon)]);
  // A clock time near a trip's: minutes on the trip's own scale (past-midnight trips run past 1440).
  const minNear = (iso, ref) => { if (!iso) return null; const m = pacificNow(new Date(iso)).minutes; return m + Math.round((ref - m) / 1440) * 1440; };
  const boats = new Map();
  for (const p of predictions) {
    if (!p.vehicle || p.lat == null || p.lon == null || !whole.has(p.tripId)) continue;
    if (!boats.has(p.vehicle)) boats.set(p.vehicle, []);
    boats.get(p.vehicle).push(p);
  }
  const out = [];
  for (const [name, all] of boats) {
    const t = all.map((p) => whole.get(p.tripId)).sort((a, b) => a.dep - b.dep)[0]; // the sailing it is on (or boarding)
    const calls = all.filter((p) => p.tripId === t.tripId).map((p) => ({ ...p, k: t.stops.indexOf(terminalName(p.stopName)) })).filter((c) => c.k >= 0).sort((a, b) => a.k - b.k);
    if (!calls.length) continue;
    const c0 = calls[0], time511 = c0.recordedAt && Number.isFinite(Date.parse(c0.recordedAt)) ? c0.recordedAt : now.toISOString();
    const fix = aisFixFor(name, c0.lat, c0.lon, time511, fixes, now);
    const at = fix || { lat: c0.lat, lon: c0.lon, time: time511 }, time = at.time;
    const xy = toXY(at.lat, at.lon);
    const [terminal, km] = terminals.map(([n, q]) => [n, Math.hypot(q[0] - xy[0], q[1] - xy[1])]).sort((a, b) => a[1] - b[1])[0] || [null, Infinity];
    const ageSec = Math.max(0, Math.round((now - Date.parse(time)) / 1000));
    // 511 can say "at stop" for a boat still sailing in to start its run; believe that only at the dock.
    const dock = terminals.find(([n]) => n === t.stops[c0.k]);
    const atStop = c0.atStop && (!dock || Math.hypot(dock[1][0] - xy[0], dock[1][1] - xy[1]) < AT_STOP_KM);
    const feed = c0.feed || "511"; // who says which boat is on which sailing
    const v = { mmsi: `${op || "511"}-${name}`, name: name.toUpperCase(), operator: op, source: fix ? fix.source || "AIS" : feed, via: feed,
      lat: at.lat, lon: at.lon, sog: fix ? fix.sog ?? null : c0.sog ?? null, cog: fix ? fix.cog ?? null : c0.cog ?? null, heading: fix?.heading ?? null, time, ageSec, stale: ageSec > LIVE_MAX_AGE_MIN * 60,
      nearest: { terminal, km: Math.round(km * 100) / 100 }, state: atStop ? "docked" : "underway", trip: null, next: null };
    const m = t.dep >= 1440 && minutes < 240 ? minutes + 1440 : minutes;
    if (c0.k === 0) {
      // Still to leave the first stop: tied up there, or on its way in to start the run.
      const estDep = Math.max(t.dep, minNear(c0.expectedDep, t.dep) ?? t.dep, atStop && m > t.dep ? m : 0);
      v.next = { ...tripOut(t), estDep, depDelay: estDep - t.dep };
      if (!atStop) v.approaching = t.from;
    } else {
      const line = lines[t.shape], p = line && project(line, xy);
      const stopEtas = t.stops.map((n, k) => {
        const c = calls.find((x) => x.k === k), [sArr, sDep] = t.times[k];
        if (!c) return { name: n, arr: sArr, dep: sDep, passed: k < c0.k, eta: k < c0.k ? null : sArr, km: 0 };
        return { name: n, arr: sArr, dep: sDep, passed: false, eta: minNear(c.expectedArr || c.aimedArr, sArr) ?? sArr, km: 0 };
      });
      const eta = stopEtas.at(-1).eta;
      const end = terminals.find(([n]) => n === t.to);
      const remainingKm = p && p.d < 1.5 ? Math.max(0, line.total - p.along) : end ? Math.hypot(end[1][0] - xy[0], end[1][1] - xy[1]) : 0;
      if (!fix && v.cog == null && p && p.d < 1.5 && !atStop) v.cog = v.heading = Math.round(p.bearing);
      v.trip = { ...tripOut(t), remainingKm: Math.round(remainingKm * 100) / 100, eta, arrDelay: eta - t.arr, stopEtas };
      const n = t.block && byBlock[t.block].find((x) => x.dep > t.dep);
      if (n) { const estDep = Math.max(n.dep, eta + TURNAROUND_MIN); v.next = { ...tripOut(n), estDep, depDelay: estDep - n.dep }; }
    }
    out.push(v);
  }
  for (const b of idle) {
    if (!b.name || boats.has(b.name) || b.lat == null || b.lon == null) continue;
    const xy = toXY(b.lat, b.lon), time = b.time || now.toISOString();
    const [terminal, km] = terminals.map(([n, q]) => [n, Math.hypot(q[0] - xy[0], q[1] - xy[1])]).sort((x, y) => x[1] - y[1])[0] || [null, Infinity];
    const ageSec = Math.max(0, Math.round((now - Date.parse(time)) / 1000)), sog = b.sog ?? null;
    out.push({ mmsi: `${op || "511"}-${b.name}`, name: b.name.toUpperCase(), operator: op, source: b.feed || "Swiftly", via: b.feed || "Swiftly",
      lat: b.lat, lon: b.lon, sog, cog: b.cog ?? null, heading: null, time, ageSec, stale: ageSec > LIVE_MAX_AGE_MIN * 60,
      nearest: { terminal, km: Math.round(km * 100) / 100 }, state: (sog ?? 0) >= MOVING_KN ? "underway" : km < 0.5 ? "docked" : "stopped", trip: null, next: null });
  }
  return out;
}

// NWS marine zones a route sails in: PZZ530 is SF Bay north of the Bay Bridge (and San Pablo Bay),
// PZZ531 south of it. Every route here touches the SF Ferry Building, just north of the bridge, so
// it's the other end that tells: Oakland, Alameda, Harbor Bay and South SF lie south.
const BRIDGE_LAT = 37.80;
function marineZonesFor(route, terminals = {}) {
  const names = new Set(route.directions.flatMap((d) => [d.from, d.to]));
  names.delete("San Francisco");
  const lats = [...names].map((n) => terminals[n]?.[0]).filter((x) => x != null);
  return lats.length && lats.every((lat) => lat < BRIDGE_LAT) ? ["PZZ531"] : ["PZZ530"];
}

// Is this request from the board itself? Boat positions come from AISHub, whose terms (from 1 Jan
// 2027) allow a credited display but not passing positions on, so /api/vessels answers the board's
// own page only. Browsers say where a request comes from (Sec-Fetch-Site); older ones send a Referer.
const BOARD_HOSTS = ["gangplank.io", "www.gangplank.io", "ggferry-board-ob8c.web.app", "ggferry-board-ob8c.firebaseapp.com", "localhost", "127.0.0.1"];
function fromBoard(headers) {
  const h = (k) => headers[k] ?? headers[k.toLowerCase()];
  const site = h("sec-fetch-site");
  if (site) return site === "same-origin";
  try { return BOARD_HOSTS.includes(new URL(h("referer")).hostname); } catch { return false; }
}

module.exports = {
  fromBoard, BOARD_HOSTS, fleetName, pageRiderAlerts, decodeEntities, tidyText, swiftlyPredictions,
  TZ, parseJson511, pick, arr, translated, pacificNow, parseCsv, gtfsMinutes, loadGtfsZip,
  terminalName, activeServices, carriedServices, buildSchedule, parseEmptyHops, parseStopMonitoring, parseServiceAlerts, parseNwsAlerts, gateNotices, parseGateOverrides, gateStops, gateAt,
  combineSchedules, siriVessels, marineZonesFor, SB_FLEET, AIS_BOX, applyFleetAisMessage, aisFixFor,
  GG_FLEET, vesselClass, fitsRoute, BAY_BOX, normName, isGgVessel, inBox, parseMarineTraffic, parseAisMessage, applyAisMessage, snapshotToAisMessage, trackVessels, sailingKey, usualBoat, usualBoats, sameKindDates, logRuns, mergeLogs, sailingNear, budgetStep, noteSbRuns, RAN_KEEP_MIN, LIVE_MAX_AGE_MIN, STALE_UNDERWAY_MIN, htmlLines, parseGgFerryAlerts, mergeAlerts, bulletinLinks, rememberBulletins, parseBusBulletin, inlineFree, routeCancellations, routeBusUntil, busReplacements, bulletinChanges, sailingRowKey,
};
