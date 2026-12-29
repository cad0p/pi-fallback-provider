// The npm package's Pi Roam plugin says the package's own version: npm runs this before it packs.
import { readFileSync, writeFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const file = new URL("../roam/plain/plugin.json", import.meta.url);
const plugin = JSON.parse(readFileSync(file, "utf8"));
writeFileSync(file, JSON.stringify({ ...plugin, version }, null, 2) + "\n");
