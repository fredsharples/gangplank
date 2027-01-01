#!/usr/bin/env node
// Page tests: the built board (public/index.html) against a saved snapshot of the API
// (tests/fixtures/*.json, taken on 2026-12-17 at the time in meta.json), with the clock frozen
// at that moment, on a phone-sized screen. Each test is a bug a rider found; keep them fixed.
//   NODE_PATH=$(npm root -g) node tests/page.test.js     (needs Playwright with Chromium)
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const F = path.join(__dirname, "fixtures");
const fixture = (n) => JSON.parse(fs.readFileSync(path.join(F, `${n}.json`), "utf8"));
const html = fs.readFileSync(process.env.PAGE || path.join(__dirname, "..", "public", "index.html"), "utf8"); // PAGE: test another build
const AT = new Date(fixture("meta").at);
const api = Object.fromEntries(["schedule", "vessels", "alerts", "live", "marine"].map((n) => [n, fixture(n)]));

// Advance the frozen clock in small steps, letting real time pass so network replies arrive.
async function tick(p, ms) { for (let t = 0; t < ms; t += 250) { await p.clock.runFor(250); await p.waitForTimeout(20); } }
async function open(b, route, { override = {}, log, userAgent, init, at = AT } = {}) {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true, ...(userAgent ? { userAgent } : {}) });
  const p = await ctx.newPage();
  if (init) await p.addInitScript(init);
  await p.clock.install({ time: at });
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.route("**/*", (r) => {
    const u = r.request().url(), m = u.match(/\/api\/(\w+)/);
    if (m) {
      log && log.push(u);
      const o = override[m[1]];
      return r.fulfill({ json: typeof o === "function" ? o(api[m[1]]) : o || api[m[1]] || {} });
    }
    if (u.startsWith("http://board.test/")) return r.fulfill({ body: html, contentType: "text/html" });
    return r.abort(); // map tiles etc.
  });
  await p.goto(`http://board.test/?route=${route}`);
  await tick(p, 2500);
  return { p, ctx, errors };
}
const dirs = (p) => p.$$eval("#dirs button", (bs) => bs.map((x) => x.textContent.trim()));
async function pickDir(p, startsWith) {
  await p.evaluate((s) => [...document.querySelectorAll("#dirs button")].find((x) => x.textContent.trim().startsWith(s))?.click(), startsWith);
  await tick(p, 500);
  await p.$$eval("details", (ds) => ds.forEach((d) => (d.open = true)));
}
const rows = (p) => p.$$eval("[data-trip]", (ls) => ls.map((li) => ({ trip: li.dataset.trip, gate: li.dataset.gate, gone: li.classList.contains("gone"), live: li.classList.contains("live"), text: li.textContent.replace(/\s+/g, " ").trim() })));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test("past sailings name the boat that ran them (Sausalito 8:15 looked like it never sailed)", async (b) => {
  const { p, ctx } = await open(b, "sausalito");
  await pickDir(p, "Sausalito");
  const r = (await rows(p)).find((x) => x.trip === "9524051");
  assert.ok(r, "8:15 from Sausalito is listed");
  assert.ok(r.gone && /Sailed · MARIN/.test(r.text), `8:15 row: ${r.text}`);
  for (const x of await rows(p)) if (x.gone) assert.ok(!/no live data/.test(x.text) || !api.vessels.tripsRun[x.trip], `a sailed row says no live data: ${x.text}`);
  await ctx.close();
});

test("a finished leg of a loop isn't still 'under way' (SF -> Tiburon on the 10:55 via Angel Island)", async (b) => {
  const { p, ctx } = await open(b, "tiburon");
  await pickDir(p, "San Francisco");
  assert.ok((await rows(p)).length, "departure rows carry data-trip");
  const live = (await rows(p)).filter((x) => x.live);
  assert.ok(!live.some((x) => /Arriving Tiburon/.test(x.text)), `still under way: ${live.map((x) => x.text).join(" | ")}`);
  await ctx.close();
});

