// Builds public/index.html from public/index.src.html by inlining Leaflet's CSS.
// Edit index.src.html, then run: node scripts/build-html.js
const fs = require("fs");
const path = require("path");
const pub = path.join(__dirname, "..", "public");
const src = fs.readFileSync(path.join(pub, "index.src.html"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "leaflet.css"), "utf8").trimEnd();
if (src.split("/*LEAFLET_CSS*/").length !== 2) throw new Error("index.src.html needs exactly one /*LEAFLET_CSS*/ placeholder");
fs.writeFileSync(path.join(pub, "index.html"), src.replace("/*LEAFLET_CSS*/", () => css));
console.log("built public/index.html");
