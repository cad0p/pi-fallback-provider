import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = resolve(__dirname, "..");

/** Every relative import in one file, as written. */
function relativeImports(file: string): string[] {
  const source = readFileSync(file, "utf8");
  const out: string[] = [];
  for (const match of source.matchAll(/(?:from|import)\s+["'](\.{1,2}\/[^"']+)["']/g)) {
    out.push(match[1]);
  }
  return out;
}

/** Walk a module tree: every relative import from `entry` must exist in `dir`.
 *
 * 2026-12-22: the durable half moved its switch loop into settle.ts, the pack
 * script's copy list did not follow, and the archive shipped a durable/index.ts
 * that could not be imported (ERR_MODULE_NOT_FOUND: settle.ts). A repo test
 * cannot see that, because the repo has the file; the ARCHIVE does not. */
function missingModules(dir: string, entry: string): string[] {
  const seen = new Set<string>();
  const missing: string[] = [];
  const queue = [join(dir, entry)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of relativeImports(file)) {
      // A module spec may be extensionless (settle.ts writes "./policy"): the
      // archive carries policy.ts, so resolve it the way a loader would.
      const base = resolve(dirname(file), spec);
      const target = [base, `${base}.ts`, `${base}.js`, join(base, "index.ts")].find((candidate) => existsSync(candidate));
      if (target === undefined) {
        missing.push(`${file.slice(dir.length + 1)} imports ${spec}, which the archive does not carry`);
        continue;
      }
      if (target.endsWith(".ts") && !target.endsWith(".test.ts") && !seen.has(target)) queue.push(target);
    }
  }
  return missing;
}

describe("the pc archive", () => {
  it("carries every module the durable half, the plugin and the worker import", () => {
    const out = mkdtempSync(join(tmpdir(), "pack-pc-test-"));
    execFileSync("bash", [join(root, "scripts/pack-pc.sh"), out, "0.0.0-test"], { cwd: root, stdio: "pipe" });
    const tarball = join(out, "pi-fallback-provider-0.0.0-test-pc.tar.gz");
    expect(existsSync(tarball)).toBe(true);
    const tree = mkdtempSync(join(tmpdir(), "pack-pc-tree-"));
    execFileSync("tar", ["-xzf", tarball, "-C", tree], { stdio: "pipe" });

    const missing = [
      ...missingModules(tree, "durable/index.ts"),
      ...missingModules(tree, "plugin.ts"),
      ...missingModules(tree, "worker.ts"),
    ];
    expect(missing).toEqual([]);

    // And pc.json still names the half the archive carries.
    const pc = JSON.parse(readFileSync(join(tree, "pc.json"), "utf8")) as { durable?: string };
    expect(existsSync(join(tree, pc.durable ?? ""))).toBe(true);
  });
});