test("Golden Gate sailings from closed Gate C show Gate B", async (b) => {
  assert.ok(api.alerts.gateNotices.some((n) => n.closed.includes("C") && n.use === "B"), "fixture has the Gate C notice");
  const { p, ctx } = await open(b, "larkspur");
  await pickDir(p, "San Francisco");
  const fromC = (await rows(p)).filter((x) => x.gate === "C" && !x.gone && !x.live);
  assert.ok(fromC.length, "some upcoming sailings are timetabled from Gate C");
  for (const x of fromC) assert.ok(/Gate B[^·]*\((not C|timetable says C)/.test(x.text), `no gate change shown: ${x.text}`);
  await ctx.close();
});

test("tomorrow's sailings into San Francisco show Gate B, not the timetable's closed Gate C", async (b) => {
  const { p, ctx } = await open(b, "larkspur");
  await pickDir(p, "Larkspur");
  await p.click('#daytog [data-day="tomorrow"]');
  await tick(p, 500);
  const items = await p.$$eval("#board li.dep, #board .nextcard", (ls) => ls.map((li) => li.textContent.replace(/\s+/g, " ").trim()));
  assert.ok(items.length > 3, "tomorrow's Larkspur sailings listed");
  for (const x of items) assert.ok(/Gate B[^·]*\(not C\)/.test(x), `arrival gate change not shown: ${x}`);
  await ctx.close();
});

test("the next-boat card into San Francisco shows Gate B, not the timetable's closed Gate C", async (b) => {
  const { p, ctx } = await open(b, "larkspur");
  await pickDir(p, "Larkspur");
  const card = (await rows(p)).find((x) => x.text.startsWith("Next boat"));
  assert.ok(card, "next-boat card shown");
  assert.match(card.text, /arrives [^·]*Gate B[^·]*\(not C\)/);
  await ctx.close();
});

test("a boat's next sailing on a loop says where it goes, not 'to San Francisco' (MARIN, 10:15 via Angel Island)", async (b) => {
  const loop = { tripId: "loop1", route: "SSSF", from: "San Francisco", to: "San Francisco", stops: ["San Francisco", "Angel Island", "Sausalito", "San Francisco"], dep: 780, arr: 885, gate: "B", arrGate: "B", gates: ["B", null, null, "B"], estDep: 780, depDelay: 0 };
  const { p, ctx } = await open(b, "larkspur", { override: { vessels: (v) => ({ ...v, vessels: v.vessels.map((x) => (x.name === "MENDOCINO" ? { ...x, next: loop } : x)) }) } });
  await pickDir(p, "San Francisco");
  const live = (await rows(p)).find((x) => x.live && x.text.includes("MENDOCINO"));
  assert.ok(live, "MENDOCINO under way");
  assert.match(live.text, /Then 1:00 PM to Angel Island, Sausalito and back/);
  await ctx.close();
});

test("a boat held at Angel Island partway round a loop stays on it, and on its next sailing (SONOMA, 19 Dec)", async (b) => {
  const held = (v) => ({ ...v, vessels: v.vessels.map((x) => x.name !== "SONOMA" ? x : { ...x, sog: 0, state: "docked", lat: 37.8687, lon: -122.4353, nearest: { terminal: "Angel Island", km: 0.04 },
    trip: { ...x.trip, atStop: "Angel Island", remainingKm: 6, eta: 780, arrDelay: 40, stopEtas: x.trip.stopEtas.map((e, i) => ({ ...e, passed: i < 1, eta: i < 1 ? null : e.eta })) },
    next: { ...x.next, estDep: 785, depDelay: 40 } }) });
  const { p, ctx } = await open(b, "tiburon", { override: { vessels: held } });
  await pickDir(p, "San Francisco");
  const next = (await rows(p)).find((x) => x.trip === "9524014");
  assert.ok(next, "SF -> Tiburon 12:25 shown");
  assert.match(next.text, /SONOMA/);
  assert.match(next.text, /at Angel Island, due at San Francisco 1:00 PM/);
  await ctx.close();
});

test("installs to the home screen as GangPlank, with its ferry icons", async (b) => {
  const pub = path.join(__dirname, "..", "public");
  const m = JSON.parse(fs.readFileSync(path.join(pub, "manifest.webmanifest"), "utf8"));
  assert.deepEqual([m.name, m.short_name, m.display, m.start_url], ["GangPlank", "GangPlank", "standalone", "/"]);
  for (const purpose of ["any", "maskable"]) assert.ok(m.icons.some((i) => i.purpose === purpose && i.sizes === "512x512"), `${purpose} 512 icon`);
  const pngSize = (f) => { const d = fs.readFileSync(path.join(pub, f)); return `${d.readUInt32BE(16)}x${d.readUInt32BE(20)}`; };
  for (const i of m.icons) assert.equal(pngSize(i.src), i.sizes, i.src);
  const { p, ctx } = await open(b, "larkspur");
  const head = await p.evaluate(() => ({
    manifest: document.querySelector('link[rel=manifest]')?.getAttribute("href"),
    touch: document.querySelector('link[rel=apple-touch-icon]')?.getAttribute("href"),
    title: document.querySelector('meta[name=apple-mobile-web-app-title]')?.content }));
  assert.deepEqual(head, { manifest: "/manifest.webmanifest", touch: "/icons/apple-touch-icon.png", title: "GangPlank" });
  assert.equal(pngSize(head.touch), "180x180");
  await ctx.close();
});

test("Angel Island is a route after Tiburon, with a note about the separate Tiburon ferry", async (b) => {
  const { p, ctx } = await open(b, "angel island");
  const buttons = await p.$$eval("#routes button", (bs) => bs.map((x) => x.textContent.trim()));
  assert.deepEqual(buttons.slice(0, 4), ["Larkspur", "Sausalito", "Tiburon", "Angel Island"]);
  assert.match((await dirs(p)).join(" | "), /SF → Angel Island/);
  assert.match(await p.textContent("#routenote"), /Angel Island–Tiburon Ferry/);
  await p.click('#routes [data-route="LSSF"]');
  await tick(p, 300);
  assert.equal(await p.$eval("#routenote", (e) => e.hidden), true, "only on the Angel Island route");
  await ctx.close();
});

test("link previews have a title, description and a 1200x630 image", async (b) => {
  const pub = path.join(__dirname, "..", "public");
  const { p, ctx } = await open(b, "larkspur");
  const og = await p.evaluate(() => Object.fromEntries([...document.querySelectorAll('meta[property^="og:"]')].map((m) => [m.getAttribute("property"), m.content])));
  assert.match(og["og:title"], /GangPlank/);
  assert.ok(og["og:description"].length > 20);
  assert.match(og["og:image"], /^https:\/\/[^/]+\/icons\/og-image\.png$/, "absolute image URL");
  const d = fs.readFileSync(path.join(pub, "icons", "og-image.png"));
  assert.equal(`${d.readUInt32BE(16)}x${d.readUInt32BE(20)}`, `${og["og:image:width"]}x${og["og:image:height"]}`);
  assert.equal(og["og:image:width"], "1200");
  await ctx.close();
});

test("'Add to home screen': from the second visit, under the departures, and gone once closed", async (b) => {
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
  // Visible on screen, not just un-hidden (a display:flex card once stayed on screen, empty, when hidden).
  const shown = (p) => p.$eval("#a2hs", (e) => e.getBoundingClientRect().height > 0 ? e.textContent.replace(/\s+/g, " ").trim() : false);
  // First visit on an iPhone: nothing.
  let { p, ctx } = await open(b, "larkspur", { userAgent: IPHONE });
  assert.strictEqual(await shown(p), false, "not on a first visit");
  await ctx.close();
  // Second visit: where to tap, below the departures.
  ({ p, ctx } = await open(b, "larkspur", { userAgent: IPHONE, init: () => localStorage.setItem("visits", "1") }));
  assert.match(await shown(p), /tap Share ?, then More if you need to, then Add to Home Screen/);
  assert.ok(await p.evaluate(() => document.querySelector("#board").compareDocumentPosition(document.querySelector("#a2hs")) & Node.DOCUMENT_POSITION_FOLLOWING), "after the departures");
  await p.click("#a2hs .x");
  assert.equal(await p.evaluate(() => localStorage.getItem("a2hs")), "closed");
  assert.strictEqual(await shown(p), false, "closed: no empty card left behind");
  await ctx.close();
  // Closed before: stays closed.
  ({ p, ctx } = await open(b, "larkspur", { userAgent: IPHONE, init: () => { localStorage.setItem("visits", "5"); localStorage.setItem("a2hs", "closed"); } }));
  assert.strictEqual(await shown(p), false);
  await ctx.close();
  // Opened from the home screen: never.
  ({ p, ctx } = await open(b, "larkspur", { userAgent: IPHONE, init: () => { localStorage.setItem("visits", "5"); Object.defineProperty(navigator, "standalone", { value: true }); } }));
  assert.strictEqual(await shown(p), false, "not when already on the home screen");
  await ctx.close();
  // Android's Chrome offers the install dialog: an Add button that opens it.
  ({ p, ctx } = await open(b, "larkspur", { init: () => localStorage.setItem("visits", "1") }));
  assert.strictEqual(await shown(p), false, "no hint without the browser's offer");
  await p.evaluate(() => { const e = new Event("beforeinstallprompt", { cancelable: true }); e.prompt = () => { window.__prompted = true; }; e.userChoice = Promise.resolve({ outcome: "accepted" }); dispatchEvent(e); });
  assert.match(await shown(p), /Add GangPlank to your home screen/);
  await p.click("#a2hs .add");
  await tick(p, 250);
  assert.equal(await p.evaluate(() => window.__prompted), true, "install dialog opened");
  assert.strictEqual(await shown(p), false);
  await ctx.close();
});

test("offline, the board opens from the phone with the saved timetable, marked as saved, and no boats", async (b) => {
  // A real server on localhost (service workers need a secure context), serving the built page.
  const http = require("http"), pub = path.join(__dirname, "..", "public");
  const type = (f) => ({ ".html": "text/html", ".js": "text/javascript", ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" })[path.extname(f)] || "application/octet-stream";
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x"), m = u.pathname.match(/^\/api\/(\w+)$/);
    if (m) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify(api[m[1]] || {})); }
    const f = u.pathname === "/" ? "index.html" : u.pathname.slice(1);
    if (u.pathname === "/") { res.writeHead(200, { "Content-Type": "text/html" }); return res.end(html); }
    fs.readFile(path.join(pub, f), (err, d) => { if (err) { res.writeHead(404); return res.end(); } res.writeHead(200, { "Content-Type": type(f) }); res.end(d); });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  await p.clock.install({ time: AT });
  try {
    await p.goto(`${base}/?route=larkspur`);
    await p.evaluate(() => navigator.serviceWorker.ready);
    await p.reload(); // now under the worker, which saves what it fetches
    await tick(p, 2500);
    assert.equal(await p.$eval("#offline", (e) => e.hidden), true, "online: no offline note");
    await ctx.setOffline(true);
    await p.reload();
    await tick(p, 3000);
    const note = await p.$eval("#offline", (e) => !e.hidden && e.textContent);
    assert.match(note || "", /No connection: showing the timetable saved/);
    const board = await p.textContent("#board");
    assert.match(board, /\d:\d\d/, "departures listed");
    assert.doesNotMatch(board, /Sample|SAMPLE/, "not the demo board");
    for (const boat of ["GOLDEN GATE", "MENDOCINO", "SONOMA"]) assert.ok(!board.includes(boat), `no live boat (${boat}) from before`);
  } finally {
    await ctx.close();
    srv.close();
  }
});

test("the next-boat card reads 'Leaves now', not 'Leaves Now', at departure time", async (b) => {
  const { p, ctx } = await open(b, "larkspur", { at: new Date(AT.getTime() + 13 * 60000) }); // 12:35, the 12:35's departure time
  await pickDir(p, "San Francisco");
  const text = await p.textContent(".nextcard");
  assert.doesNotMatch(text, /Leaves Now/);
  assert.match(text, /Leaves now|Was due to leave/);
  await ctx.close();
});

test("an alert about one route's sailings shows on that route only, not every route via 'San Francisco'", async (b) => {
  const tib = { id: "gg-999", source: "goldengate.org", header: "12/20 & 12/21 GGFerry Tiburon Service Disruptions Due to Weather", informed: [], periods: [],
    description: "Rider Alert! Monday, 12/21 Golden Gate Ferry Tiburon service disruptions.\nTIBURON - SAN FRANCISCO 6:50 AM via bus\nSAN FRANCISCO - TIBURON 7:30 AM via bus" };
  const gate = { id: "gg-998", source: "goldengate.org", header: "12/17 ALL GGFERRY TRIPS FROM SF OUT OF GATE B UNTIL FURTHER NOTICE", description: "", informed: [], periods: [] };
  const sfOnly = { id: "gg-997", source: "goldengate.org", header: "San Francisco Ferry Building elevator out of service", description: "", informed: [], periods: [] };
  const override = { alerts: (a) => ({ ...a, alerts: [...a.alerts, tib, gate, sfOnly] }) };
  const shown = async (route) => { const { p, ctx } = await open(b, route, { override }); const t = await p.textContent("#alist"); await ctx.close(); return t; };
  const saus = await shown("sausalito"), tibr = await shown("tiburon");
  assert.ok(!saus.includes("Tiburon Service Disruptions"), "not on Sausalito");
  assert.ok(tibr.includes("Tiburon Service Disruptions"), "on Tiburon");
  for (const t of [saus, tibr]) assert.ok(t.includes("OUT OF GATE B") && t.includes("elevator"), "general and SF-only alerts on every route");
});

test("a sailing with no boat seen yet names the boat that usually runs it, as a guess", async (b) => {
  const lark = api.schedule.routes.find((r) => r.id === "LSSF").directions.find((d) => d.from === "San Francisco").trips;
  const usual = Object.fromEntries(lark.map((t) => [t.tripId, "NAPA"]));
  // No Golden Gate boat heard: every upcoming sailing falls back to its usual boat.
  let { p, ctx } = await open(b, "larkspur", { override: { vessels: (v) => ({ ...v, usual, vessels: v.vessels.filter((x) => x.operator === "SB") }) } });
  await pickDir(p, "San Francisco");
  const up = (await rows(p)).filter((x) => !x.gone && !x.live);
  assert.ok(up.length > 3 && up.every((x) => /usually NAPA/i.test(x.text)), "no boat seen: the usual one, as a guess");
  assert.match(await p.textContent(".nextcard"), /Usually NAPA.*Not seen on it yet/s);
  assert.ok((await rows(p)).filter((x) => x.gone).every((x) => !/usually/i.test(x.text)), "not on past sailings");
  await ctx.close();
  // A boat seen on (or due for) a sailing wins over the usual one.
  ({ p, ctx } = await open(b, "larkspur", { override: { vessels: (v) => ({ ...v, usual }) } }));
  await pickDir(p, "San Francisco");
  const named = (await rows(p)).filter((x) => !x.gone && /MENDOCINO|GOLDEN GATE/.test(x.text));
  assert.ok(named.length && named.every((x) => !/usually/i.test(x.text)));
  await ctx.close();
});

test("a boat assumed to have left (quiet since at the dock) isn't shown 'under way · 0.0 kn'", async (b) => {
  const quiet = (v) => ({ ...v, vessels: v.vessels.map((x) => x.name !== "MENDOCINO" ? x : { ...x, sog: 0, state: "docked", trip: { ...x.trip, assumed: true } }) });
  const { p, ctx } = await open(b, "larkspur", { override: { vessels: quiet } });
  await pickDir(p, "San Francisco");
  const live = (await rows(p)).find((x) => x.live && x.text.includes("MENDOCINO"));
  assert.ok(live, "assumed under way");
  assert.doesNotMatch(live.text, /0\.0 kn/);
  await ctx.close();
});

test("route buttons are grouped by ferry company: one company's routes at a time, under company tabs on the top row", async (b) => {
  const { p, ctx } = await open(b, "tiburon");
  const btns = (sel) => p.$$eval(sel, (bs) => bs.map((x) => x.textContent.trim()));
  assert.deepEqual(await btns("#ops button"), ["Golden Gate", "SF Bay Ferry"]);
  assert.deepEqual(await btns("#ops [aria-pressed=true]"), ["Golden Gate"]);
  // Beside the refresh button on the top row, clear of it, and big enough to tap.
  const box = (sel) => p.$eval(sel, (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, height: r.height }; });
  const tabs = await p.$$eval("#ops button", (bs) => bs.map((e) => { const r = e.getBoundingClientRect(); return { right: r.right, height: r.height }; }));
  const refresh = await box("#refresh");
  assert.ok(tabs.every((t) => t.right <= refresh.left), "tabs clear of the refresh button");
  assert.ok(tabs.every((t) => t.height >= 44), "tabs at least 44px tall");
  const gg = await btns("#routes button");
  assert.ok(gg.includes("Tiburon") && !gg.some((x) => /Oakland|Vallejo|Richmond/.test(x)), `Golden Gate's routes only: ${gg}`);
  await p.click('#ops [data-op="SB"]');
  await tick(p, 300);
  const sb = await btns("#routes button");
  assert.ok(sb.length && !sb.includes("Tiburon") && sb.some((x) => /Oakland|Vallejo|Richmond/.test(x)), `SF Bay Ferry's routes only: ${sb}`);
  assert.deepEqual(await btns("#ops [aria-pressed=true]"), ["SF Bay Ferry"]);
  assert.match(await p.textContent("#op"), /San Francisco Bay Ferry/);
  await p.click('#ops [data-op="GF"]');
  await tick(p, 300);
  assert.deepEqual(await btns("#routes [aria-pressed=true]"), ["Tiburon"], "back to the Golden Gate route last open");
  await ctx.close();
});

