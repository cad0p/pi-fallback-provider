// The times in the shared sentences, for the person reading them. The sentences are written where the chat runs, which
// doesn't know the reader's time zone, so they say UTC ("17:00 UTC", "2027-03-22 12:00 UTC").

// Only in our own two forms, "until 17:00 UTC" and "(resets 17:00 UTC)": a sentence can quote a provider's error, and
// "Jan 5, 23:30 UTC" or "17:00 UTC+2" in one has to stay as it is.
const UTC_TIME = /(?<=\buntil |\(resets )(?:(\d{4}-\d{2}-\d{2}) )?([01]\d|2[0-3]):([0-5]\d) UTC(?=[);.]|$)/g;

/** `text` with its UTC times as local ones. A time without a day stays without one. `timeZone`: the reader's own. */
export function localTimes(text: string, now: number = Date.now(), timeZone?: string): string {
  return text.replace(UTC_TIME, (said, day: string | undefined, hours: string, minutes: string) => {
    const at = new Date(`${day ?? new Date(now).toISOString().slice(0, 10)}T${hours}:${minutes}:00Z`);
    if (Number.isNaN(at.getTime())) return said;
    return day === undefined
      ? at.toLocaleTimeString(undefined, { timeStyle: "short", timeZone })
      : at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZone });
  });
}
