/**
 * The pi this extension needs: `agent_before_settle`, where the switch happens, came with 0.87. An older pi loads the
 * extension without an error and never sends that event, so a person has to be told.
 *
 * Framework-free: the caller hands over pi's own version.
 */

const NEEDS = "0.87";

/** The line for a person whose pi is too old, undefined where it isn't (or where the version can't be read). */
export function tooOldPi(version: string | undefined): string | undefined {
  const parts = /^(\d+)\.(\d+)\./.exec(version ?? "");
  // pi says 0.0.0 where it can't read its own version.
  if (parts === null || version === "0.0.0" || Number(parts[1]) > 0 || Number(parts[2]) >= 87) return undefined;
  return `pi-fallback-provider needs pi ${NEEDS} or newer: run pi update. On this pi (${version}) it doesn't switch models after an error.`;
}