test("a boat tied up at a closed gate shows both facts (MENDOCINO at Gate C, alert says Gate B)", async (b) => {
  const lk = api.schedule.routes.find((r) => r.id === "LSSF").directions.find((d) => d.from === "San Francisco");
  const nowMin = (AT.getUTCHours() * 60 + AT.getUTCMinutes() - 8 * 60 + 1440) % 1440; // Pacific, December
  const t = lk.trips.find((x) => x.dep > nowMin + 5);
  const atC = (v) => ({ ...v, vessels: v.vessels.map((x) => (x.name === "MENDOCINO" ? { ...x, trip: null, state: "docked", stale: false, ageSec: 60, time: AT.toISOString(), atGate: "C",
    lat: 37.79602, lon: -122.3928, nearest: { terminal: "San Francisco", km: 0.03 }, next: { tripId: t.tripId, from: "San Francisco", to: "Larkspur", dep: t.dep, estDep: t.dep, depDelay: 0, gate: t.gate, block: t.block } }
    : x.next?.tripId === t.tripId ? { ...x, next: null } : x)) });
  const { p, ctx } = await open(b, "larkspur", { override: { vessels: atC } });
  await pickDir(p, "San Francisco");
  const card = (await rows(p)).find((x) => x.trip === t.tripId);
  assert.ok(card, "the next sailing from SF is shown");
  assert.match(card.text, /Gate C\?[\s\S]*MENDOCINO is tied up at Gate C[\s\S]*alert says boarding is at Gate B/, card.text);
  await ctx.close();
});

