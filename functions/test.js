// Run: npm test   (no network; synthetic data in each upstream API's format)
const assert = require("node:assert/strict");
const { zipSync, strToU8 } = require("fflate");
const L = require("./lib");

const now = new Date("2026-11-30T16:00:00Z"); // Mon 8:00 AM Pacific
const csv = (rows) => rows.map((r) => r.join(",")).join("\r\n") + "\r\n";

// ---- GTFS ----
const zip = zipSync({
  "﻿agency.txt": strToU8(""),
  "routes.txt": strToU8(csv([["route_id", "route_short_name", "route_long_name", "route_color"], ["SAUS", "", "Sausalito", "C1272D"], ["LARK", "", "Larkspur", ""]])),
  "stops.txt": strToU8(csv([["stop_id", "stop_name"], ["S1", "Sausalito Ferry Terminal"], ["F1", '"San Francisco Ferry Terminal, Gate E"'], ["L1", "Larkspur Ferry Terminal"]])),
  "calendar.txt": strToU8(csv([["service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "start_date", "end_date"], ["WK", 1, 1, 1, 1, 1, 0, 0, "20260101", "20271231"], ["WE", 0, 0, 0, 0, 0, 1, 1, "20260101", "20271231"]])),
  "calendar_dates.txt": strToU8(csv([["service_id", "date", "exception_type"], ["WE", "20261126", "1"], ["WK", "20261126", "2"]])),
  "trips.txt": strToU8(csv([["route_id", "service_id", "trip_id", "trip_headsign", "bikes_allowed"], ["SAUS", "WK", "t1", "San Francisco", "1"], ["SAUS", "WK", "t2", "Sausalito", "1"], ["SAUS", "WE", "t3", "San Francisco", ""], ["SAUS", "WK", "t0", "San Francisco", ""], ["LARK", "WK", "t9", "San Francisco", ""]])),
  "stop_times.txt": strToU8(csv([["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"],
    ["t1", "07:40:00", "07:40:00", "S1", 1], ["t1", "08:05:00", "08:05:00", "F1", 2],
    ["t2", "08:30:00", "08:30:00", "F1", 1], ["t2", "08:55:00", "08:55:00", "S1", 2],
    ["t0", "24:20:00", "24:20:00", "S1", 2], ["t0", "23:55:00", "23:55:00", "F1", 1],
    ["t3", "10:00:00", "10:00:00", "S1", 1], ["t3", "10:25:00", "10:25:00", "F1", 2],
    ["t9", "06:00:00", "06:00:00", "L1", 1], ["t9", "06:30:00", "06:30:00", "F1", 2]])),
});
const g = L.loadGtfsZip(zip);
const sched = L.buildSchedule(g, now);
assert.equal(sched.serviceDate, "20261130");
const saus = sched.routes.find((r) => r.name === "Sausalito");
assert.equal(saus.color, "#C1272D");
const fromSaus = saus.directions.find((d) => d.from.startsWith("Sausalito"));
assert.deepEqual(fromSaus.trips.map((t) => t.tripId), ["t1"]);
assert.equal(fromSaus.trips[0].dep, 460);
assert.equal(fromSaus.trips[0].bikes, true);
const fromSF = saus.directions.find((d) => d.from === "San Francisco"); // ", Gate E" and "Ferry Terminal" stripped
assert.deepEqual(fromSF.trips.map((t) => [t.tripId, t.dep, t.arr]), [["t2", 510, 535], ["t0", 1435, 1460]]); // sorted by stop_sequence, past-midnight kept
assert.ok(!saus.directions.some((d) => d.trips.some((t) => t.tripId === "t3")), "weekend trip excluded on Monday");
// Thanksgiving swap via calendar_dates
const thx = L.buildSchedule(g, new Date("2026-11-26T18:00:00Z"));
const thxTrips = thx.routes.find((r) => r.name === "Sausalito").directions.flatMap((d) => d.trips.map((t) => t.tripId));
assert.deepEqual(thxTrips, ["t3"]);

// Real GF shape: SF departures split across gate stop_ids, one direction_id; "No Service to" suffix.
const gf = L.buildSchedule({
  routes: [{ route_id: "SSSF", route_long_name: "Sausalito - San Francisco Ferry" }],
  stops: [{ stop_id: "43003", stop_name: "Sausalito" }, { stop_id: "43008", stop_name: "San Francisco-Gate B" },
    { stop_id: "43000", stop_name: "San Francisco-Gate C" }, { stop_id: "43007", stop_name: "Tiburon-No Service to Angel Island" }],
  calendar: [{ service_id: "WK", monday: "1", start_date: "20260101", end_date: "20271231" }], calendarDates: [],
  trips: [["a", "1"], ["b", "1"], ["c", "1"], ["d", "0"]].map(([trip_id, direction_id]) => ({ route_id: "SSSF", service_id: "WK", trip_id, direction_id })),
  stopTimes: [["a", "43008", "09:00:00"], ["b", "43008", "11:00:00"], ["c", "43000", "07:00:00"], ["d", "43003", "08:00:00"]]
    .flatMap(([trip_id, stop_id, t]) => [{ trip_id, stop_id, departure_time: t, stop_sequence: "1" },
      { trip_id, stop_id: stop_id === "43003" ? "43000" : "43003", arrival_time: t.replace(/:00:00/, ":30:00"), stop_sequence: "2" }]),
}, now).routes[0];
assert.deepEqual(gf.directions.map((d) => [d.from, d.to, d.trips.length]), [["San Francisco", "Sausalito", 3], ["Sausalito", "San Francisco", 1]]);
assert.equal(gf.directions[0].fromStop, "43008"); // most common gate
assert.deepEqual(gf.directions[0].trips.map((t) => [t.tripId, t.fromStop, t.gate]), [["c", "43000", "C"], ["a", "43008", "B"], ["b", "43008", "B"]]);
assert.equal(L.terminalName("Tiburon-No Service to Angel Island"), "Tiburon");

// ---- 511 StopMonitoring (BOM + single delivery object) ----
const sm = L.parseJson511("﻿" + JSON.stringify({ ServiceDelivery: { StopMonitoringDelivery: { MonitoredStopVisit: [
  { MonitoredVehicleJourney: { LineRef: "SAUS", DestinationName: "San Francisco", VehicleRef: "DEL NORTE",
    FramedVehicleJourneyRef: { DatedVehicleJourneyRef: "t1" },
    MonitoredCall: { StopPointRef: "S1", StopPointName: "Sausalito", AimedDepartureTime: "2026-11-30T15:40:00Z", ExpectedDepartureTime: "2026-11-30T15:44:00Z" } } },
] } } }));
const preds = L.parseStopMonitoring(sm);
assert.equal(preds.length, 1);
assert.equal(preds[0].tripId, "t1");
assert.equal(preds[0].expectedDep, "2026-11-30T15:44:00Z");

// ---- 511 service alerts (PascalCase GTFS-RT JSON) ----
const alerts = L.parseServiceAlerts({ Header: {}, Entities: [
  { Id: "a1", Alert: { ActivePeriods: [{ Start: 1764000000, End: 1999999999 }], InformedEntities: [{ AgencyId: "GF", RouteId: "SAUS" }],
    HeaderText: { Translations: [{ Text: "Sausalito 9:50 cancelled", Language: "en" }] },
    DescriptionText: { Translations: [{ Text: "Due to crew shortage.", Language: "en" }] } } },
  { Id: "old", Alert: { ActivePeriods: [{ Start: 1, End: 2 }], HeaderText: { Translations: [{ Text: "expired" }] } } },
] }, now.getTime());
assert.deepEqual(alerts.map((a) => a.header), ["Sausalito 9:50 cancelled"]);
assert.equal(alerts[0].informed[0].route, "SAUS");
// lowercase variant
assert.equal(L.parseServiceAlerts({ entity: [{ id: "x", alert: { header_text: { translation: [{ text: "Hi" }] } } }] })[0].header, "Hi");

// ---- NWS ----
const nws = L.parseNwsAlerts({ features: [{ properties: { id: "n1", event: "Small Craft Advisory", headline: "SCA until 9 PM", areaDesc: "SF Bay north of the Bay Bridge" } }, { properties: { event: "Gale Warning" } }] });
assert.equal(nws[0].smallCraft, true);
assert.equal(nws[1].smallCraft, false);

// ---- MarineTraffic ----
const mt = L.parseMarineTraffic([{ MMSI: "366771550", SHIPNAME: "NAPA", LAT: "37.85", LON: "-122.47", SPEED: "245", COURSE: "120", HEADING: "511", STATUS: "0", TIMESTAMP: "2026-11-30T15:59:00" }]);
assert.equal(mt[0].sog, 24.5);
assert.equal(mt[0].heading, null);
assert.equal(mt[0].time, "2026-11-30T15:59:00.000Z");

// ---- AISstream ----
const ais = L.parseAisMessage({ MessageType: "PositionReport", MetaData: { MMSI: 366771550, ShipName: "NAPA                ", latitude: 37.85, longitude: -122.47, time_utc: "2026-11-30 15:59:12.318353706 +0000 UTC" },
  Message: { PositionReport: { Sog: 23.1, Cog: 118, TrueHeading: 120, NavigationalStatus: 0, Latitude: 37.85, Longitude: -122.47 } } });
assert.equal(ais.name, "NAPA");
assert.equal(ais.time, "2026-11-30T15:59:12.318Z");
// AIS "not available" values: speed 102.3 kn, course 360, heading 511 (SONOMA reported "102.3 kn").
const na = L.parseAisMessage({ MessageType: "PositionReport", MetaData: { MMSI: 366771550, ShipName: "SONOMA", latitude: 37.85, longitude: -122.47, time_utc: "2026-11-30 15:59:12 +0000 UTC" },
  Message: { PositionReport: { Sog: 102.3, Cog: 360, TrueHeading: 511, NavigationalStatus: 0, Latitude: 37.85, Longitude: -122.47 } } });
assert.deepEqual([na.sog, na.cog, na.heading], [null, null, null]);
assert.equal(ais.sog, 23.1, "real speeds pass through");
{ // a speed-unknown fix between moving ones keeps when the boat left
  const st = { known: { 1: "SONOMA" }, fixes: {} };
  const msg = (sog, t) => ({ MessageType: "PositionReport", MetaData: { MMSI: 1, ShipName: "SONOMA", latitude: 37.85, longitude: -122.47, time_utc: `2026-11-30 16:${t}:00 +0000 UTC` },
    Message: { PositionReport: { Sog: sog, Cog: 300, TrueHeading: 300, NavigationalStatus: 0, Latitude: 37.85, Longitude: -122.47 } } });
  L.applyAisMessage(st, msg(0, "00")); L.applyAisMessage(st, msg(20, "05")); L.applyAisMessage(st, msg(102.3, "08")); L.applyAisMessage(st, msg(20, "10"));
  assert.equal(st.fixes["1"].movingSince, "2026-11-30T16:05:00.000Z");
  assert.equal(st.fixes["1"].stopAt.time, "2026-11-30T16:00:00.000Z");
}
{ // Open Waters' REST snapshot fills in a boat whose last report fell between two listener runs,
  // but never replaces a newer report with an older one (MARIN showed 17 min stale on 19 Dec).
  const feat = (t, lat) => ({ type: "Feature", geometry: { type: "Point", coordinates: [-122.452, lat] },
    properties: { mmsi: 366969980, name: "MARIN", sog: 19.9, cog: 200, seen: t, msg_type: "PositionReport" } });
  const m = L.snapshotToAisMessage(feat("2026-12-20T00:18:12Z", 37.848));
  const v = L.parseAisMessage(m);
  assert.deepEqual([v.mmsi, v.name, v.lat, v.lon, v.sog, v.cog, v.heading, v.time], ["366969980", "MARIN", 37.848, -122.452, 19.9, 200, null, "2026-12-20T00:18:12.000Z"]);
  assert.equal(L.snapshotToAisMessage({ properties: { mmsi: 1 } }), null, "no position, no message");
  const st = { known: {}, fixes: {} };
  assert.equal(L.applyAisMessage(st, m), true);
  assert.equal(L.applyAisMessage(st, L.snapshotToAisMessage(feat("2026-12-20T00:03:22Z", 37.798))), false, "older report ignored");
  assert.equal(st.fixes["366969980"].lat, 37.848);
  const sb = { known: {}, fixes: {} }, lyra = (t, lat) => L.snapshotToAisMessage({ geometry: { coordinates: [-122.3, lat] }, properties: { mmsi: 5, name: "LYRA", sog: 20, seen: t } });
  L.applyFleetAisMessage(sb, lyra("2026-12-20T00:18:00Z", 37.8)); L.applyFleetAisMessage(sb, lyra("2026-12-20T00:10:00Z", 37.7));
  assert.equal(sb.fixes["5"].lat, 37.8, "SF Bay Ferry boats too");
}
assert.ok(L.isGgVessel("M/V Del Norte", 1));
assert.ok(L.isGgVessel("MS SAN FRANCISCO", 1));
assert.ok(!L.isGgVessel("ALCATRAZ FLYER", 1));
assert.ok(L.isGgVessel("WHATEVER", 42, ["42"]));
assert.ok(L.inBox(37.8565, -122.4784) && L.inBox(37.7955, -122.3925) && !L.inBox(37.7, -122.4));

// applyAisMessage: learns MMSI from a named fix or ShipStaticData, then accepts nameless fixes.
const st = { known: {}, fixes: {} };
const pos = (mmsi, name, lat) => ({ MessageType: "PositionReport", MetaData: { MMSI: mmsi, ShipName: name, latitude: lat, longitude: -122.47, time_utc: "2026-11-30 15:59:12 +0000 UTC" },
  Message: { PositionReport: { Sog: 10, Cog: 90, TrueHeading: 511, Latitude: lat, Longitude: -122.47 } } });
assert.equal(L.applyAisMessage(st, pos(111, "", 37.85)), false, "unknown nameless vessel ignored");
assert.equal(L.applyAisMessage(st, pos(222, "SAN FRANCISCO BELLE", 37.85)), false);
assert.equal(L.applyAisMessage(st, pos(111, "SONOMA   ", 37.85)), true);
assert.equal(L.applyAisMessage(st, pos(111, "", 37.86)), true);
assert.equal(st.fixes["111"].name, "SONOMA");
assert.equal(st.fixes["111"].lat, 37.86);
L.applyAisMessage(st, { MessageType: "ShipStaticData", MetaData: { MMSI: 333, ShipName: "" }, Message: { ShipStaticData: { Name: "MARIN               " } } });
assert.equal(st.known["333"], "MARIN");
assert.equal(L.applyAisMessage(st, pos(333, "", 37.8)), true);
assert.equal(L.applyAisMessage(st, pos(444, "", 37.8), ["444"]), true, "pinned MMSI");
assert.deepEqual(Object.keys(st.fixes).sort(), ["111", "333", "444"]);
// Stops and departures: a stopped fix records where; the first moving fix after it records when.
{
  const sd = { known: { "555": "NAPA" }, fixes: {} };
  const at = (sog, t) => ({ MessageType: "PositionReport", MetaData: { MMSI: 555, ShipName: "", latitude: 37.9, longitude: -122.4, time_utc: `2026-11-30 ${t} +0000 UTC` },
    Message: { PositionReport: { Sog: sog, Cog: 180, TrueHeading: 511, Latitude: 37.9, Longitude: -122.4 } } });
  L.applyAisMessage(sd, at(0, "15:00:00"));
  assert.equal(sd.fixes["555"].stopAt.time, "2026-11-30T15:00:00.000Z");
  L.applyAisMessage(sd, at(12, "15:02:00"));
  L.applyAisMessage(sd, at(15, "15:04:00"));
  assert.equal(sd.fixes["555"].movingSince, "2026-11-30T15:02:00.000Z");
  assert.equal(sd.fixes["555"].stopAt.time, "2026-11-30T15:00:00.000Z");
}

// ---- trackVessels: straight shape S(37.80,-122.40) -> N(37.90,-122.40), ~11 km, 30 min, block B ----
{
  const g2 = {
    stops: [{ stop_id: "S", stop_name: "San Francisco-Gate B", stop_lat: "37.80", stop_lon: "-122.40" }, { stop_id: "N", stop_name: "Sausalito", stop_lat: "37.90", stop_lon: "-122.40" }],
    routes: [{ route_id: "R" }], calendar: [{ service_id: "WK", monday: "1", start_date: "20260101", end_date: "20271231" }], calendarDates: [],
    trips: [["t1", "0", "up"], ["t2", "1", "down"], ["t3", "0", "up"]].map(([trip_id, direction_id, shape_id]) => ({ route_id: "R", service_id: "WK", trip_id, direction_id, shape_id, block_id: "B" })),
    stopTimes: [["t1", "S", "N", "08:00", "08:30"], ["t2", "N", "S", "08:40", "09:10"], ["t3", "S", "N", "09:20", "09:50"]]
      .flatMap(([trip_id, a, b, d, e]) => [{ trip_id, stop_id: a, departure_time: d + ":00", stop_sequence: "1" }, { trip_id, stop_id: b, arrival_time: e + ":00", stop_sequence: "2" }]),
    shapes: [["up", 37.80, 1], ["up", 37.85, 2], ["up", 37.90, 3], ["down", 37.90, 1], ["down", 37.85, 2], ["down", 37.80, 3]]
      .map(([shape_id, lat, seq]) => ({ shape_id, shape_pt_lat: String(lat), shape_pt_lon: "-122.40", shape_pt_sequence: String(seq) })),
  };
  const at = new Date("2026-11-30T16:25:00Z"); // 8:25 AM: t1 should be 5/6 of the way, ~1.8 km out
  const s2 = L.buildSchedule(g2, at);
  const fix = (o) => ({ mmsi: "1", name: "MARIN", lon: -122.40, time: at.toISOString(), ...o });
  // Late: only halfway (5.5 km out) at 20 kn -> 5.5/(20*1.852/60)=8.9 min + 2 -> 8:36, 6 min late.
  const [late] = L.trackVessels(g2, s2, [fix({ lat: 37.85, sog: 20, cog: 0 })], at);
  assert.equal(late.state, "underway");
  assert.equal(late.trip.tripId, "t1");
  assert.equal(late.trip.eta, 8 * 60 + 36);
  assert.equal(late.trip.arrDelay, 6);
  assert.equal(late.next.tripId, "t2"); // same block
  assert.equal(late.next.estDep, 8 * 60 + 41); // eta + 5 min turnaround beats the 8:40 slot
  assert.equal(late.next.depDelay, 1);
  // Heading the wrong way for t1 -> not matched to t1 (t2 hasn't started; nothing else fits).
  assert.equal(L.trackVessels(g2, s2, [fix({ lat: 37.85, sog: 20, cog: 180 })], at)[0].trip, null);
  // Docked at Sausalito -> next departure from there. A stopped boat's fix older than 10 min is kept
  // (the board shows where the boat last reported) but isn't matched to a sailing.
  const memory = new Map();
  const out = L.trackVessels(g2, s2, [fix({ lat: 37.9001, sog: 0 }), fix({ mmsi: "2", lat: 37.85, sog: 0, time: new Date(at - 11 * 60000).toISOString() })], at, memory);
  assert.equal(out.length, 2, "old fix kept as last reported");
  assert.equal(out[1].stale, true);
  assert.equal(out[1].trip, null);
  assert.equal(out[0].state, "docked");
  assert.equal(out[0].nearest.terminal, "Sausalito");
  assert.equal(out[0].next.tripId, "t2");
  assert.equal(out[0].next.depDelay, 0);
  assert.equal(memory.get("1"), undefined, "a docked boat's guessed sailing doesn't become its remembered block");
  // A boat seen sailing a block takes it from any boat remembered on it (yesterday's, say).
  const mem2 = new Map([["2", "B"], ["3", "other"]]);
  L.trackVessels(g2, s2, [fix({ lat: 37.85, sog: 20, cog: 0 }), fix({ mmsi: "2", name: "SONOMA", lat: 37.9001, sog: 0 })], at, mem2);
  assert.deepEqual([...mem2], [["3", "other"], ["1", "B"]]);
  // Still tied up 3 min after departure time -> departing late.
  const later = new Date("2026-11-30T16:43:00Z");
  assert.equal(L.trackVessels(g2, s2, [fix({ lat: 37.9001, sog: 0, time: later.toISOString() })], later)[0].next.depDelay, 4);
  // Left S at 7:55, five minutes before t1's 8:00 departure: GG boats don't leave early, so it's
  // not t1 (e.g. a boat repositioning along the same channel).
  const leftAt = (hhmm) => new Date(`2026-11-30T${hhmm}:00-08:00`).toISOString();
  const departing = (moving) => fix({ lat: 37.85, sog: 20, cog: 0, stopAt: { lat: 37.80, lon: -122.40, time: leftAt("07:54") }, movingSince: leftAt(moving) });
  assert.equal(L.trackVessels(g2, s2, [departing("07:55")], at)[0].trip, null, "left before departure time");
  assert.equal(L.trackVessels(g2, s2, [departing("08:05")], at)[0].trip.tripId, "t1", "left late: still t1");
  // Pulled away from N (t1's destination), so it can't be on t1.
  assert.equal(L.trackVessels(g2, s2, [fix({ lat: 37.85, sog: 20, cog: 0, stopAt: { lat: 37.90, lon: -122.40, time: leftAt("08:14") }, movingSince: leftAt("08:15") })], at)[0].trip, null, "left from the wrong terminal");
  // Left S at 8:01 on t1, turned round at N unheard (no stopped fix there), now coming back into S
  // at 9:05 on t2: the 8:01 departure from S is out of date, so t2 (into S) still matches.
  const at9 = new Date("2026-11-30T17:05:00Z");
  const [back] = L.trackVessels(g2, L.buildSchedule(g2, at9), [fix({ lat: 37.82, sog: 18, cog: 180, time: at9.toISOString(),
    stopAt: { lat: 37.80, lon: -122.40, time: leftAt("08:00") }, movingSince: leftAt("08:01") })], at9);
  assert.equal(back.trip?.tripId, "t2", "returning boat matched despite its stale departure terminal");
  // Out of Larkspur the feed can go quiet for 15+ min. A moving boat last heard 15 min ago, on time
  // for t1 then, is still put on t1 (marked stale), with its ETA counted from that fix.
  const [quiet] = L.trackVessels(g2, s2, [fix({ lat: 37.82, sog: 18, cog: 0, time: new Date(at - 15 * 60000).toISOString(),
    stopAt: { lat: 37.80, lon: -122.40, time: leftAt("08:00") }, movingSince: leftAt("08:01") })], at);
  assert.equal(quiet.trip?.tripId, "t1", "quiet boat still on its run");
  assert.equal(quiet.stale, true);
  assert.ok(Math.abs(quiet.trip.arrDelay) <= 2, `on time from its 8:10 fix: ${quiet.trip.arrDelay}`);
  // ...but not once it should have arrived (fix near N 25 min ago), nor after 30 min of silence.
  assert.equal(L.trackVessels(g2, s2, [fix({ lat: 37.89, sog: 18, cog: 0, time: new Date(at - 25 * 60000).toISOString() })], at)[0].trip, null, "should have arrived");
  assert.equal(L.trackVessels(g2, s2, [fix({ lat: 37.81, sog: 18, cog: 0, time: new Date(at - 31 * 60000).toISOString() })], at)[0].trip, null, "silent over 30 min");
  // ETA counts from when the position was reported: the same fix 3 min old arrives 3 min sooner.
  const [old3] = L.trackVessels(g2, s2, [fix({ lat: 37.85, sog: 20, cog: 0, time: new Date(at - 3 * 60000).toISOString() })], at);
  assert.equal(old3.trip.eta, 8 * 60 + 33);
  assert.equal(old3.stale, false);
  // Open Waters reports each boat about every 5 min, a minute or two late: 7 min is normal, 10 isn't.
  assert.equal(L.trackVessels(g2, s2, [fix({ lat: 37.85, sog: 20, cog: 0, time: new Date(at - 7 * 60000).toISOString() })], at)[0].stale, false, "moving boat heard 7 min ago");
  assert.equal(L.trackVessels(g2, s2, [fix({ lat: 37.85, sog: 20, cog: 0, time: new Date(at - 10 * 60000).toISOString() })], at)[0].stale, true, "moving boat not heard for 10 min");
  // Two northbound runs both past arrival (9:35 and 9:50) and a boat still short of Sausalito at
  // 9:55: it's finishing the later run, not the earlier one very late.
  const g2b = { ...g2, trips: [...g2.trips, { route_id: "R", service_id: "WK", trip_id: "tx", direction_id: "0", shape_id: "up", block_id: "C" }],
    stopTimes: [...g2.stopTimes, { trip_id: "tx", stop_id: "S", departure_time: "09:05:00", stop_sequence: "1" }, { trip_id: "tx", stop_id: "N", arrival_time: "09:35:00", stop_sequence: "2" }] };
  const at2 = new Date("2026-11-30T17:55:00Z");
  const [fin] = L.trackVessels(g2b, L.buildSchedule(g2b, at2), [fix({ lat: 37.89, sog: 20, cog: 0, time: at2.toISOString() })], at2);
  assert.equal(fin.trip.tripId, "t3");
  // A boat just out of S heading north at 9:05 would be t1 (8:00-8:30) about 27 minutes late, more
  // likely a boat repositioning than a late run: leave it unmatched.
  const at3 = new Date("2026-11-30T17:05:00Z");
  const [rep] = L.trackVessels(g2, L.buildSchedule(g2, at3), [fix({ lat: 37.81, sog: 20, cog: 0, time: at3.toISOString() })], at3);
  assert.equal(rep.state, "underway");
  assert.equal(rep.trip, null);

  // Boat swap: MARIN sails t1 (8:00 S->N), then ties up at N. NAPA, a different boat, is later seen
  // on the same track; t1 is MARIN's, so NAPA mustn't take it over (or inherit its lateness).
  const ran = new Map(), mem = new Map();
  const a1 = new Date("2026-11-30T16:20:00Z");
  L.trackVessels(g2, s2, [fix({ lat: 37.85, sog: 20, cog: 0, time: a1.toISOString() })], a1, mem, ran);
  assert.equal(ran.get("t1").name, "MARIN");
  const a2 = new Date("2026-11-30T16:33:00Z");
  const [m2, n2] = L.trackVessels(g2, s2, [fix({ lat: 37.9001, sog: 0, time: a2.toISOString() }),
    fix({ mmsi: "2", name: "NAPA", lat: 37.86, sog: 18, cog: 0, time: a2.toISOString() })], a2, mem, ran);
  assert.equal(m2.state, "docked");
  assert.equal(m2.next.tripId, "t2", "MARIN's next run");
  assert.equal(n2.trip, null, "NAPA not matched to MARIN's t1");
  // A wrong early claim doesn't stick: a boat matched to a trip loses its clashing claims.
  const r2 = new Map([["t3", { mmsi: "1", name: "MARIN", at: a1.getTime() }]]);
  L.trackVessels(g2, s2, [fix({ lat: 37.85, sog: 20, cog: 0, time: a1.toISOString() })], a1, new Map(), r2);
  assert.deepEqual([...r2.keys()], ["t1"], "later t3 claim dropped once MARIN is seen on t1");
  // ...but a boat seen leaving t1's terminal after its departure time takes t1 from an earlier
  // claim (MARIN repositioning along the same channel had been taken for it).
  const r3 = new Map([["t1", { mmsi: "1", name: "MARIN", at: a1.getTime() }]]), m3 = new Map([["1", "B"]]);
  const [s3v] = L.trackVessels(g2, s2, [fix({ mmsi: "4", name: "SONOMA", lat: 37.85, sog: 20, cog: 0,
    stopAt: { lat: 37.80, lon: -122.40, time: leftAt("08:00") }, movingSince: leftAt("08:06") })], at, m3, r3);
  assert.equal(s3v.trip.tripId, "t1", "seen leaving S late: SONOMA is t1");
  assert.equal(r3.get("t1").name, "SONOMA");
  assert.equal(m3.has("1"), false, "MARIN's block guess dropped");
  // A boat on no sailing heading into N 2.2 km out at 12 kn at 8:35, when t2 leaves N at 8:40:
  // the boat for t2, leaving a little late (~6 min to get in + 2 to tie up).
  const a4 = new Date("2026-11-30T16:35:00Z");
  const r4 = new Map([["t1", { mmsi: "1", name: "MARIN", at: a4.getTime() }]]);
  const [ap] = L.trackVessels(g2, s2, [fix({ mmsi: "3", name: "NAPA", lat: 37.88, sog: 12, cog: 0, time: a4.toISOString() })], a4, new Map(), r4);
  assert.equal(ap.trip, null);
  assert.equal(ap.next.tripId, "t2");
  assert.equal(ap.approaching, "Sausalito");
  assert.equal(ap.next.estDep, 8 * 60 + 44);
  // t2 is N's first sailing of the day: a boat heading in is its boat from an hour ahead (SONOMA,
  // coming over to Sausalito at 6:30 for the 7:05), not only from 30 min.
  const early = new Date("2026-11-30T15:45:00Z"); // 7:45, t2 at 8:40 is 55 min away
  const [ea] = L.trackVessels(g2, s2, [fix({ mmsi: "3", name: "NAPA", lat: 37.88, sog: 12, cog: 0, time: early.toISOString() })], early);
  assert.equal(ea.next?.tripId, "t2", "first sailing from N, 55 min ahead");
  // S's first sailing is t1 at 8:00; t3 at 9:20 isn't a first sailing, so 55 min ahead is too early.
  const early3 = new Date("2026-11-30T16:25:00Z"); // 8:25
  const [e3] = L.trackVessels(g2, s2, [fix({ mmsi: "3", name: "NAPA", lat: 37.82, sog: 12, cog: 180, time: early3.toISOString() })], early3, new Map(), new Map([["t1", { mmsi: "1", name: "MARIN", at: early3.getTime() }]]));
  assert.equal(e3.next, null, "not t3, 55 min ahead");
  // The boat that usually runs each sailing, for the board to name as a guess.
  const usualOut = {};
  L.trackVessels(g2, s2, [], early, new Map(), new Map(), new Set(), new Map([["Sausalito>San Francisco@520", { 7: 3, 8: 1 }]]), usualOut);
  assert.deepEqual(usualOut, { t2: "7" }, "t2 usually boat 7 (3 of 4 days)");
  // ...but not while boat 7 is working another block today.
  const busyOut = {};
  L.trackVessels(g2, s2, [], early, new Map([["7", "OTHER"]]), new Map(), new Set(), new Map([["Sausalito>San Francisco@520", { 7: 3, 8: 1 }]]), busyOut);
  assert.deepEqual(busyOut, {}, "not a boat seen on another block today");
  // A boat at S at 8:35, slow, pointing along N -> S: not "arriving" on t2, which leaves N at 8:40
  // (MARIN off the SF Ferry Building at 9:20 was taken for the 9:25 from Larkspur).
  const [idle] = L.trackVessels(g2, s2, [fix({ mmsi: "5", name: "MARIN", lat: 37.801, sog: 3.2, cog: 180, time: a4.toISOString() })], a4, new Map(), new Map(r4));
  assert.notEqual(idle.trip?.tripId, "t2", "can't be near the end of a sailing that hasn't left");
  // Docked at S at 7:50 with history saying it usually runs t3 (9:20): t3 is on block B, whose first
  // sailing still to leave from S is t1 (8:00), so it's t1's boat (GOLDEN GATE at Larkspur, 22 Dec).
  const dawn = new Date("2026-11-30T15:50:00Z");
  const [dz] = L.trackVessels(g2, s2, [fix({ mmsi: "9", name: "GOLDEN GATE", lat: 37.80, sog: 0, time: dawn.toISOString() })], dawn, new Map(), new Map(), new Set(), new Map([["San Francisco>Sausalito@560", { 9: 3 }]]));
  assert.equal(dz.next?.tripId, "t1", "its usual block's first sailing, not the later one it usually runs");
  // Same boat heading away from N: not coming in to start t2.
  assert.equal(L.trackVessels(g2, s2, [fix({ mmsi: "3", lat: 37.88, sog: 12, cog: 180, time: a4.toISOString() })], a4, new Map(), new Map(r4))[0].approaching, undefined);
}

// ---- multi-stop ("Triangle") trips fold into the routes they serve; per-stop ETAs ----
{
  // Terminals on a line north of SF: SF 37.80, Tiburon 37.85, Angel Island 37.90 (all lon -122.40).
  const stop = (id, name, lat) => ({ stop_id: id, stop_name: name, stop_lat: String(lat), stop_lon: "-122.40" });
  const g3 = {
    stops: [stop("S", "San Francisco-Gate B", 37.80), stop("T", "Tiburon", 37.85), stop("A", "Angel Island", 37.90)],
    routes: [{ route_id: "TBSF" }, { route_id: "TRIA" }],
    calendar: [{ service_id: "WK", monday: "1", start_date: "20260101", end_date: "20271231" }], calendarDates: [],
    trips: [
      { route_id: "TBSF", service_id: "WK", trip_id: "d1", direction_id: "0", shape_id: "st", block_id: "X" },
      { route_id: "TBSF", service_id: "WK", trip_id: "d2", direction_id: "1", shape_id: "ts", block_id: "X" },
      { route_id: "TRIA", service_id: "WK", trip_id: "loop", direction_id: "0", shape_id: "loop", block_id: "Y" },
    ],
    stopTimes: [
      ["d1", "S", "07:00", "07:00", 1], ["d1", "T", "07:20", "07:20", 2], ["d2", "T", "07:30", "07:30", 1], ["d2", "S", "07:50", "07:50", 2],
      ["loop", "S", "08:00", "08:00", 1], ["loop", "T", "08:20", "08:25", 2], ["loop", "A", "08:40", "08:45", 3], ["loop", "S", "09:20", "09:20", 4],
    ].map(([trip_id, stop_id, a, d, seq]) => ({ trip_id, stop_id, arrival_time: a + ":00", departure_time: d + ":00", stop_sequence: String(seq) })),
    shapes: [
      ["st", [37.80, 37.85]], ["ts", [37.85, 37.80]],
      ["loop", [37.80, 37.85, 37.90, 37.85, 37.80]], // out to Angel Island and straight back
    ].flatMap(([shape_id, lats]) => lats.map((lat, i) => ({ shape_id, shape_pt_lat: String(lat), shape_pt_lon: i === 3 ? "-122.401" : "-122.40", shape_pt_sequence: String(i + 1) }))),
  };
  const at = new Date("2026-11-30T16:10:00Z"); // 8:10 AM
  const s3 = L.buildSchedule(g3, at);
  assert.deepEqual(s3.routes.map((r) => r.id), ["TBSF"], "TRIA folds away");
  const out = s3.routes[0].directions.find((d) => d.from === "San Francisco");
  const back = s3.routes[0].directions.find((d) => d.from === "Tiburon");
  const outLoop = out.trips.find((t) => t.tripId === "loop"), backLoop = back.trips.find((t) => t.tripId === "loop");
  assert.deepEqual([outLoop.dep, outLoop.arr, outLoop.board, outLoop.alight, outLoop.continues], [480, 500, 0, 1, ["Angel Island", "San Francisco"]]);
  assert.deepEqual([backLoop.dep, backLoop.arr, backLoop.stops], [505, 560, ["Tiburon", "Angel Island", "San Francisco"]], "Tiburon -> SF via Angel Island, timed at Tiburon");
  // Weekends: 511's "Angel Island - San Francisco Ferry" route has no sailings of its own, only
  // loop calls. They make it a route, both ways, so Angel Island riders have a board.
  const g3w = { ...g3, routes: [...g3.routes, { route_id: "AISF", route_long_name: "Angel Island - San Francisco Ferry" }] };
  const ais = L.buildSchedule(g3w, at).routes.find((r) => r.id === "AISF");
  assert.ok(ais, "Angel Island route from the loop's calls");
  const toAI = ais.directions.find((d) => d.from === "San Francisco" && d.to === "Angel Island");
  const fromAI = ais.directions.find((d) => d.from === "Angel Island" && d.to === "San Francisco");
  assert.deepEqual([toAI.trips[0].tripId, toAI.trips[0].dep, toAI.trips[0].arr, toAI.trips[0].stops], ["loop", 480, 520, ["San Francisco", "Tiburon", "Angel Island"]]);
  assert.deepEqual([fromAI.trips[0].dep, fromAI.trips[0].arr], [525, 560]);
  assert.deepEqual(L.buildSchedule(g3w, at).routes.map((r) => r.id).sort(), ["AISF", "TBSF"], "Triangle still folds away");
  // Boat halfway SF -> Tiburon at 8:10, 20 kn: 2.76 km = 4.5 min + 2 docking -> 8:16 at that speed, but
  // boats are rarely early: due Tiburon 8:20 as timetabled; waits to 8:25.
  const [v] = L.trackVessels(g3, s3, [{ mmsi: "1", name: "SONOMA", lat: 37.825, lon: -122.40, sog: 20, cog: 0, time: at.toISOString() }], at);
  assert.equal(v.trip.tripId, "loop");
  const [sf, tib, ai, sf2] = v.trip.stopEtas;
  assert.ok(sf.passed && !tib.passed && !ai.passed && !sf2.passed);
  assert.equal(tib.eta, 8 * 60 + 20, "not before its timetabled arrival");
  assert.ok(ai.eta >= 8 * 60 + 25 + 5 && ai.eta <= 8 * 60 + 45, `Angel Island eta after leaving Tiburon at 8:25: ${ai.eta}`);
  assert.ok(sf2.eta > ai.eta && v.trip.eta === sf2.eta);
  assert.ok(Math.abs(tib.km - 2.76) < 0.1, `km to Tiburon ${tib.km}`);
  // Below cruising speed each leg goes at its own timetabled pace, not the whole loop's average
  // (which counts the waits at each stop as sailing time): on time at Tiburon means about on time
  // back at SF, not 17 min late.
  const [slowLoop] = L.trackVessels(g3, s3, [{ mmsi: "1", name: "SONOMA", lat: 37.825, lon: -122.40, sog: 8, cog: 0, time: at.toISOString() }], at);
  assert.equal(slowLoop.trip?.tripId, "loop");
  assert.ok(slowLoop.trip.arrDelay <= 3, `back at SF about on time: ${slowLoop.trip.arrDelay} min late`);
  // Tied up at Angel Island at 9:25, after the loop was due back at SF (9:20): still on the loop it
  // was seen running, due back late, not dropped from it (SONOMA, 19 Dec, held at Angel Island).
  const late = new Date("2026-11-30T17:25:00Z"), ranLoop = () => new Map([["loop", { mmsi: "1", name: "SONOMA", at: late.getTime() - 3600000, key: "x" }]]);
  const atAI = { mmsi: "1", name: "SONOMA", lat: 37.90, lon: -122.40, sog: 0, cog: null, time: late.toISOString() };
  const [held] = L.trackVessels(g3, s3, [atAI], late, new Map(), ranLoop());
  assert.equal(held.trip?.tripId, "loop", "still on the loop at Angel Island");
  assert.equal(held.trip.atStop, "Angel Island");
  assert.deepEqual(held.trip.stopEtas.map((x) => x.passed), [true, true, false, false]);
  assert.equal(held.trip.eta, 9 * 60 + 26 + 35, "leaves in a minute, then the timetabled 35 min back to SF");
  assert.equal(held.trip.arrDelay, 41);
  // Not without having been seen on it: a boat tied up at Angel Island could be on its own business.
  assert.equal(L.trackVessels(g3, s3, [atAI], late)[0].trip, null);
  // During the timetabled stop (8:42, due to leave 8:45) it's on time.
  const dwell = new Date("2026-11-30T16:42:00Z");
  const [stopping] = L.trackVessels(g3, s3, [{ ...atAI, time: dwell.toISOString() }], dwell, new Map(), ranLoop());
  assert.equal(stopping.trip?.tripId, "loop");
  assert.equal(stopping.trip.arrDelay, 0);
  // Still shows lateness: 20 min later at the same spot, it'll get in after 8:20.
  const at2 = new Date(at.getTime() + 20 * 60000);
  const [slow] = L.trackVessels(g3, L.buildSchedule(g3, at2), [{ mmsi: "1", name: "SONOMA", lat: 37.825, lon: -122.40, sog: 20, cog: 0, time: at2.toISOString() }], at2);
  assert.ok(slow.trip && slow.trip.stopEtas[1].eta > 8 * 60 + 20, `late at Tiburon: ${slow.trip?.stopEtas[1].eta}`);
}

// ---- gates: arrival gate per trip, gate positions, which gate a docked boat is at ----
{
  assert.deepEqual(gf.directions[1].trips.map((t) => [t.tripId, t.toStop, t.arrGate]), [["d", "43000", "C"]]);
  const g4 = {
    stops: [{ stop_id: "B", stop_name: "San Francisco-Gate B", stop_lat: "37.7965", stop_lon: "-122.3935" },
      { stop_id: "C", stop_name: "San Francisco-Gate C", stop_lat: "37.7955", stop_lon: "-122.3925" },
      { stop_id: "N", stop_name: "Sausalito", stop_lat: "37.8565", stop_lon: "-122.4784" }],
    routes: [{ route_id: "R" }], calendar: [{ service_id: "WK", monday: "1", start_date: "20260101", end_date: "20271231" }], calendarDates: [],
    trips: [{ route_id: "R", service_id: "WK", trip_id: "out", direction_id: "0", block_id: "K" }],
    stopTimes: [{ trip_id: "out", stop_id: "C", departure_time: "08:30:00", stop_sequence: "1" }, { trip_id: "out", stop_id: "N", arrival_time: "09:00:00", stop_sequence: "2" }],
    shapes: [],
  };
  const at = new Date("2026-11-30T16:20:00Z");
  const s4 = L.buildSchedule(g4, at);
  assert.deepEqual(s4.gates.map((x) => [x.terminal, x.gate]), [["San Francisco", "B"], ["San Francisco", "C"]]);
  // Timetable says Gate C, but the boat is tied up at B (~10 m from B, ~140 m from C).
  const [v] = L.trackVessels(g4, s4, [{ mmsi: "9", name: "NAPA", lat: 37.7966, lon: -122.3935, sog: 0, time: at.toISOString() }], at);
  assert.equal(v.state, "docked");
  assert.equal(v.atGate, "B");
  assert.equal(v.next.tripId, "out");
  assert.equal(v.next.gate, "C");
  // Gates too close together to tell apart -> no guess.
  assert.equal(L.gateAt([{ terminal: "X", gate: "B", lat: 37.8, lon: -122.4 }, { terminal: "X", gate: "C", lat: 37.80005, lon: -122.4 }], "X", [-122.4 * Math.cos(37.85 * Math.PI / 180) * 111.32, 37.8 * 110.57]), null);
}

// ---- gate closures in GG alerts ----
{
  const gn = (header, description = "") => L.gateNotices([{ id: "a", header, description }]).map((n) => [n.closed, n.use]);
  assert.deepEqual(gn("Gate C Closure", "Gate C at the SF Ferry Building is temporarily out of service. Larkspur and Sausalito ferries will depart from Gate B."), [[["C"], "B"]]);
  assert.deepEqual(gn("All boats will board at Gate B while Gate C is closed for repairs"), [[["C"], "B"]], "B is where to board, not closed");
  assert.deepEqual(gn("Closure of Gate C", "Ferries relocated to Gate E."), [[["C"], "E"]]);
  assert.deepEqual(gn("Gate C remains closed until further notice"), [[["C"], null]]);
  assert.deepEqual(gn("Gates B and C are closed"), [[["B", "C"], null]]);
  assert.deepEqual(gn("Sausalito 3:05 PM departure operated by a smaller vessel"), []);
  assert.deepEqual(L.parseGateOverrides("C>B, e").map((n) => [n.closed, n.use]), [[["C"], "B"], [["E"], null]]);
  assert.deepEqual(L.parseGateOverrides(""), []);
  const dated = (d) => L.parseGateOverrides("C>B until 2027-01-08", new Date(d)).map((n) => [n.closed, n.use, n.text]);
  assert.deepEqual(dated("2027-01-09T07:59:00Z"), [[["C"], "B", "Set by the board's operator, through 1/8"]], "11:59 PM on the 8th, Pacific");
  assert.deepEqual(dated("2027-01-09T08:01:00Z"), [], "lifted on the 9th");
}

// ---- round trip passing a terminal twice: SF -> Tiburon (north), then east to Angel Island ----
{
  const stop = (id, name, lat, lon) => ({ stop_id: id, stop_name: name, stop_lat: String(lat), stop_lon: String(lon) });
  const g5 = {
    stops: [stop("S", "San Francisco-Gate B", 37.80, -122.40), stop("T", "Tiburon", 37.85, -122.40), stop("A", "Angel Island", 37.85, -122.36)],
    routes: [{ route_id: "TBSF" }], calendar: [{ service_id: "WK", monday: "1", start_date: "20260101", end_date: "20271231" }], calendarDates: [],
    trips: [{ route_id: "TBSF", service_id: "WK", trip_id: "tri", direction_id: "0", shape_id: "tri", block_id: "Z" },
      { route_id: "TBSF", service_id: "WK", trip_id: "plain", direction_id: "0", block_id: "Z" }], // a 2-stop trip so the route shows
    stopTimes: [["tri", "S", "16:00", "16:00", 1], ["tri", "T", "16:20", "16:30", 2], ["tri", "A", "16:45", "16:50", 3], ["tri", "S", "17:25", "17:25", 4],
      ["plain", "S", "07:00", "07:00", 1], ["plain", "T", "07:20", "07:20", 2]]
      .map(([trip_id, stop_id, a, d, seq]) => ({ trip_id, stop_id, arrival_time: a + ":00", departure_time: d + ":00", stop_sequence: String(seq) })),
    shapes: [[37.80, -122.40], [37.85, -122.40], [37.85, -122.36], [37.80, -122.40]]
      .map(([lat, lon], i) => ({ shape_id: "tri", shape_pt_lat: String(lat), shape_pt_lon: String(lon), shape_pt_sequence: String(i + 1) })),
  };
  const at = new Date("2026-12-01T00:37:00Z"); // 4:37 PM
  // Just past Tiburon heading east, nearer the SF -> Tiburon leg (running north) than the leg it's on.
  const [v] = L.trackVessels(g5, L.buildSchedule(g5, at), [{ mmsi: "5", name: "SONOMA", lat: 37.8485, lon: -122.3992, sog: 8, cog: 108, time: at.toISOString() }], at);
  assert.equal(v.trip?.tripId, "tri", "matched on the Tiburon -> Angel Island leg");
  assert.ok(v.trip.stopEtas[1].passed && !v.trip.stopEtas[2].passed, "Tiburon passed, Angel Island ahead");
}

// ---- pickup / drop-off flags: SF 5:35 PM -> Tiburon, then empty back to Larkspur ----
{
  const g6 = (lastDropOff) => ({
    stops: [{ stop_id: "S", stop_name: "San Francisco-Gate B" }, { stop_id: "T", stop_name: "Tiburon" }, { stop_id: "L", stop_name: "Larkspur" }],
    routes: [{ route_id: "LSSF" }, { route_id: "TBSF" }],
    calendar: [{ service_id: "WK", monday: "1", start_date: "20260101", end_date: "20271231" }], calendarDates: [],
    trips: [["LSSF", "lk"], ["TBSF", "tb"], ["TBSF", "x"], ["LSSF", "dead"]].map(([route_id, trip_id]) => ({ route_id, service_id: "WK", trip_id, direction_id: "0" })),
    stopTimes: [
      ["lk", "S", "17:20", 1], ["lk", "L", "17:55", 2], ["tb", "S", "16:00", 1], ["tb", "T", "16:30", 2],
      ["x", "S", "17:35", 1], ["x", "T", "18:05", 2], ["x", "L", "18:50", 3, lastDropOff],
      ["dead", "S", "19:00", 1, "", "1"], ["dead", "L", "19:35", 2], // no pickup at SF: repositioning
    ].map(([trip_id, stop_id, t, seq, drop_off_type = "", pickup_type = ""]) => ({ trip_id, stop_id, arrival_time: t + ":00", departure_time: t + ":00", stop_sequence: String(seq), drop_off_type, pickup_type })),
  });
  const legs = (sc) => sc.routes.flatMap((r) => r.directions.flatMap((d) => d.trips.map((t) => `${r.id} ${t.stops.join(">")} ${t.tripId}${t.continues?.length ? " +" + t.continues.join(",") : ""}`))).sort();
  assert.deepEqual(legs(L.buildSchedule(g6("1"), now)), ["LSSF San Francisco>Larkspur lk", "TBSF San Francisco>Tiburon tb", "TBSF San Francisco>Tiburon x"],
    "no Larkspur leg, no 'continues to Larkspur', no repositioning trip");
  assert.ok(legs(L.buildSchedule(g6(""), now)).includes("LSSF San Francisco>Tiburon>Larkspur x"), "a real drop-off at Larkspur is still offered");
  // 511 doesn't actually flag it: the EMPTY_HOPS setting (Tiburon>Larkspur) does the same job.
  const hops = { emptyHops: L.parseEmptyHops("Tiburon>Larkspur, Larkspur>Tiburon") };
  assert.deepEqual(L.parseEmptyHops("Tiburon>Larkspur, Larkspur>Tiburon,bad"), [["Tiburon", "Larkspur"], ["Larkspur", "Tiburon"]]);
  assert.deepEqual(legs(L.buildSchedule(g6(""), now, hops)), ["LSSF San Francisco>Larkspur lk", "TBSF San Francisco>Tiburon tb", "TBSF San Francisco>Tiburon x"]);
}

// ---- departure time picks the sailing: left SF 4:38 -> the 4:30, not the 3:50 ----
{
  const g7 = {
    stops: [{ stop_id: "S", stop_name: "San Francisco-Gate B", stop_lat: "37.80", stop_lon: "-122.40" }, { stop_id: "N", stop_name: "Larkspur", stop_lat: "37.97", stop_lon: "-122.40" }],
    routes: [{ route_id: "LSSF" }], calendar: [{ service_id: "WK", monday: "1", start_date: "20260101", end_date: "20271231" }], calendarDates: [],
    trips: [["a350", "B1"], ["a430", "B2"]].map(([trip_id, block_id]) => ({ route_id: "LSSF", service_id: "WK", trip_id, direction_id: "0", shape_id: "up", block_id })),
    stopTimes: [["a350", "15:50", "16:25"], ["a430", "16:30", "17:05"]]
      .flatMap(([trip_id, d, e]) => [{ trip_id, stop_id: "S", departure_time: d + ":00", stop_sequence: "1" }, { trip_id, stop_id: "N", arrival_time: e + ":00", stop_sequence: "2" }]),
    shapes: [37.80, 37.97].map((lat, i) => ({ shape_id: "up", shape_pt_lat: String(lat), shape_pt_lon: "-122.40", shape_pt_sequence: String(i + 1) })),
  };
  const at = new Date("2026-12-01T01:00:00Z"); // 5:00 PM
  const s7 = L.buildSchedule(g7, at);
  const t = (hhmm) => new Date(`2026-11-30T${hhmm}:00-08:00`).toISOString();
  // 1 km out of Larkspur, fix 2 min old: well ahead of the 4:30's timetable, which on position alone
  // scores about the same as the 3:50 running late.
  const boat = (o) => ({ mmsi: "7", name: "MENDOCINO", lat: 37.961, lon: -122.40, sog: 20, cog: 0, time: new Date(at - 108000).toISOString(),
    stopAt: { lat: 37.80, lon: -122.40, time: t("16:34") }, movingSince: t("16:38"), ...o });
  const [m] = L.trackVessels(g7, s7, [boat()], at);
  assert.equal(m.trip?.tripId, "a430", "left SF 4:38: on the 4:30");
  // No departure seen, and the log says MENDOCINO usually runs the 3:50: still the 4:30 on time,
  // not the 3:50 39 min late.
  const noDep = boat({ stopAt: undefined, movingSince: undefined });
  assert.equal(L.trackVessels(g7, s7, [noDep], at, new Map(), new Map(), new Set(), new Map([["San Francisco>Larkspur@950", { 7: 4 }]]))[0].trip?.tripId, "a430");
  assert.equal(m.trip.arrDelay, 0, "ahead of its timetable: shown on time (boats are rarely early), not 39 min late");
  // Off the drawn track by 1.5 km: still matched when it was seen leaving on time, not otherwise.
  const off = { lon: -122.40 + 1.5 / 87.9 };
  assert.equal(L.trackVessels(g7, s7, [boat(off)], at)[0].trip?.tripId, "a430", "off track but left on time");
  assert.equal(L.trackVessels(g7, s7, [boat({ ...off, stopAt: undefined, movingSince: undefined })], at)[0].trip, null, "off track, departure unknown");
  // Just out of the terminal at 9 kn (a slow zone): the rest of the run goes at the timetable's pace,
  // not 9 kn all the way (which made MENDOCINO's 5:15 from Larkspur look 45 min late).
  const at2 = new Date("2026-12-01T00:36:00Z"); // 4:36 PM
  const [slow] = L.trackVessels(g7, L.buildSchedule(g7, at2), [boat({ lat: 37.815, sog: 9, time: at2.toISOString(),
    stopAt: { lat: 37.80, lon: -122.40, time: t("16:30") }, movingSince: t("16:34") })], at2);
  assert.equal(slow.trip?.tripId, "a430");
  assert.ok(slow.trip.arrDelay <= 5, `about on time, not ~30 min late: ${slow.trip.arrDelay}`);
}

// ---- a boat tied up at SF with no remembered block takes the sailing that hasn't left yet ----
{
  const g8 = {
    stops: [{ stop_id: "S", stop_name: "San Francisco-Gate B", stop_lat: "37.80", stop_lon: "-122.40" }, { stop_id: "L", stop_name: "Larkspur", stop_lat: "37.97", stop_lon: "-122.40" },
      { stop_id: "T", stop_name: "Tiburon", stop_lat: "37.87", stop_lon: "-122.45" }],
    routes: [{ route_id: "LSSF" }, { route_id: "TBSF" }], calendar: [{ service_id: "WK", monday: "1", start_date: "20260101", end_date: "20271231" }], calendarDates: [],
    trips: [["LSSF", "lk525", "B1"], ["TBSF", "tb535", "B2"]].map(([route_id, trip_id, block_id]) => ({ route_id, service_id: "WK", trip_id, direction_id: "0", block_id })),
    stopTimes: [["lk525", "L", "17:25", "18:00"], ["tb535", "T", "17:35", "18:05"]]
      .flatMap(([trip_id, to, d, e]) => [{ trip_id, stop_id: "S", departure_time: d + ":00", stop_sequence: "1" }, { trip_id, stop_id: to, arrival_time: e + ":00", stop_sequence: "2" }]),
    shapes: [],
  };
  const at = new Date("2026-12-01T01:35:00Z"); // 5:35 PM
  const [sonoma] = L.trackVessels(g8, L.buildSchedule(g8, at), [{ mmsi: "4", name: "NAPA", lat: 37.8001, lon: -122.40, sog: 0, time: at.toISOString() }], at);
  assert.equal(sonoma.next?.tripId, "tb535", "the 5:35 to Tiburon, not the 5:25 to Larkspur that already left");
  const at2 = new Date("2026-12-01T01:27:00Z"); // 5:27: the 5:25 hasn't been seen to go; a late departure
  const [late] = L.trackVessels(g8, L.buildSchedule(g8, at2), [{ mmsi: "4", name: "NAPA", lat: 37.8001, lon: -122.40, sog: 0, time: at2.toISOString() }], at2);
  assert.equal(late.next?.tripId, "lk525", "2 min after departure time it's still the 5:25, leaving late");
  const at3 = new Date("2026-12-01T01:29:00Z"); // 5:29: 4 min after, still the 5:25 (not the 5:35)
  assert.equal(L.trackVessels(g8, L.buildSchedule(g8, at3), [{ mmsi: "4", name: "NAPA", lat: 37.8001, lon: -122.40, sog: 0, time: at3.toISOString() }], at3)[0].next?.tripId, "lk525");
  // ... unless NAPA usually runs the 5:35 to Tiburon: then it's for that, and the 5:25 is late on another boat.
  const usual = new Map([["San Francisco>Tiburon@1055", { 4: 5 }]]);
  assert.equal(L.trackVessels(g8, L.buildSchedule(g8, at3), [{ mmsi: "4", name: "NAPA", lat: 37.8001, lon: -122.40, sog: 0, time: at3.toISOString() }], at3,
    new Map(), new Map(), new Set(), usual)[0].next?.tripId, "tb535", "the sailing it usually runs");
  // ... but not when another boat has been seen working that block today: it's coming back for it.
  assert.equal(L.trackVessels(g8, L.buildSchedule(g8, at3), [{ mmsi: "4", name: "NAPA", lat: 37.8001, lon: -122.40, sog: 0, time: at3.toISOString() }], at3,
    new Map([["9", "B2"]]), new Map(), new Set(), usual)[0].next?.tripId, "lk525", "the block's own boat has its usual sailing");
  // GOLDEN GATE last heard tied up at SF at 5:22, silent since: assumed to have left on the 5:25.
  const gg = { mmsi: "3", name: "GOLDEN GATE", lat: 37.8001, lon: -122.40, sog: 0, time: new Date("2026-12-01T01:22:00Z").toISOString() };
  const both = L.trackVessels(g8, L.buildSchedule(g8, at), [gg, { mmsi: "4", name: "NAPA", lat: 37.8001, lon: -122.40, sog: 0, time: at.toISOString() }], at);
  assert.equal(both[0].trip?.tripId, "lk525", "assumed on the 5:25");
  assert.equal(both[0].trip.assumed, true);
  assert.equal(both[1].next?.tripId, "tb535", "NAPA still for the 5:35");
  // SONOMA is a Spaulding-class boat: they work Sausalito and Tiburon, rarely Larkspur. Tied up at SF
  // at 5:27 it's for the 5:35 to Tiburon, not the 5:25 to Larkspur leaving late.
  const spaulding = (o) => ({ mmsi: "5", name: "SONOMA", lat: 37.8001, lon: -122.40, sog: 0, ...o });
  assert.equal(L.trackVessels(g8, L.buildSchedule(g8, at2), [spaulding({ time: at2.toISOString() })], at2)[0].next?.tripId, "tb535", "Spaulding: not Larkspur");
  // Last heard at the dock at 5:22 and silent: not assumed onto the 5:25 to Larkspur.
  assert.equal(L.trackVessels(g8, L.buildSchedule(g8, at), [spaulding({ time: gg.time })], at)[0].trip, null);
  // Tied up at SF and silent on AIS for 20 min (boats often are at the dock): still the boat for its
  // next sailing from there, until that's due; after 30 min of silence, no longer.
  const quietAt = new Date("2026-12-01T01:22:00Z"); // 5:22
  const quiet = (min) => ({ mmsi: "4", name: "NAPA", lat: 37.8001, lon: -122.40, sog: 0, time: new Date(quietAt - min * 60000).toISOString() });
  assert.equal(L.trackVessels(g8, L.buildSchedule(g8, quietAt), [quiet(20)], quietAt)[0].next?.tripId, "lk525", "quiet at the dock for 20 min");
  assert.equal(L.trackVessels(g8, L.buildSchedule(g8, quietAt), [quiet(35)], quietAt)[0].next, null, "quiet for 35 min: not assumed");
  const quietLate = new Date("2026-12-01T01:27:00Z"); // 5:27: the 5:25 is due; a quiet boat isn't kept on it as "leaving late"
  assert.notEqual(L.trackVessels(g8, L.buildSchedule(g8, quietLate), [quiet(20)], quietLate)[0].next?.tripId, "lk525");
  // Holding just off the SF terminal (0.6 km out, 0.8 kn) at 5:27: still the boat for its next sailing.
  assert.equal(L.trackVessels(g8, L.buildSchedule(g8, at2), [{ mmsi: "4", name: "NAPA", lat: 37.8055, lon: -122.40, sog: 0.8, time: at2.toISOString() }], at2)[0].next?.tripId, "lk525", "holding off the dock");
  assert.equal(L.vesselClass("M/V Golden Gate"), "multihull");
  assert.equal(L.vesselClass("SAN FRANCISCO"), "spaulding");
  // Not once it should have arrived (6:00 + 5), nor for a boat heard at the dock long before.
  assert.equal(L.trackVessels(g8, L.buildSchedule(g8, new Date("2026-12-01T02:06:00Z")), [gg], new Date("2026-12-01T02:06:00Z"))[0].trip, null);
  assert.equal(L.trackVessels(g8, L.buildSchedule(g8, at), [{ ...gg, time: new Date("2026-12-01T01:00:00Z").toISOString() }], at)[0].trip, null, "heard 25 min before departure");
}

// ---- two SF departures 10 min apart: SONOMA left 5:42 (the 5:35 to Tiburon), GOLDEN GATE left
// ~5:25 unheard (the 5:25 to Larkspur). Was swapped: the 5:35 runs on empty to Larkspur, and 5:42 fit
// "the 5:25, 17 min late" as well as the 5:35. ----
{
  const g9 = {
    stops: [{ stop_id: "S", stop_name: "San Francisco-Gate B", stop_lat: "37.80", stop_lon: "-122.40" }, { stop_id: "T", stop_name: "Tiburon", stop_lat: "37.87", stop_lon: "-122.45" },
      { stop_id: "L", stop_name: "Larkspur", stop_lat: "37.95", stop_lon: "-122.50" }],
    routes: [{ route_id: "LSSF" }, { route_id: "TBSF" }], calendar: [{ service_id: "WK", monday: "1", start_date: "20260101", end_date: "20271231" }], calendarDates: [],
    trips: [["LSSF", "lk525", "B1"], ["TBSF", "x535", "B2"], ["TBSF", "tb", "B3"]].map(([route_id, trip_id, block_id]) => ({ route_id, service_id: "WK", trip_id, direction_id: "0", shape_id: "nw", block_id })),
    stopTimes: [["tb", "S", "16:00", 1], ["tb", "T", "16:25", 2], ["lk525", "S", "17:25", 1], ["lk525", "L", "18:00", 2], ["x535", "S", "17:35", 1], ["x535", "T", "18:00", 2], ["x535", "L", "18:30", 3]]
      .map(([trip_id, stop_id, t, seq]) => ({ trip_id, stop_id, arrival_time: t + ":00", departure_time: t + ":00", stop_sequence: String(seq) })),
    shapes: [[37.80, -122.40], [37.87, -122.45], [37.95, -122.50]]
      .map(([lat, lon], i) => ({ shape_id: "nw", shape_pt_lat: String(lat), shape_pt_lon: String(lon), shape_pt_sequence: String(i + 1) })),
  };
  const at = new Date("2026-12-01T01:50:00Z"); // 5:50 PM
  const sc = L.buildSchedule(g9, at, { emptyHops: L.parseEmptyHops("Tiburon>Larkspur") });
  const t = (hhmm) => new Date(`2026-11-30T${hhmm}:00-08:00`).toISOString();
  const sonoma = { mmsi: "4", name: "SONOMA", lat: 37.83, lon: -122.4214, sog: 18, cog: 330, time: at.toISOString(),
    stopAt: { lat: 37.80, lon: -122.40, time: t("17:37") }, movingSince: t("17:42") };
  // Heard at the dock at 5:22, then nothing until 5:38, already out in the bay.
  const gg = { mmsi: "3", name: "GOLDEN GATE", lat: 37.93, lon: -122.4875, sog: 18, cog: 334, time: at.toISOString(),
    stopAt: { lat: 37.80, lon: -122.40, time: t("17:22") }, movingSince: t("17:38") };
  const [s, g] = L.trackVessels(g9, sc, [sonoma, gg], at);
  assert.equal(s.trip?.tripId, "x535", "SONOMA left 5:42: the 5:35 to Tiburon");
  assert.equal(s.trip.to, "Tiburon", "tracked only as far as riders go");
  assert.ok(Math.abs(s.trip.arrDelay) <= 8, `about on time to Tiburon: ${s.trip.arrDelay}`);
  assert.equal(g.trip?.tripId, "lk525", "GOLDEN GATE: the 5:25 to Larkspur");
  assert.ok(Math.abs(g.trip.arrDelay) <= 8, `about on time to Larkspur: ${g.trip.arrDelay}`);
  // Even where both sailings go the same way, a boat that left at 5:42 is on the 5:35 (a bit ahead of
  // its timetable), not the 5:25 17 min late: that one's boat left before this one was heard.
  const fast = { ...sonoma, lat: 37.855, lon: -122.4393, sog: 25 };
  assert.equal(L.trackVessels(g9, L.buildSchedule(g9, at), [fast], at)[0].trip?.tripId, "x535", "left 5:42: the 5:35");
  // Heard at the dock at 5:22, next at 5:53 nearly at Larkspur: it left any time in between (the
  // 5:25), not at 5:53, which no sailing fits.
  const at2 = new Date("2026-12-01T01:54:00Z");
  const quiet = { ...gg, lat: 37.94, lon: -122.4938, time: new Date(at2 - 60000).toISOString(), movingSince: t("17:53") };
  assert.equal(L.trackVessels(g9, L.buildSchedule(g9, at2), [quiet], at2)[0].trip?.tripId, "lk525", "silent from the dock: still the 5:25");
}

// ---- the boat that usually runs a sailing: from past days' logs ----
{
  const days = [1, 2, 3].map((d) => ({ runs: { [`a${d}`]: { mmsi: "4", key: "San Francisco>Tiburon@1055" }, [`b${d}`]: { mmsi: d === 3 ? "4" : "3", key: "San Francisco>Larkspur@1045" } } }));
  const usual = L.usualBoats(days);
  assert.equal(L.usualBoat(usual, "San Francisco>Tiburon@1055"), "4");
  assert.equal(L.usualBoat(usual, "San Francisco>Larkspur@1045"), "3", "2 days of 3");
  assert.equal(L.usualBoat(L.usualBoats(days.slice(0, 1)), "San Francisco>Tiburon@1055"), null, "once isn't a habit");
  assert.equal(L.usualBoat(usual, "nope"), null);
  assert.equal(L.sailingKey({ from: "San Francisco", to: "Tiburon", dep: 1055 }), "San Francisco>Tiburon@1055");
}

// ---- the sailing log: same-kind days, and merging the tracker's claims ----
{
  assert.deepEqual(L.sameKindDates("20261209", 3), ["20261208", "20261207", "20261204"], "Wednesday: weekdays");
  assert.deepEqual(L.sameKindDates("20261212", 2), ["20261205", "20261128"], "Saturdays");
  assert.deepEqual(L.sameKindDates("20261213", 1), ["20261206"], "Sundays");
  const now = Date.parse("2026-12-09T02:00:00Z");
  const log = { old: { mmsi: "1", at: "2026-12-08T18:00:00Z" }, dropped: { mmsi: "2", at: "2026-12-09T01:30:00Z" } };
  const out = L.logRuns(log, new Map([["new", { mmsi: "3", name: "SONOMA", at: now, key: "k", block: "B" }]]), now);
  assert.deepEqual(Object.keys(out).sort(), ["new", "old"], "aged out stays; dropped claim goes");
  assert.deepEqual(out.new, { mmsi: "3", name: "SONOMA", key: "k", block: "B", at: "2026-12-09T02:00:00.000Z" });
  // Two writers: the later claim wins; a dropped claim goes only if it's still the stored one.
  const a = { at: "2026-12-09T01:00:00Z", mmsi: "1" }, b = { at: "2026-12-09T01:10:00Z", mmsi: "2" };
  assert.deepEqual(L.mergeLogs({ x: b, y: a }, { x: a, z: a }), { x: b, y: a, z: a });
  assert.deepEqual(L.mergeLogs({ x: a, y: b }, {}, { x: a, y: a }), { y: b }, "y was claimed again since");
}

// ---- the recorder runs only around sailings ----
{
  const sc = { routes: [{ directions: [{ trips: [{ dep: 17 * 60, arr: 17 * 60 + 35 }, { dep: 21 * 60, arr: 21 * 60 + 30 }] }] }] };
  const at = (hhmm) => new Date(`2026-12-09T${hhmm}:00-08:00`);
  assert.equal(L.sailingNear(sc, at("16:50")), true, "10 min before departure");
  assert.equal(L.sailingNear(sc, at("17:20")), true, "under way");
  assert.equal(L.sailingNear(sc, at("18:30")), false, "a gap between sailings");
  assert.equal(L.sailingNear(sc, at("21:44")), true, "just after the last arrival");
  assert.equal(L.sailingNear(sc, at("21:52")), false, "evening, after the last boat");
  assert.equal(L.sailingNear({ routes: [] }, at("12:00")), false, "no service");
}

// ---- request budget per window (Swiftly: 180 per 15 min; the board keeps to 150) ----
{
  const W = 15 * 60000, t0 = Date.parse("2026-12-17T20:00:00Z");
  let st = null, ok = 0;
  for (let i = 0; i < 80; i++) { const r = L.budgetStep(st, t0 + i * 1000, 2, 150, W); st = r.next; ok += r.ok; }
  assert.equal(ok, 75, "75 pairs of requests fit in 150");
  assert.equal(st.used, 150);
  assert.equal(L.budgetStep(st, t0 + W - 1, 2, 150, W).ok, false, "still the same window");
  const next = L.budgetStep(st, t0 + W, 2, 150, W);
  assert.deepEqual([next.ok, next.next.used], [true, 2], "a new window starts afresh");
}

// ---- SF Bay Ferry's runs, from its own feed ----
{
  const runs = {}, now = new Date("2026-12-17T20:00:00Z");
  const boat = (name, trip, o = {}) => ({ name, operator: "SB", trip: trip && { tripId: trip }, ...o });
  assert.equal(L.noteSbRuns(runs, [boat("ZALOPHUS", "oa1"), boat("LYRA", null), boat("KARL", "hb1", { stale: true })], now), true);
  assert.deepEqual(runs, { oa1: { name: "ZALOPHUS", at: "2026-12-17T20:00:00.000Z" } }, "only boats on a sailing, with a live fix");
  assert.equal(L.noteSbRuns(runs, [boat("ZALOPHUS", "oa1")], new Date(+now + 60000)), false, "already noted");
  assert.equal(runs.oa1.at, "2026-12-17T20:00:00.000Z", "keeps the first sighting");
  assert.equal(L.noteSbRuns(runs, [boat("CARINA", "oa1")], now), true, "the feed swapped boats: the latest wins");
  assert.equal(runs.oa1.name, "CARINA");
}

// ---- index.js loads and routes 404 ----
const fn = require("./index");
assert.equal(typeof fn.api, "function");


// ---- Golden Gate's own ferry alerts (goldengate.org Service Alerts page, "Ferry Alerts By Route") ----
{
  const item = (id, body) => `<a id="CT_Main_0_x_lnk" name="${id}"></a> <div class="alert-item"> ${body} </div>`;
  const section = (name, items) => `<div class="accordion-toggle"> <div class="accordion-header"> <div class="service-name"> ${name}</div> <div class="service-alert"> ${items.length} Alerts</div> </div> </div> <div class="accordion-content"> ${items.join(" ")} </div>`;
  const tide = item(155, `<p><b>BE PREPARED FOR SERVICE IMPACTS DUE TO KING TIDES ON BUS &amp; FERRY</b></p> <p>MORE INFO <a href="https://www.goldengate.org/king-tides/" target="_blank">HERE &gt;</a></p>`);
  const gate = item(557, `<p><b>12/8 ALL GGFERRY SERVICE FROM SF DEPARTS GATE B</b></p> <p>UNTIL FURTHER NOTICE</p>`);
  const clipper = item(364, `<p><b>SF CUSTOMERS BUY TICKETS FROM GATE C</b></p> <p>UNLESS USING <a href="https://www.clippercard.com/">CLIPPER</a>.</p>`);
  const park = item(411, `<p><b>PARK SMART AT GOLDEN GATE FERRY</b></p> <p>When parking at Larkspur Ferry Terminal, lock car doors.</p>`);
  const html = `<button class="alert-type accordion-toggle">Ferry Alerts By Route</button> <div class="accordion-content"> <div class=" by-agency">
    ${section("General Ferry Alerts", [tide, clipper, gate])} ${section("Larkspur Ferry", [tide, park, gate])} ${section("Sausalito Ferry", [tide])}
    ${section("Oracle Park Service", [item(900, "<p><b>GIANTS GAME SERVICE</b></p>")])}
    </div></div> <button class="alert-type accordion-toggle">Bus Alerts by Route</button> ${section("Route 101", [item(700, "<p><b>BUS DETOUR</b></p>")])}`;
  const routes = [{ id: "LSSF", terminals: ["San Francisco", "Larkspur"] }, { id: "SAUS", terminals: ["San Francisco", "Sausalito"] }];
  const a = L.parseGgFerryAlerts(html, routes);
  assert.deepEqual(a.map((x) => [x.id, x.informed.map((i) => i.route)]), [["gg-155", []], ["gg-364", []], ["gg-557", []], ["gg-411", ["LSSF"]]],
    "each alert once; general ones for every route; no bus or Oracle Park alerts");
  assert.equal(a[0].header, "BE PREPARED FOR SERVICE IMPACTS DUE TO KING TIDES ON BUS & FERRY");
  assert.equal(a[0].description, "", "'MORE INFO HERE >' is just the link");
  assert.equal(a[0].url, "https://www.goldengate.org/king-tides/");
  assert.equal(a[1].description, "UNLESS USING CLIPPER.");
  assert.equal(a[3].source, "goldengate.org");
  assert.deepEqual(L.parseGgFerryAlerts("<html>maintenance</html>", routes), []);
  // The Gate B alert closes SF's other gates; the ticketing one ("buy tickets from Gate C") doesn't.
  const sfGates = [{ terminal: "San Francisco", gate: "B" }, { terminal: "San Francisco", gate: "C" }, { terminal: "San Francisco", gate: "E" }, { terminal: "Larkspur", gate: "A" }];
  assert.deepEqual(L.gateNotices(a, sfGates).map((n) => [n.closed, n.use, n.alertId]), [[["C", "E"], "B", "gg-557"]]);
  assert.deepEqual(L.gateNotices([{ header: "All sailings from San Francisco depart from Gate E" }], sfGates).map((n) => [n.closed, n.use]), [[["B", "C"], "E"]]);
  assert.deepEqual(L.gateNotices(a, []), [], "no gate list: nothing to close");
  // GG's later wording, with no verb: "ALL GGFERRY TRIPS FROM SF OUT OF GATE B".
  assert.deepEqual(L.gateNotices([{ id: "gg-562", header: "12/17 ALL GGFERRY TRIPS FROM SF OUT OF GATE B UNTIL FURTHER NOTICE" }], sfGates).map((n) => [n.closed, n.use]), [[["C", "E"], "B"]]);
  assert.deepEqual(L.gateNotices([{ header: "SF CUSTOMERS BUY TICKETS FROM GATE C" }], sfGates), [], "tickets, not sailings");
  // Merged with 511's: the same headline once.
  const merged = L.mergeAlerts([{ id: "1", header: "12/8 All GGFerry service from SF departs Gate B" }], a);
  assert.deepEqual(merged.map((x) => x.id), ["1", "gg-155", "gg-364", "gg-411"]);
}

// ---- Golden Gate rider-alert bulletins: sailings replaced by buses ----
{
  const page = `<a href="https://content.govdelivery.com/accounts/CAGOLDEN/bulletins/4350314?reqfrom=share">here</a>
    <a href="https://content.govdelivery.com/accounts/CAGOLDEN/bulletins/4350314">again</a>`;
  assert.deepEqual(L.bulletinLinks(page), ["https://content.govdelivery.com/accounts/CAGOLDEN/bulletins/4350314"]);
  const html = `<h1>Rider Alert Friday 12/4 GGFerry Larkspur Service Disruptions</h1>
    <p>Golden Gate Bridge District sent this bulletin at 12/03/2026 06:46 PM PST</p>
    <p>Bus trips can take up to 55 minutes<br>and can accommodate up to three bikes.</p>
    <p><strong>Larkspur - San Francisco</strong><br>5:45 AM via bus<br>6:30 AM via ferry<br>2:10 PM via bus</p>
    <p><strong>San Francisco &#8211; Larkspur</strong><br>6:30 AM via bus<br>12:35 PM via ferry</p>
    <p>Bus pickup location in San Francisco Embarcadero &amp; Washington</p>`;
  const b = L.parseBusBulletin(html, ["San Francisco", "Larkspur"]);
  assert.equal(b.month, 12); assert.equal(b.day, 4); assert.equal(b.maxMin, 55);
  assert.deepEqual(b.sailings, [
    { from: "Larkspur", to: "San Francisco", dep: 345, mode: "bus" }, { from: "Larkspur", to: "San Francisco", dep: 390, mode: "ferry" },
    { from: "Larkspur", to: "San Francisco", dep: 850, mode: "bus" }, { from: "San Francisco", to: "Larkspur", dep: 390, mode: "bus" },
    { from: "San Francisco", to: "Larkspur", dep: 755, mode: "ferry" }]);
  assert.deepEqual(b.pickups, [{ terminal: "San Francisco", at: "Embarcadero & Washington" }]);
  assert.equal(L.parseBusBulletin("<p>Rider alert: ferries are running</p>"), null, "no date: ignored");
  // Matched to the timetable only on the bulletin's date, and only the sailings it calls buses.
  const trip = (tripId, dep, to) => ({ tripId, dep, stops: [null, to] });
  const sched = (ymd) => ({ serviceDate: ymd, routes: [{ directions: [
    { from: "Larkspur", trips: [trip("a", 345, "San Francisco"), trip("b", 390, "San Francisco")] },
    { from: "San Francisco", trips: [trip("c", 390, "Larkspur"), trip("d", 435, "Larkspur")] }] }] });
  const r = L.busReplacements(sched("20261204"), [{ ...b, url: "u" }]);
  assert.deepEqual(Object.keys(r).sort(), ["a|345|San Francisco", "c|390|Larkspur"]);
  assert.equal(r["c|390|Larkspur"].pickup, "Embarcadero & Washington");
  assert.equal(r["a|345|San Francisco"].pickup, null);
  // A bulletin that is the day's whole timetable: buses at their own times, cancellations, retimed ferries.
  const full = L.parseBusBulletin(`<p>Rider Alert, Monday, 12/14, some trips by bus. Bus trips can take up to 55 minutes.</p>
    <p>San Francisco - Larkspur<br>6:45 AM via bus<br>7:15 AM ferry<br>8:00 AM ferry, departing 8:15, arriving at 9:10 AM<br>11:50 AM ferry, 55-minute crossing, arriving at 12:45 PM<br>5:35 PM CANCELLED<br>6:00 PM via bus</p>
    <p>SAN FRANCISCO - TIBURON<br>12:10 PM added ferry service<br>5:35 PM via bus</p>`, ["San Francisco"]);
  assert.deepEqual(full.sailings.map((x) => [x.dep, x.mode, x.leaves ?? null, x.arr ?? null]),
    [[405, "bus", null, null], [435, "ferry", null, null], [480, "ferry", 495, 550], [710, "ferry", null, 765], [1055, "cancelled", null, null], [1080, "bus", null, null], [730, "added", null, null], [1055, "bus", null, null]]);
  const t2 = (tripId, dep, arr, ...stops) => ({ tripId, dep, arr, stops });
  const day = { serviceDate: "20261214", routes: [{ directions: [{ from: "San Francisco", trips: [t2("p", 390, 420, "San Francisco", "Larkspur"), t2("q", 435, 465, "San Francisco", "Larkspur"),
    t2("r", 480, 510, "San Francisco", "Larkspur"), t2("s", 710, 740, "San Francisco", "Larkspur"), t2("loop", 1055, 1110, "San Francisco", "Tiburon", "Larkspur"), t2("u", 1080, 1110, "San Francisco", "Larkspur")] },
  { from: "San Francisco", trips: [t2("loop", 1055, 1080, "San Francisco", "Tiburon"), t2("v", 745, 775, "San Francisco", "Tiburon")] }] }] };
  const ch = L.bulletinChanges(day, [{ ...full, url: "u" }]);
  assert.deepEqual(Object.entries(ch.buses).map(([k, x]) => [k, x.dep, x.sched]).sort(),
    [["loop|1055|Tiburon", 1055, 1055], ["p|390|Larkspur", 405, 390], ["u|1080|Larkspur", 1080, 1080]], "the 6:45 bus replaces the 6:30 ferry; the added 12:10 isn't the 12:25");
  assert.deepEqual(Object.entries(ch.changes).map(([k, x]) => [k, x.mode, x.dep, x.arr ?? null]).sort(),
    [["loop|1055|Larkspur", "cancelled", 1055, null], ["r|480|Larkspur", "ferry", 495, 550], ["s|710|Larkspur", "ferry", 710, 765]], "the 7:15 is unchanged and not listed");
  assert.deepEqual(L.busReplacements(sched("20261205"), [b]), {}, "other days untouched");
  // Whole routes cancelled (29 Dec storm): the board kept showing Sausalito and Tiburon ferries.
  const T = ["San Francisco", "Larkspur", "Sausalito", "Tiburon", "Angel Island"];
  const storm = L.routeCancellations([
    { header: "12/29 GGFERRY ANGEL ISLAND, TIB, SAUS SERVICE CANCELLED", description: "DETAILS", url: "u1" },
    { header: "Golden Gate Ferry Service Disruptions Due to Weather, 12/29", description: "Golden Gate Ferry reports that due to weather on Tuesday, December 29 there will be service disruptions. All Angel Island, Tiburon and Sausalito service is cancelled. The Larkspur route will be replaced by bus and have some cancelled trips." },
    { header: "UPDATE: Weather-related service disruptions may occur on Tues 12/29 from 12:00 PM onward", description: "expect heavy rain" },
    { header: "12/29 RIDER ALERT LARKSPUR SERVICE DISRUPTIONS DUE TO WEATHER", description: "DETAILS HERE" },
    { header: "12/17 ALL GGFERRY TRIPS FROM SF OUT OF GATE B UNTIL FURTHER NOTICE", description: "THANK YOU!" },
    { header: "12/30 Sausalito 5:35 PM service cancelled", description: "" },
    { header: "12/30 Sausalito and Oracle Park service cancelled", description: "" },
  ], T);
  assert.deepEqual(storm.map((x) => [x.month, x.day, x.cancelAll.sort().join("+")]),
    [[12, 29, "Angel Island+Sausalito+Tiburon"], [12, 29, "Angel Island+Sausalito+Tiburon"]], "only whole routes named outright; not Larkspur's partial, a single time, or an unknown name");
  const sd = { serviceDate: "20261229", routes: [
    { directions: [{ from: "San Francisco", trips: [t2("s1", 460, 490, "San Francisco", "Sausalito"), t2("s2", 1155, 1200, "San Francisco", "Sausalito", "Tiburon")] }, { from: "Sausalito", trips: [t2("s3", 495, 525, "Sausalito", "San Francisco")] }] },
    { directions: [{ from: "San Francisco", trips: [t2("l1", 390, 425, "San Francisco", "Larkspur")] }, { from: "Larkspur", trips: [t2("l2", 345, 380, "Larkspur", "San Francisco")] }] },
    { directions: [{ from: "San Francisco", trips: [t2("a1", 615, 700, "San Francisco", "Angel Island", "Tiburon")] }] }] };
  const sc = L.bulletinChanges(sd, [{ ...b, month: 12, day: 29, sailings: [{ from: "Larkspur", to: "San Francisco", dep: 345, mode: "bus" }] }, storm[0]]);
  assert.deepEqual(Object.keys(sc.changes).sort(), ["a1|615|Tiburon", "s1|460|Sausalito", "s2|1155|Tiburon", "s3|495|San Francisco"], "every sailing calling at a cancelled terminal; Larkspur's left alone");
  assert.ok(Object.values(sc.changes).every((x) => x.mode === "cancelled"));
  assert.deepEqual(Object.keys(L.bulletinChanges({ ...sd, serviceDate: "20261230" }, storm).changes), [], "only on its day");
  // 30 Dec, the storm's second day: the notices named "12/29 & 12/30", Sausalito etc. cancelled
  // "through noon", and Larkspur's bulletin listed bare bus times under "ferry service is cancelled
  // tomorrow until 12:35pm". The board showed Wednesday's ferries as normal.
  const wedB = L.htmlLines(`<p>Rider Alert Wednesday, 12/30, GGFerry Service Cancellations Due to Weather</p>
    <p>Golden Gate Bridge District sent this bulletin at 12/29/2026 04:24 PM PST</p>
    <p>Wednesday, 12/30 ALL Golden Gate Ferry Angel Island, Tiburon &amp; Sausalito service CANCELED through noon due to weather.</p>
    <p>See bus schedules at goldengate.org for alternative travel.</p>`).join("\n");
  const wed = L.routeCancellations([
    { header: "", description: wedB, url: "u2", src: "bulletin" },
    { header: "12/29 & 12/30 GGFERRY ANGEL ISLAND, TIB, SAUS SERVICE CANCELED", description: "DETAILS", url: "u3" },
    { header: "Golden Gate Ferry Service Disruptions Due to Weather, 12/29 - 12/30", description: "All Angel Island, Tiburon and Sausalito service is cancelled for Tuesday, December 29 and through noon on Wednesday, December 30." },
  ], T);
  assert.deepEqual(wed.map((x) => [x.month, x.day, x.until]), [[12, 30, 720], [12, 29, null], [12, 29, null]], "Tuesday all day; the bulletin's 'through noon' wins for 12/30; not the 2026 in 'sent ... 12/29/2026'; no all-day headline for that day");
  const wd = { ...sd, serviceDate: "20261230" };
  assert.deepEqual(Object.keys(L.bulletinChanges(wd, wed).changes).sort(), ["a1|615|Tiburon", "s1|460|Sausalito", "s3|495|San Francisco"], "morning sailings off, the 7:15 PM runs");
  const both = L.routeCancellations([{ header: "12/29 & 12/30 GGFERRY ANGEL ISLAND, TIB, SAUS SERVICE CANCELED", description: "DETAILS" }], T);
  assert.deepEqual(both.map((x) => [x.day, x.until]), [[29, null], [30, null]], "a headline naming two days covers both");
  const lark = L.parseBusBulletin(`<p>Rider Alert Wednesday 12/30 GGFerry Larkspur Service Disruptions Due to Weather</p>
    <p>Golden Gate Bridge District sent this bulletin at 12/29/2026 04:37 PM PST</p>
    <p>Rider Alert, Wednesday, 12/30, Golden Gate Ferry service is cancelled tomorrow until 12:35pm due to weather. Please see morning bus schedule below for travel between San Francisco and Larkspur.</p>
    <p>Bus trips can take up to 55 minutes and can accommodate up to three bikes.</p>
    <p><strong>Larkspur - San Francisco</strong><br>5:45 AM<br>6:30 AM<br>7:30 AM<br>7:50 AM<br>8:10 AM<br>9:15 AM<br>10:10 AM<br>11:50 AM<br>Back to regular ferry service</p>
    <p><strong>San Francisco - Larkspur</strong><br>6:45 AM<br>7:30 AM<br>9:25 AM<br>10:10 AM<br>11:50 AM<br>12:35 PM<br>Back to regular ferry service</p>
    <p>Bus pickup location in San Francisco is at Embarcadero &amp; Washington</p>`, ["San Francisco", "Larkspur"]);
  // A bulletin the page drops is still read for its day; one still on the page comes last (wins);
  // after BULLETIN_KEEP_H it's forgotten.
  const h = 3600000, t0 = Date.UTC(2026, 11, 30, 0);
  const r1 = L.rememberBulletins({}, ["A", "B"], t0);
  const r2 = L.rememberBulletins(r1.remembered, ["B", "C"], t0 + 8 * h);
  assert.deepEqual(r2.urls, ["A", "B", "C"], "A dropped from the page but remembered, read first");
  assert.equal(r2.remembered.B, t0, "first seen kept");
  assert.deepEqual(L.rememberBulletins(r2.remembered, ["C"], t0 + 40 * h).urls, ["C"], "forgotten after 36 hours");
  // Tuesday's updated bulletin: bold mid-line, minutes-earlier, and a PM that meant AM.
  const tue = L.parseBusBulletin(`<p>UPDATE: Rider Alert Tuesday 12/29 GGFerry Larkspur Service Disruptions</p>
    <p><strong>Larkspur - San Francisco</strong><br>7:15 AM delayed <strong>departure to 7:30 AM</strong> via bus<br>7:55 AM departs 5 minutes earlier at 7:50 AM via bus<br>4:35 PM departs 20 minutes earlier via bus</p>
    <p><strong>San Francisco - Larkspur</strong><br>6:30 AM delayed departure to 6:45 PM via bus</p>`, ["San Francisco", "Larkspur"]);
  assert.deepEqual(tue.sailings.map((x) => [x.dep, x.mode, x.leaves]), [[435, "bus", 450], [475, "bus", 470], [995, "bus", 975], [390, "bus", 405]]);
  assert.equal(lark.ferryOffUntil, 755);
  assert.equal(lark.sailings.filter((x) => x.mode === "bus").length, 14, "bare times under the notice are buses");
  assert.deepEqual(lark.pickups, [{ terminal: "San Francisco", at: "Embarcadero & Washington" }]);
  const tl = (tripId, dep, from, to) => ({ tripId, dep, arr: dep + 35, stops: [from, to] });
  const lsDay = { serviceDate: "20261230", routes: [{ directions: [
    { from: "Larkspur", trips: [345, 390, 435, 475, 520, 565, 610, 710, 780].map((m) => tl(`L${m}`, m, "Larkspur", "San Francisco")) },
    { from: "San Francisco", trips: [390, 435, 480, 520, 565, 610, 710, 755, 825].map((m) => tl(`S${m}`, m, "San Francisco", "Larkspur")) }] }] };
  const lc = L.bulletinChanges(lsDay, [lark]);
  assert.deepEqual(Object.values(lc.buses).filter((x) => x.from === "Larkspur").map((x) => [x.sched, x.dep]),
    [[345, 345], [390, 390], [610, 610], [710, 710], [435, 450], [475, 470], [520, 490], [565, 555]], "every morning ferry from Larkspur stands for a bus (the 8:10 bus for the 8:40)");
  assert.deepEqual(Object.entries(lc.changes).map(([k, x]) => [k, x.mode]), [["S480|480|Larkspur", "cancelled"], ["S520|520|Larkspur", "cancelled"]], "SF's 8:00 and 8:40 have no bus: cancelled");
  assert.ok(!lc.buses["L780|780|San Francisco"] && !lc.changes["L780|780|San Francisco"] && !lc.changes["S825|825|Larkspur"], "afternoon ferries run");
  // The 511 alert's words when the bulletin is gone: Larkspur by bus until 12:35, as the ferry's times.
  const bu = L.routeBusUntil([
    { header: "Golden Gate Ferry Service Disruptions Due to Weather, 12/30", description: "All Angel Island, Tiburon and Sausalito service is cancelled through noon. The Larkspur route will be replaced bus until 12:35 PM." },
    { header: "Golden Gate Ferry Service Disruptions Due to Weather, 12/29 - 12/30", description: "The Larkspur route will be replaced by bus and have some cancelled trips on Tuesday, December 29 and will be replaced bus until 12:35 PM on Wednesday, December 30." },
  ], ["San Francisco", "Larkspur", "Sausalito"]);
  assert.deepEqual(bu.map((x) => [x.month, x.day, x.busUntil, x.busTerminals[0]]), [[12, 30, 755, "Larkspur"], [12, 30, 755, "Larkspur"]]);
  const bc = L.bulletinChanges(lsDay, [bu[0]]);
  assert.equal(Object.keys(bc.buses).length, Object.values(lsDay.routes[0].directions).flatMap((d) => d.trips).filter((t) => t.dep <= 755).length, "every sailing up to 12:35 a bus");
  assert.ok(!bc.buses["L780|780|San Francisco"], "the 1:00 PM runs");
  const both2 = L.bulletinChanges(lsDay, [bu[0], lark]);
  assert.equal(both2.buses["L435|435|San Francisco"].dep, 450, "the bulletin, read after, gives the bus's own time");
  assert.ok(!both2.buses["S480|480|Larkspur"] && both2.changes["S480|480|Larkspur"].mode === "cancelled", "a sailing the bulletin cancels is no longer a stand-in bus too");
}

// ---- a second operator (San Francisco Bay Ferry): long stop names, loops, boats reported via 511 ----
{
  assert.equal(L.terminalName("San Francisco Ferry Building Gate E"), "San Francisco");
  assert.equal(L.terminalName("Main Street Alameda Ferry Terminal"), "Alameda Main St");
  assert.equal(L.terminalName("Oakland Jack London Square Water Shuttle Dock"), "Jack London Square");
  assert.equal(L.terminalName("South San Francisco Ferry Terminal"), "South San Francisco");
  assert.equal(L.terminalName("San Francisco-Gate B"), "San Francisco");
  assert.equal(L.terminalName("Tiburon-No Service to Angel Island"), "Tiburon");

  const stop = (stop_id, stop_name, stop_lat, stop_lon) => ({ stop_id, stop_name, stop_lat: String(stop_lat), stop_lon: String(stop_lon) });
  const gs = {
    agency: [{ agency_id: "SB", agency_name: "San Francisco Bay Ferry" }],
    stops: [stop("F", "San Francisco Ferry Building Gate G", 37.7944, -122.3909), stop("O", "Oakland Ferry Terminal", 37.7951, -122.2798),
      stop("A", "Main Street Alameda Ferry Terminal", 37.7908, -122.2940), stop("gateg", "Gate G", 37.7940, -122.3915)],
    routes: [{ route_id: "OA", route_long_name: "Oakland & Alameda" }],
    calendar: [{ service_id: "WK", monday: "1", start_date: "20260101", end_date: "20271231" }], calendarDates: [],
    // w1: SF -> Alameda; w2 (same boat, 5 min later): Alameda -> Oakland -> SF; o1: SF -> Oakland direct.
    trips: [["w1", "0", "L1"], ["w2", "1", "L1"], ["o1", "0", "L2"]].map(([trip_id, direction_id, block_id]) => ({ route_id: "OA", service_id: "WK", trip_id, direction_id, block_id, shape_id: "s" })),
    stopTimes: [["w1", "F", "09:00", 1], ["w1", "A", "09:20", 2], ["w2", "A", "09:25", 1], ["w2", "O", "09:35", 2], ["w2", "F", "10:00", 3], ["o1", "F", "12:00", 1], ["o1", "O", "12:25", 2]]
      .map(([trip_id, stop_id, t, seq]) => ({ trip_id, stop_id, arrival_time: t + ":00", departure_time: t + ":00", stop_sequence: String(seq) })),
    shapes: [],
  };
  const at = new Date("2026-11-30T17:10:00Z"); // Monday 9:10 AM
  const sb = L.buildSchedule(gs, at, { through: true });
  const oa = sb.routes[0];
  assert.equal(oa.operator, "SB");
  assert.equal(oa.operatorName, "San Francisco Bay Ferry");
  const dirs = Object.fromEntries(oa.directions.map((d) => [`${d.from}>${d.to}`, d]));
  // SF -> Alameda and SF -> Oakland share direction_id 0 but are separate directions.
  assert.deepEqual(Object.keys(dirs).sort(), ["Alameda Main St>San Francisco", "San Francisco>Alameda Main St", "San Francisco>Oakland", "Oakland>San Francisco"].sort(),
    "the 10-minute Alameda -> Oakland hop isn't a direction of its own");
  // Riders for Oakland stay aboard the 9:00 through Alameda: one sailing made of two trips.
  const thru = dirs["San Francisco>Oakland"].trips[0];
  assert.deepEqual([thru.tripId, thru.through, thru.dep, thru.arr, thru.stops.join(">"), thru.gate], ["w1", "w2", 540, 575, "San Francisco>Alameda Main St>Oakland", "G"]);
  assert.equal(dirs["San Francisco>Oakland"].trips[1].tripId, "o1");
  // Alameda -> SF has no route of its own: it goes on the trip's own route.
  assert.deepEqual(dirs["Alameda Main St>San Francisco"].trips.map((t) => [t.tripId, t.dep, t.arr]), [["w2", 565, 600]]);
  assert.ok(!L.buildSchedule(gs, at).routes[0].directions.some((d) => d.trips.some((t) => t.through)), "through sailings only when asked for");
  assert.deepEqual(sb.gates.map((x) => [x.terminal, x.gate]), [["San Francisco", "G"]], "walkway entrances named Gate aren't gates");
  assert.deepEqual(Object.keys(sb.terminals).sort(), ["Alameda Main St", "Oakland", "San Francisco"]);
  assert.deepEqual(L.marineZonesFor(oa, sb.terminals), ["PZZ531"], "Oakland and Alameda are south of the Bay Bridge");
  assert.deepEqual(L.marineZonesFor({ directions: [{ from: "San Francisco", to: "Larkspur" }] }, { Larkspur: [37.9447, -122.5084] }), ["PZZ530"]);
  const both = L.combineSchedules([{ ...sched, tomorrow: sched }, { ...sb, tomorrow: sb }]);
  assert.deepEqual(both.routes.map((r) => r.id), [...sched.routes.map((r) => r.id), "OA"]);
  assert.equal(both.tomorrow.routes.length, both.routes.length);

  // 511 StopMonitoring: the operator names the boat on each sailing, with its position.
  const visit = (trip, stopId, stopName, o) => ({ RecordedAtTime: "2026-11-30T17:09:30Z", MonitoredVehicleJourney: {
    LineRef: "OA", OperatorRef: "SB", FramedVehicleJourneyRef: { DatedVehicleJourneyRef: trip }, VehicleRef: o.boat || null,
    VehicleLocation: o.boat ? { Latitude: String(o.lat), Longitude: String(o.lon) } : null,
    MonitoredCall: { StopPointRef: stopId, StopPointName: stopName, VehicleAtStop: o.atStop ? "true" : "false",
      AimedArrivalTime: o.aimed, ExpectedArrivalTime: o.expArr || null, AimedDepartureTime: o.aimed, ExpectedDepartureTime: o.expDep || null } } });
  const preds = L.parseStopMonitoring({ ServiceDelivery: { StopMonitoringDelivery: { MonitoredStopVisit: [
    visit("w1", "A", "Main Street Alameda Ferry Terminal", { boat: "Carina", lat: 37.7930, lon: -122.33, aimed: "2026-11-30T17:20:00Z", expArr: "2026-11-30T17:23:00Z" }),
    visit("o1", "F", "San Francisco Ferry Building Gate G", { boat: "Pyxis", lat: 37.7944, lon: -122.3909, atStop: true, aimed: "2026-11-30T20:00:00Z", expDep: "2026-11-30T20:00:00Z" }),
    visit("w2", "A", "Main Street Alameda Ferry Terminal", { aimed: "2026-11-30T17:25:00Z", expDep: "2026-11-30T17:25:00Z" }), // no boat named yet
  ] } } });
  assert.deepEqual([preds[0].vehicle, preds[0].lat, preds[0].atStop, preds[1].atStop, preds[2].lat], ["Carina", 37.793, false, true, null]);
  const [carina, pyxis, ...rest] = L.siriVessels(preds, sb, gs, at);
  assert.equal(rest.length, 0);
  assert.deepEqual([carina.name, carina.operator, carina.source, carina.state, carina.sog], ["CARINA", "SB", "511", "underway", null]);
  assert.deepEqual([carina.trip.tripId, carina.trip.eta, carina.trip.arrDelay], ["w1", 563, 3], "under way on w1, 3 min late by the operator's own estimate");
  assert.deepEqual(carina.trip.stopEtas.map((e) => [e.name, e.passed, e.eta]), [["San Francisco", true, null], ["Alameda Main St", false, 563]]);
  assert.deepEqual([carina.next.tripId, carina.next.estDep], ["w2", 568], "then w2, after a 5 min turnaround");
  assert.deepEqual([pyxis.state, pyxis.trip, pyxis.next.tripId, pyxis.next.depDelay, pyxis.nearest.terminal], ["docked", null, "o1", 0, "San Francisco"]);

  // AIS for SF Bay Ferry: the listener keeps fixes of its fleet, and a boat 511 has named takes a
  // newer fix from nearby. 511 still decides the sailing.
  const fs = { known: {}, fixes: {} };
  const ais = (mmsi, name, lat, lon, time) => ({ MessageType: "PositionReport", MetaData: { MMSI: mmsi, ShipName: name, latitude: lat, longitude: lon, time_utc: time },
    Message: { PositionReport: { Sog: 24.5, Cog: 100, TrueHeading: 98, Latitude: lat, Longitude: lon } } });
  assert.equal(L.applyFleetAisMessage(fs, ais(900, "SONOMA", 37.85, -122.47, "2026-11-30 17:10:00 +0000 UTC")), false, "not its boat");
  assert.equal(L.applyFleetAisMessage(fs, ais(901, "CARINA  ", 37.7925, -122.32, "2026-11-30 17:10:30 +0000 UTC")), true);
  assert.equal(L.applyFleetAisMessage(fs, ais(901, "", 37.7925, -122.318, "2026-11-30 17:10:40 +0000 UTC")), true, "nameless fix of a known MMSI");
  assert.equal(L.applyFleetAisMessage(fs, ais(902, "NEWBOAT", 37.8, -122.3, "2026-11-30 17:10:40 +0000 UTC"), ["NEWBOAT"]), true, "a name learned from 511");
  // Another vessel called PYXIS, far from where 511 has it, and an older CARINA fix: both ignored.
  const fixes = [...Object.values(fs.fixes), { name: "PYXIS", lat: 37.60, lon: -122.30, sog: 5, cog: 0, heading: null, time: "2026-11-30T17:10:30.000Z", source: "AIS" }];
  const [c2, p2] = L.siriVessels(preds, sb, gs, at, fixes);
  assert.deepEqual([c2.source, c2.via, c2.lon, c2.sog, c2.heading, c2.time], ["AIS", "511", -122.318, 24.5, 98, "2026-11-30T17:10:40.000Z"]);
  assert.deepEqual([c2.trip.tripId, c2.trip.eta, c2.next.tripId], ["w1", 563, "w2"], "same sailing and estimate as without AIS");
  assert.ok(c2.trip.remainingKm < carina.trip.remainingKm, "measured from the fresher position");
  assert.deepEqual([p2.source, p2.lat, p2.sog], ["511", 37.7944, null]);
  // 511 says "at stop" for a boat that is 4 km out: shown as heading in, not docked.
  const far = L.siriVessels(preds.map((p) => (p.vehicle === "Pyxis" ? { ...p, lat: 37.80, lon: -122.345 } : p)), sb, gs, at)[1];
  assert.deepEqual([far.state, far.approaching, far.next.tripId], ["underway", "San Francisco", "o1"]);
  assert.equal(L.aisFixFor("Carina", 37.793, -122.33, "2026-11-30T17:11:00Z", fixes, at), null, "511's report is the newer one");
  assert.ok(L.inBox(37.663, -122.377, L.AIS_BOX) && L.inBox(38.10, -122.263, L.AIS_BOX) && L.inBox(37.9447, -122.5084, L.AIS_BOX));
}

// A lapsed feed: the last published week is carried forward and flagged, except on Dec 25 / Jan 1.
{
  const cal = [{ service_id: "wk", monday: "1", tuesday: "1", wednesday: "1", thursday: "1", friday: "1", saturday: "0", sunday: "0", start_date: "20260914", end_date: "20261211" },
    { service_id: "we", monday: "0", tuesday: "0", wednesday: "0", thursday: "0", friday: "0", saturday: "1", sunday: "1", start_date: "20260913", end_date: "20261212" },
    { service_id: "old", monday: "0", tuesday: "0", wednesday: "0", thursday: "0", friday: "0", saturday: "1", sunday: "1", start_date: "20260614", end_date: "20260912" }];
  const gg = { calendar: cal, calendarDates: [{ service_id: "we", date: "20261127", exception_type: "1" }, { service_id: "wk", date: "20261127", exception_type: "2" }] };
  assert.equal(L.carriedServices(gg, "20261212", "saturday"), null, "still inside the feed");
  assert.deepEqual([[...L.carriedServices(gg, "20261213", "sunday").services], L.carriedServices(gg, "20261213", "sunday").carried], [["we"], "20261212"]);
  assert.deepEqual([...L.carriedServices(gg, "20261218", "friday").services], ["wk"]);
  assert.equal(L.carriedServices(gg, "20261225", "friday"), null, "Christmas Day");
  assert.equal(L.carriedServices(gg, "20270101", "friday"), null, "New Year's Day");
  assert.deepEqual([...L.carriedServices(gg, "20261224", "thursday").services], ["wk"]);
  assert.equal(L.carriedServices(gg, "20270112", "tuesday"), null, "not for longer than four weeks");
}

// Alert text: entities (even double-encoded or unknown ones) never reach the board.
{
  assert.equal(L.tidyText("SF-SAUS 10:15 AM is delayed SAUS&ndash;SF 10:55 AM"), "SF-SAUS 10:15 AM is delayed SAUS-SF 10:55 AM");
  assert.equal(L.tidyText("SAUS&amp;ndash;SF &amp;amp; back&nbsp;again&#8203;"), "SAUS-SF & back again");
  assert.equal(L.tidyText("Larkspur \u2013 San Francisco"), "Larkspur \u2013 San Francisco", "a spaced dash is left alone");
  assert.equal(L.tidyText("Gate&bogus;C it&rsquo;s &#x2019;ok\ufffd"), "Gate C it\u2019s \u2019ok");
  const html = `Ferry Alerts By Route<div class="service-name">Sausalito Ferry</div><a name="548"></a>
    <div class="alert-item"><p><b>12/14 GGFERRY DELAYS</b></p><p>SF-SAUS 10:15 AM is delayed SAUS&ndash;SF 10:55 AM is delayed</p></div>`;
  const [al] = L.parseGgFerryAlerts(html, [{ id: "SSSF", terminals: ["Sausalito", "San Francisco"] }]);
  assert.equal(al.description, "SF-SAUS 10:15 AM is delayed SAUS-SF 10:55 AM is delayed");
}

// ---- SF Bay Ferry's own feed (GTFS-Realtime as JSON) -> predictions siriVessels can read ----
{
  const gs = { stops: [{ stop_id: "A", stop_name: "Oakland Ferry Terminal" }, { stop_id: "B", stop_name: "San Francisco Ferry Building Gate G" }] };
  const vp = { entity: [
    { id: "Argo", vehicle: { trip: { tripId: "t1" }, position: { latitude: 37.79, longitude: -122.28, speed: 10, bearing: 25 }, currentStatus: "IN_TRANSIT_TO", stopId: "B", timestamp: "1797344321", vehicle: { id: "Argo", label: "Argo" } } },
    { id: "Karl", vehicle: { trip: { tripId: "t9" }, position: { latitude: 37.73, longitude: -122.25, speed: 0 }, currentStatus: "STOPPED_AT", stopId: "A", timestamp: "1797344319", vehicle: { id: "Karl" } } },
    { id: "Peralta", vehicle: { position: { latitude: 37.77, longitude: -122.3, speed: 0 }, timestamp: "1797344323", vehicle: { id: "Peralta", label: "Peralta" } } },
  ] };
  const tu = { entity: [
    { tripUpdate: { trip: { tripId: "t1" }, vehicle: { id: "Argo" }, stopTimeUpdate: [{ stopId: "B", arrival: { time: "1797345000" } }] } },
    { tripUpdate: { trip: { tripId: "t2" }, vehicle: { id: "Argo" }, stopTimeUpdate: [{ stopId: "B", departure: { time: "1797346000" } }, { stopId: "A", arrival: { time: "1797347000" } }] } },
    { tripUpdate: { trip: { tripId: "t3" }, vehicle: { id: "block_OA AM2_schedBasedVehicle" }, stopTimeUpdate: [{ stopId: "A", departure: { time: "1797346000" } }] } },
  ] };
  const { predictions, idle } = L.swiftlyPredictions(vp, tu, gs);
  assert.deepEqual(idle.map((b) => [b.name, b.lat, b.time]), [["Peralta", 37.77, "2026-12-15T14:18:43.000Z"]]);
  // A day with no sailings in its timetable (Christmas): its tied-up boats still carry its operator,
  // or the board lists them among Golden Gate's.
  const [xmas] = L.siriVessels([], { serviceDate: "20261225", routes: [] }, gs, new Date("2026-12-15T14:20:00Z"), [], idle, "SB");
  assert.deepEqual([xmas.name, xmas.operator], ["PERALTA", "SB"]);
  const on = predictions.filter((p) => p.tripId === "t1");
  assert.equal(on.length, 1);
  assert.deepEqual([on[0].vehicle, on[0].stopName, on[0].lat, on[0].sog, on[0].cog, on[0].atStop, on[0].expectedArr, on[0].feed],
    ["Argo", "San Francisco Ferry Building Gate G", 37.79, 19.4, 25, false, "2026-12-15T14:30:00.000Z", "Swiftly"]);
  assert.deepEqual(predictions.filter((p) => p.tripId === "t2").map((p) => [p.stopId, p.lat, p.expectedDep]), [["B", null, "2026-12-15T14:46:40.000Z"], ["A", null, "2026-12-15T15:03:20.000Z"]], "later trips carry no position");
  const karl = predictions.filter((p) => p.vehicle === "Karl");
  assert.deepEqual(karl.map((p) => [p.stopId, p.atStop]), [["A", true]], "a boat with no trip update still has the stop it is at");
  assert.ok(!predictions.some((p) => p.tripId === "t3"), "schedule-based stand-ins aren't boats");
}

// /api/vessels answers the board's own page only (AISHub's terms: credited display, no passing on).
assert.ok(L.fromBoard({ "sec-fetch-site": "same-origin" }));
assert.ok(!L.fromBoard({ "sec-fetch-site": "cross-site", referer: "https://gangplank.io/" }), "another site's page");
assert.ok(!L.fromBoard({ "sec-fetch-site": "none" }), "typed into the address bar");
assert.ok(L.fromBoard({ referer: "https://gangplank.io/?route=LSSF" }), "older browsers: the Referer");
assert.ok(L.fromBoard({ referer: "https://ggferry-board-ob8c.web.app/" }));
assert.ok(!L.fromBoard({ referer: "https://example.com/" }));
assert.ok(!L.fromBoard({}), "a script with neither");
// A garbled broadcast name ("MARIN BA-0", 20 Dec) doesn't replace a known boat's fleet name.
{
  const st = { known: { 366969980: "MARIN" }, fixes: {} };
  const m = { MessageType: "PositionReport", MetaData: { MMSI: 366969980, ShipName: "MARIN BA-0", latitude: 37.9, longitude: -122.5, time_utc: "2026-12-21 03:00:00 +0000 UTC" },
    Message: { PositionReport: { Sog: 5, Cog: 90, TrueHeading: 90, Latitude: 37.9, Longitude: -122.5 } } };
  assert.equal(L.applyAisMessage(st, m), true);
  assert.equal(st.fixes["366969980"].name, "MARIN");
  assert.equal(L.fleetName("MARIN BA-0"), "MARIN");
  assert.equal(L.fleetName("GOLDEN GATE"), "GOLDEN GATE");
  assert.equal(L.fleetName("ZALOPHUS"), "ZALOPHUS", "other names as they are");
}
// Rider alerts on goldengate.org's page itself, two days in one alert, with "Delayed to", "delayed
// departure to" and "Departs earlier at" (Tiburon, 20-21 Dec: Monday's list was on the page only).
{
  const item = `<div class="alert-item"><p><b>12/20 &amp; 12/21 GGFerry Tiburon Service Disruptions</b></p>
<p>1. Rider Alert!&nbsp;Sunday, 12/20 Golden Gate Ferry Tiburon service disruptions. Bus trips can take up to 55 minutes.</p>
<p>TIBURON - SAN FRANCISCO<br />12:55 PM via ferry<br />2:45 PM Delayed to 3pm via bus<br />5:15 PM Departs earlier at 5:10pm via bus</p>
<p>More info <a href="https://content.govdelivery.com/accounts/CAGOLDEN/bulletins/436fbc5?reqfrom=share">here &gt;</a></p>
<p>2. Rider Alert!&nbsp;Monday, 12/21<br /><br />Golden Gate Ferry Tiburon service disruptions.</p>
<p><strong>TIBURON - SAN FRANCISCO</strong><br /><strong>6:50 AM via bus<br />9:35AM Delayed to 9:55 AM via bus</strong><br />1:15 PM via ferry<br />&nbsp;<br />
<strong>SAN FRANCISCO - TIBURON</strong><br /><strong>7:30 AM delayed departure to 7:40 via Bus</strong><br />12:25 PM delayed departure to 12:30pm via Bus<br />3:50 PM via ferry</p></div>`;
  const page = `${item}<div>other</div>${item}`; // listed under two routes: read once
  const [sun, mon, more] = L.pageRiderAlerts(page, ["San Francisco", "Tiburon"], "https://www.goldengate.org/service-alerts/");
  assert.equal(more, undefined, "one per day");
  assert.deepEqual([sun.month, sun.day, sun.url], [12, 20, "https://content.govdelivery.com/accounts/CAGOLDEN/bulletins/436fbc5"]);
  assert.deepEqual(sun.sailings.map((x) => [x.dep, x.mode, x.leaves ?? null]), [[775, "ferry", null], [885, "bus", 900], [1035, "bus", 1030]]);
  assert.deepEqual([mon.month, mon.day, mon.url], [12, 21, "https://www.goldengate.org/service-alerts/"]);
  assert.deepEqual(mon.sailings.map((x) => [x.from, x.dep, x.mode, x.leaves ?? null]),
    [["TIBURON", 410, "bus", null], ["TIBURON", 575, "bus", 595], ["TIBURON", 795, "ferry", null], ["SAN FRANCISCO", 450, "bus", 460], ["SAN FRANCISCO", 745, "bus", 750], ["SAN FRANCISCO", 950, "ferry", null]]);
}
console.log("all tests passed");
