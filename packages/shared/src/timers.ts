/**
 * Timer lengths for a journey. The server runs these (see "The server's job"
 * in docs/PRD.md); the app only shows them.
 */
export const TIMERS = {
  /** Wait this long after the expected arrival time before acting on silence. */
  arrivalBufferMs: 20 * 60_000,
  /** An update older than this means the phone has gone quiet. */
  staleUpdateMs: 5 * 60_000,
  /** Seconds the user has to answer an in-app check-in (screen 03). */
  checkInAnswerMs: 60_000,
  /** One missed check-in call is retried after this long before escalating. */
  checkInRetryMs: 2 * 60_000,
  /** Off the route this long, on every update, before Cage asks (one bad GPS fix never does). */
  offRouteForMs: 2 * 60_000,
  /** Standing in one spot this long, away from the destination, before Cage asks. */
  stoppedTooLongMs: 12 * 60_000,
  /** If nobody in the circle opens the alert within this time, move up the ladder. */
  circleOpenTimeoutMs: 10 * 60_000,
  /** How long SOS must be held before it raises the alert, so a pocket press can't (PRD, "SOS and fake call"). */
  sosHoldMs: 1_000,
  /**
   * A trip ended with the duress PIN stays open for the circle this long,
   * then the server closes it: links stop and its location is deleted (#55).
   */
  duressCloseMs: 72 * 60 * 60_000,
  /** The circle is told this long before a duress-ended trip closes. */
  duressCloseNoticeMs: 12 * 60 * 60_000,
} as const;

/** Battery at or below this, followed by silence, reads as "phone probably died". */
export const LOW_BATTERY = 0.1;