test("gate notices don't touch the other operator's gates", async (b) => {
  const notice = { closed: ["E", "F", "G"], use: "B", operator: "GF", text: "test" };
  const { p, ctx } = await open(b, "OA", { override: { alerts: (a) => ({ ...a, gateNotices: [notice] }) } });
  const t = (await p.textContent("#board")) + (await p.textContent("#earlier"));
  assert.ok(!/\(not [EFG]\)/.test(t), "SF Bay Ferry sailing moved by a Golden Gate notice");
  await ctx.close();
});

test("no Golden Gate sailing shows early, and nothing runs off a phone screen", async (b) => {
  for (const route of ["larkspur", "sausalito", "tiburon"]) {
    const { p, ctx, errors } = await open(b, route);
    for (const d of await dirs(p)) {
      await pickDir(p, d.split(" →")[0]);
      for (const x of await rows(p)) assert.ok(!/\b\d+ min early\b/.test(x.text), `${route}: early: ${x.text}`);
      const off = await p.evaluate(() => [...document.querySelectorAll("main *")].filter((e) => !e.closest("#routes") && e.children.length === 0 && e.textContent.trim() && e.getBoundingClientRect().right > document.documentElement.clientWidth + 1).map((e) => e.textContent.trim().slice(0, 60)));
      assert.deepEqual(off, [], `${route} ${d}: text off screen`);
    }
    assert.deepEqual(errors, [], `${route}: script errors`);
    await ctx.close();
  }
});

