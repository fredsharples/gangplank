// Builds public/index.html from public/index.src.html by inlining Leaflet's CSS, and stamps it with
// a version (a hash of what it's built from) that it also writes to public/version.json: an open
// board compares the two to know a newer one is deployed (see checkVersion in index.src.html).
// Edit index.src.html, then run: node scripts/build-html.js
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const pub = path.join(__dirname, "..", "public");
const src = fs.readFileSync(path.join(pub, "index.src.html"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "leaflet.css"), "utf8").trimEnd();
if (src.split("/*LEAFLET_CSS*/").length !== 2) throw new Error("index.src.html needs exactly one /*LEAFLET_CSS*/ placeholder");
if (src.split("__GP_VERSION__").length !== 2) throw new Error("index.src.html needs exactly one __GP_VERSION__ placeholder");
const version = crypto.createHash("sha256").update(src).update(css).digest("hex").slice(0, 12);
fs.writeFileSync(path.join(pub, "index.html"), src.replace("/*LEAFLET_CSS*/", () => css).replace("__GP_VERSION__", version));
fs.writeFileSync(path.join(pub, "version.json"), JSON.stringify({ v: version }) + "\n");
console.log("built public/index.html");
