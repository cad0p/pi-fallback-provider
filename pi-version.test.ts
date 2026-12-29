import { describe, expect, it } from "vitest";

import { tooOldPi } from "./pi-version";

describe("tooOldPi", () => {
  it("says what to do on a pi before 0.87", () => {
    for (const version of ["0.83.0", "0.86.1"]) expect(tooOldPi(version)).toContain("needs pi 0.87 or newer: run pi update");
  });

  it("says nothing on 0.87 and later, or without a version", () => {
    for (const version of ["0.87.0", "0.100.0", "1.0.0", "1.12.0", "0.0.0", "", undefined]) expect(tooOldPi(version)).toBeUndefined();
  });
});