test("on a day with no sailings (Christmas), the company tabs and routes still work and the board says why", async (b) => {
  const xmas = (s) => ({ ...s, serviceDate: "20261225", routes: [], tomorrow: { ...s, serviceDate: "20261226", tomorrow: undefined } });
  const { p, ctx } = await open(b, "larkspur", { override: { schedule: xmas }, at: new Date("2026-12-25T18:00:00Z") });
  const btns = (sel) => p.$$eval(sel, (bs) => bs.map((x) => x.textContent.trim()));
  assert.deepEqual(await btns("#ops button"), ["Golden Gate", "SF Bay Ferry"]);
  assert.ok((await btns("#routes button")).includes("Larkspur"));
  assert.match(await p.textContent("#board"), /^\s*First boat Saturday, Dec 26/, "Tomorrow shows tomorrow only");
  assert.doesNotMatch(await p.textContent("#board"), /today/i);
  await p.click('#ops [data-op="SB"]');
  await tick(p, 300);
  const sb = await btns("#routes button");
  assert.ok(sb.some((x) => /Oakland|Vallejo|Richmond/.test(x)), `SF Bay Ferry's routes: ${sb}`);
  assert.deepEqual(await btns("#ops [aria-pressed=true]"), ["SF Bay Ferry"]);
  await p.click('#daytog [data-day="today"]');
  await tick(p, 300);
  assert.match(await p.textContent("#board"), /No sailings today \(Christmas Day\)/);
  await ctx.close();
});

