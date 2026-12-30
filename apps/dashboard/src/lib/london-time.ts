/**
 * Europe/London time formatting.
 *
 * The board answers "when is this job next due?", and the schedules the
 * bots run on are written in Europe/London — "09:13 Europe/London" is
 * how an operator reads them. So the board shows London time, explicitly
 * labelled as London time, and never the browser's own local time: a
 * laptop set to UTC-5 must still read the same time the schedule says.
 *
 * The rules are the real ones, not a fixed offset:
 *
 *   - Europe/London is UTC+0 in winter (GMT) and UTC+1 in summer (BST);
 *   - the changeover happens on the last Sunday of March and the last
 *     Sunday of October, at 01:00 UTC;
 *   - so the abbreviation is "GMT" or "BST" depending on the instant,
 *     and is never hard-coded.
 *
 * `Intl.DateTimeFormat` with an explicit `timeZone` is what applies those
 * rules; the offsets are never computed by hand. The formatters are pure
 * functions of the instant, so the server render and the browser render
 * agree exactly and there is no hydration mismatch.
 */

/** The IANA zone the board schedules in. */
export const LONDON_TIME_ZONE = "Europe/London";

/** The pieces of a London timestamp the board shows. */
export interface LondonTimeParts {
  /** Wall-clock time in London, "09:13". */
  time: string;
  /** Absolute date in London, "30 Dec 2026". */
  date: string;
  /** The zone the values above are in. Always "Europe/London". */
  zone: string;
  /** The zone's abbreviation at that instant: "GMT" or "BST". */
  abbreviation: string;
}

const timeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: LONDON_TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const dateFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: LONDON_TIME_ZONE,
  day: "2-digit",
  month: "short",
  year: "numeric",
});

const zoneFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: LONDON_TIME_ZONE,
  timeZoneName: "short",
});

/** Parse an ISO timestamp to epoch ms, or null when it is not usable. */
function parseIso(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** The zone abbreviation at an instant — "GMT" in winter, "BST" in summer. */
export function londonAbbreviation(iso: string | null | undefined): string | null {
  const ms = parseIso(iso);
  if (ms === null) return null;
  const part = zoneFormatter
    .formatToParts(new Date(ms))
    .find((p) => p.type === "timeZoneName");
  return part?.value ?? null;
}

/**
 * Split an instant into the London pieces the board shows.
 *
 * Returns null for a missing or unusable timestamp — never a guess, and
 * never the browser's local time.
 */
export function formatLondon(
  iso: string | null | undefined,
): LondonTimeParts | null {
  const ms = parseIso(iso);
  if (ms === null) return null;
  const date = new Date(ms);
  return {
    time: timeFormatter.format(date),
    date: dateFormatter.format(date),
    zone: LONDON_TIME_ZONE,
    abbreviation:
      zoneFormatter.formatToParts(date).find((p) => p.type === "timeZoneName")
        ?.value ?? "",
  };
}

/**
 * The label the board shows for an instant:
 * "09:13 Europe/London · 30 Dec 2026".
 *
 * The absolute date is part of the label on purpose: a next run can be
 * tomorrow, and "09:13" alone would not say which day.
 */
export function londonLabel(iso: string | null | undefined): string | null {
  const parts = formatLondon(iso);
  if (!parts) return null;
  return `${parts.time} ${parts.zone} · ${parts.date}`;
}

/**
 * The same label with the zone's abbreviation, for a tooltip:
 * "09:13 GMT (Europe/London) · 30 Dec 2026".
 */
export function londonLabelWithAbbreviation(
  iso: string | null | undefined,
): string | null {
  const parts = formatLondon(iso);
  if (!parts) return null;
  const abbr = parts.abbreviation ? ` ${parts.abbreviation}` : "";
  return `${parts.time}${abbr} (${parts.zone}) · ${parts.date}`;
}
