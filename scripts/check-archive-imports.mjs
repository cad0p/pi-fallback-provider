#!/usr/bin/env node
// Refuse to build an archive that misses a module its entries import.
//
// 2026-12-22: durable/index.ts moved its switch loop into settle.ts, the copy
// list in pack-pc.sh did not follow, and every host that loaded the archive got
// ERR_MODULE_NOT_FOUND before it could switch anything. test/pack-pc.test.ts
// walks a BUILT archive; this walks the staged tree, so a hand build fails at
// the same place CI does.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const stage = process.argv[2];
if (!stage) {
  console.error("usage: check-archive-imports.mjs <staged-dir>");
  process.exit(2);
}

const entries = ["durable/index.ts", "plugin.ts", "worker.ts"];
const missing = [];
const seen = new Set();
const queue = entries.map((entry) => join(stage, entry));
const resolveSpec = (base) =>
  [base, `${base}.ts`, `${base}.js`, join(base, "index.ts")].find((candidate) => existsSync(candidate));

while (queue.length > 0) {
  const file = queue.pop();
  if (seen.has(file)) continue;
  seen.add(file);
  if (!existsSync(file)) continue;
  for (const match of readFileSync(file, "utf8").matchAll(/(?:from|import)\s+["'](\.{1,2}\/[^"']+)["']/g)) {
    const target = resolveSpec(resolve(dirname(file), match[1]));
    if (target === undefined) {
      missing.push(`${relative(stage, file)} imports ${match[1]}`);
      continue;
    }
    if (target.endsWith(".ts")) queue.push(target);
  }
}

if (missing.length > 0) {
  console.error(`pack-pc: the archive would miss ${missing.join("; ")}`);
  process.exit(2);
}