test("tomorrow with no sailings on a holiday (New Year's Day) says why", async (b) => {
  const nyd = (s) => ({ ...s, serviceDate: "20261231", tomorrow: { ...s, serviceDate: "20270101", routes: [], tomorrow: undefined } });
  const { p, ctx } = await open(b, "larkspur", { override: { schedule: nyd }, at: new Date("2026-12-31T20:00:00Z") });
  await p.click('#daytog [data-day="tomorrow"]');
  await tick(p, 300);
  assert.match(await p.textContent("#board"), /No sailings Friday, Jan 1 \(New Year's Day\)/);
  await ctx.close();
});

test("a day with every sailing cancelled (29 Dec storm) says so in one card, today and tomorrow", async (b) => {
  const sched = fixture("schedule");
  const offAll = (sc) => Object.fromEntries(sc.routes.filter((r) => r.id === "SSSF").flatMap((r) => r.directions.flatMap((d) => d.trips.map((t) =>
    [`${t.tripId}|${t.dep}|${t.stops.at(-1)}`, { from: d.from, to: t.stops.at(-1), sched: t.dep, url: "https://content.govdelivery.com/x", mode: "cancelled", dep: t.dep }]))));
  const alerts = (a) => ({ ...a, changes: { ...(a.changes || {}), [sched.serviceDate]: offAll(sched), [sched.tomorrow.serviceDate]: offAll(sched.tomorrow) } });
  const { p, ctx } = await open(b, "sausalito", { override: { alerts } });
  await tick(p, 500);
  const board = () => p.textContent("#board");
  assert.match(await board(), /All sailings cancelled/);
  assert.match(await board(), /Golden Gate has cancelled every (Sausalito to San Francisco|San Francisco to Sausalito) sailing today/);
  assert.doesNotMatch(await board(), /Next boat|First boat/, "no card for a sailing that won't run");
  assert.match(await p.textContent("#daytog"), /Today · cancelled/);
  await p.click('#daytog [data-day="tomorrow"]');
  await tick(p, 300);
  assert.match(await board(), /All sailings cancelled/);
  assert.doesNotMatch(await board(), /First boat/);
  // Tomorrow's view says nothing about today (it read "today's sailings are cancelled. First boat Friday").
  assert.doesNotMatch(await board(), /today/i);
  assert.equal(await p.textContent("#earlier"), "", "no Earlier today list under tomorrow's sailings");
  await ctx.close();
});

test("a day with many sailings by bus or cancelled (Larkspur, 29 Dec) gets a 'Ferry service disrupted' card above the next departure", async (b) => {
  const sched = fixture("schedule");
  const dirs = sched.routes.find((r) => r.id === "LSSF").directions;
  const key = (t) => `${t.tripId}|${t.dep}|${t.stops.at(-1)}`;
  const buses = {}, changes = {};
  for (const d of dirs) d.trips.forEach((t, i) => {
    const base = { from: d.from, to: t.stops.at(-1), sched: t.dep, url: "https://content.govdelivery.com/x" };
    if (i % 3 === 0) buses[key(t)] = { ...base, dep: t.dep, pickup: null, maxMin: 55 };
    else if (i % 5 === 1) changes[key(t)] = { ...base, mode: "cancelled", dep: t.dep };
  });
  const alerts = (a) => ({ ...a, buses: { ...(a.buses || {}), [sched.serviceDate]: buses }, changes: { ...(a.changes || {}), [sched.serviceDate]: changes } });
  const { p, ctx } = await open(b, "larkspur", { override: { alerts } });
  await tick(p, 500);
  const text = await p.textContent("#board");
  assert.match(text, /Ferry service disrupted/);
  assert.match(text, /Golden Gate has replaced \d+ with buses and cancelled \d+/);
  assert.match(text, /Next (boat|departure)/, "the next departure still shows");
  await ctx.close();
  // Cancellations alone, no buses (Tiburon, 30 Dec): the card, not a script error.
  const offsOnly = Object.fromEntries(dirs.flatMap((d) => d.trips.filter((t, i) => i % 2 === 0).map((t) => [key(t), { from: d.from, to: t.stops.at(-1), sched: t.dep, url: "https://x", mode: "cancelled", dep: t.dep }])));
  const { p: p3, ctx: c3, errors } = await open(b, "larkspur", { override: { alerts: (a) => ({ ...a, buses: { [sched.serviceDate]: { "elsewhere|0|Sausalito": { from: "San Francisco", to: "Sausalito", sched: 0, dep: 0 } } }, changes: { ...(a.changes || {}), [sched.serviceDate]: offsOnly } }) } });
  await tick(p3, 500);
  assert.deepEqual(errors, []);
  assert.match(await p3.textContent("#board"), /Golden Gate has cancelled \d+/);
  await c3.close();
  // One changed sailing isn't a disruption card.
  const one = Object.fromEntries(Object.entries(changes).slice(0, 1));
  const { p: p2, ctx: c2 } = await open(b, "larkspur", { override: { alerts: (a) => ({ ...a, changes: { ...(a.changes || {}), [sched.serviceDate]: one } }) } });
  await tick(p2, 500);
  assert.doesNotMatch(await p2.textContent("#board"), /Ferry service disrupted/);
  await c2.close();
});

test("a newer deploy: the board reloads when the rider comes back to it, and offers the update while open", async (b) => {
  const { p, ctx } = await open(b, "larkspur");
  const mine = await p.$eval('meta[name="gp-version"]', (m) => m.content);
  assert.match(mine, /^[0-9a-f]{12}$/, "the build stamps a version");
  assert.equal(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "public", "version.json"), "utf8")).v, mine, "version.json matches the page");
  let served = mine;
  await p.route("**/version.json", (r) => r.fulfill({ json: { v: served } }));
  const back = () => p.evaluate(() => { Object.defineProperty(document, "hidden", { value: false, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); });
  // Same version: nothing happens.
  let navs = 0;
  p.on("framenavigated", (f) => { if (f === p.mainFrame()) navs++; });
  await back(); await tick(p, 1000);
  assert.equal(navs, 0, "no reload when nothing new is deployed");
  // Open on screen when a deploy lands: the note, not a reload.
  served = "aaaaaaaaaaaa";
  await p.clock.runFor(10 * 60000); await tick(p, 1000);
  assert.equal(navs, 0, "doesn't reload under the rider's thumb");
  assert.ok(await p.isVisible("#update"), "offers the update");
  // Coming back to the board: it reloads itself, once.
  await back(); await tick(p, 1500);
  assert.equal(navs, 1, "reloads on coming back");
  await ctx.close();
});

