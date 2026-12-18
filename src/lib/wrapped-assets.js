"use strict";

const fs = require("node:fs");
const path = require("node:path");
const emblems = require("./wrapped/emblems.json");

const root = path.join(__dirname, "wrapped");
const styleFiles = ["film.css", "year-grid.css", "constellation.css"];
const scriptFiles = ["locale.js", "art.js", "medal.js", "year-grid.js", "constellation.js", "poster.js", "film.js"];

function readFilmAssets(watch) {
  function read(name) {
    const file = path.join(root, name);
    watch?.(file);
    return fs.readFileSync(file, "utf8");
  }
  return { styles: styleFiles.map(read).join("\n"), script: scriptFiles.map(read).join("\n") };
}

// Use only the packaged catalog, never a file path from an account or CLI argument.
function inlineEmblem(id) {
  if (!Object.hasOwn(emblems, id)) return undefined;
  const entry = emblems[id];
  if (!entry.path?.endsWith(".webp")) return entry;
  const { path: file, ...bounds } = entry;
  const bytes = fs.readFileSync(path.join(root, "artwork", file));
  return { ...bounds, src: "data:image/webp;base64," + bytes.toString("base64") };
}

module.exports = { readFilmAssets, inlineEmblem };