test("no Golden Gate boat heard while ferries run (AISHub gone, 1 Jan 2027): 'live positions unavailable', not 'no live data'", async (b) => {
  const silent = (v) => ({ ...v, vessels: (v.vessels || []).filter((x) => x.operator !== "GF") });
  const { p, ctx } = await open(b, "larkspur", { override: { vessels: silent } });
  await tick(p, 500);
  const text = await p.textContent("#board");
  assert.match(text, /Live boat positions unavailable\./);
  assert.doesNotMatch(text, /no live data/);
  assert.equal((text.match(/positions unavailable/gi) || []).length, 2, "said once in the note and once for the next boat's vessel, not on every row");
  await ctx.close();
  const { p: p2, ctx: c2 } = await open(b, "larkspur");
  await tick(p2, 500);
  assert.doesNotMatch(await p2.textContent("#board"), /positions unavailable/i, "boats reporting: no note");
  await c2.close();
});

test("a schedule from yesterday is fetched again at once (the board kept showing yesterday's sailings)", async (b) => {
  const log = [];
  let n = 0;
  const { p, ctx } = await open(b, "larkspur", { log, override: { schedule: (s) => (++n === 1 ? { ...s, serviceDate: "20261216" } : s) } });
  await tick(p, 4000);
  const fetches = log.filter((u) => u.includes("/api/schedule"));
  assert.ok(fetches.length >= 2 && fetches.slice(1).every((u) => u.includes("?t=")), `schedule fetches: ${fetches.join(", ")}`);
  await ctx.close();
});

test("'Report a problem' emails hello@happypath.io with what the board showed", async (b) => {
  const { p, ctx } = await open(b, "sausalito");
  await p.evaluate(() => window.addEventListener("click", (e) => { const a = e.target.closest("a.reportlink"); if (a) { e.preventDefault(); window.__href = a.href; } }));
  await p.click(".report a.reportlink");
  const u = new URL(await p.evaluate(() => window.__href));
  assert.equal(u.protocol, "mailto:");
  assert.equal(u.pathname, "hello@happypath.io");
  assert.match(u.searchParams.get("subject"), /Sausalito/);
  assert.match(u.searchParams.get("body"), /Departures:[\s\S]*MARIN/);
  await ctx.close();
});

test("the footer credits the AIS source (AISHub's terms allow a credited display)", async (b) => {
  const { p, ctx } = await open(b, "larkspur");
  assert.match(await p.textContent("#fprov"), /Open Waters AIS \(AISHub\)/);
  await ctx.close();
});

(async () => {
  const b = await chromium.launch();
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(b); console.log(`ok   ${t.name}`); }
    catch (err) { failed++; console.log(`FAIL ${t.name}\n     ${String(err.message).split("\n").join("\n     ")}`); }
  }
  await b.close();
  console.log(failed ? `${failed} of ${tests.length} page tests failed` : `all ${tests.length} page tests passed`);
  process.exitCode = failed ? 1 : 0;
})();
