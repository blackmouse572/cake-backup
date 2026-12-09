import { createDb } from "@cage/db";
import {
  alertStep,
  arrivalDeadline,
  atArrivalDeadline,
  checkInCallTimes,
  checkInDeadline,
  decodePolyline,
  freshWatch,
  likelyBatteryDied,
  outranks,
  TIMERS,
  watchRoute,
  type AlertReason,
  type CheckInReason,
  type CircleJourneyView,
  type DemoJourneyView,
  type CodeCheck,
  type JourneyStatus,
  type JourneyView,
  type LatLng,
  type LocationUpdate,
  type RouteWatch,
  type ReachedOutcome,
  type StartJourney,
} from "@cage/shared";
import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "./bindings";
import { JOURNEY_CODES } from "./constants";
import { messageSenderFor } from "./message-sender";
import { pushSenderFor } from "./push-sender";
import { logError } from "./middleware/request-log";
import { loggingSender } from "./senders/dev.sender";
import { circleLinksRepository } from "./repositories/circle-links.repository";
import { journeysRepository } from "./repositories/journeys.repository";
import { checkInCallsService } from "./services/check-in-calls.service";
import { circleMessagesService, type CircleNotice } from "./services/circle-messages.service";
import { sameString } from "./utils";

interface Alert {
  reason: AlertReason;
  raisedAt: number;
  /** When someone in the circle first opened a link after the alert. */
  openedAt: number | null;
  /** "hotline" once the ladder climbed. Missing on alerts raised before the ladder ran on the server. */
  step?: "circle" | "hotline";
  /** Contacts who said they reached the traveller since this alert (#22), one per contact. */
  reached?: { contactId: string; name: string; at: number; outcome: ReachedOutcome }[];
}

interface JourneyState {
  id: string;
  userId: string;
  status: JourneyStatus;
  /**
   * What the traveller's own phone is shown. It differs from `status` only
   * after the duress PIN: the phone then shows "safe" or "ended" while the
   * circle sees the alert.
   */
  shownStatus: JourneyStatus;
  destination: StartJourney["destination"];
  expectedArrivalAt: number;
  lostContactEnabled: boolean;
  locale: StartJourney["locale"];
  startedAt: number;
  /** When the server last heard from the phone (server clock). */
  lastHeardAt: number;
  lastUpdate: LocationUpdate | null;
  /** SHA-256 of the journey token. The token itself is never stored. */
  tokenHash: string;
  /** When the server next looks at this journey on its own, or null. */
  deadlineAt: number | null;
  alert: Alert | null;
  /**
   * When the alert climbs to the hotline if nobody in the circle has opened
   * their link by then (`TIMERS.circleOpenTimeoutMs`), or null. Missing on
   * journeys started before the ladder ran on the server.
   */
  ladderAt?: number | null;
  /** Wrong codes on check-ins and at the end, until `JOURNEY_CODES.lockMs` passes without one. */
  wrongCodes: number;
  /** When the last wrong code was entered. Missing on journeys started before the lock. */
  wrongCodeAt?: number | null;
  /**
   * Messages for the circle, sent from the alarm rather than inside the
   * request, so the duress PIN answers exactly as fast as the safe code.
   */
  outbox: CircleNotice[];
  /** The status last written to the journey's D1 row. */
  syncedStatus: JourneyStatus;
  /** Demo only: the dashboard moves the traveller, so the phone's own positions are ignored. */
  simulated?: boolean;
  /**
   * The planned route as an encoded polyline, checked on every update (#19).
   * Dropped once the traveller says they're fine after leaving it. Missing on
   * journeys started without one.
   */
  route?: string | null;
  /** What the route rules remember between updates. */
  watch?: RouteWatch;
  /** The check-in in progress: why and when Cage asked. Null outside a check-in. */
  checkIn?: { reason: CheckInReason; askedAt: number } | null;
  /** When the server next rings the phone for this check-in, or null (#20). */
  callAt?: number | null;
  /** Check-in calls rung so far for this check-in: 0, 1 or 2. */
  callsRung?: number;
  /**
   * After the duress PIN ended the trip: when the circle is told it will
   * close, and when the server closes it (#55). Null or missing otherwise.
   */
  closeNoticeAt?: number | null;
  closeAt?: number | null;
}

/** An update from a phone without this journey's live token. */
export type UpdateRefused = "unauthorized";

/** What entering a code did. "ok" covers the safe code and the duress PIN alike. */
export type CodeResult = "ok" | "wrong_code" | "too_many_tries" | "not_found";

const STATE = "state";

/**
 * One instance per journey. It keeps the live journey in its own storage and
 * its alarm runs the journey's timers and sends the circle's messages, so
 * they happen whether or not the phone is reachable.
 */
export class JourneyObject extends DurableObject<Bindings> {
  /** Returns null if this id already holds a journey; ids are random, so that means a bug, not a retry. */
  async start(
    id: string,
    userId: string,
    input: StartJourney,
    tokenHash: string,
    now = Date.now(),
  ): Promise<JourneyView | null> {
    if (await this.load()) return null;

    const state: JourneyState = {
      id,
      userId,
      status: "active",
      shownStatus: "active",
      destination: input.destination,
      expectedArrivalAt: input.expectedArrivalAt,
      lostContactEnabled: input.lostContactEnabled,
      locale: input.locale,
      startedAt: now,
      lastHeardAt: now,
      lastUpdate: null,
      tokenHash,
      deadlineAt: arrivalDeadline(input.expectedArrivalAt),
      alert: null,
      ladderAt: null,
      wrongCodes: 0,
      wrongCodeAt: null,
      syncedStatus: "active",
      route: input.route ?? null,
      watch: freshWatch,
      checkIn: null,
      callAt: null,
      callsRung: 0,
      outbox: [
        { kind: "journey_started", destination: input.destination.name, arriveAt: input.expectedArrivalAt },
      ],
    };

    await this.save(state);

    return travellerView(state);
  }

  /**
   * Takes an update only with this journey's token, and only while the
   * journey runs: the token dies when the journey ends. An unknown journey
   * gets the same answer as a wrong token, so a token can't probe for ids.
   * An update after lost contact means the phone is back (#23).
   */
  async update(update: LocationUpdate, tokenHash: string, now = Date.now()): Promise<JourneyView | UpdateRefused> {
    const state = await this.load();

    if (!state || endedForPhone(state) || !sameString(state.tokenHash, tokenHash)) return "unauthorized";

    state.lastHeardAt = now;

    if (!state.simulated) state.lastUpdate = update;

    // On the demo the dashboard drives the traveller, so the phone's own updates never bring it back.
    if (state.shownStatus === "lost_contact" && !state.simulated) {
      this.backOnline(state, now);
      await this.save(state);
    } else if (!state.simulated && this.watch(state, update, now)) {
      await this.save(state);
    } else {
      await this.ctx.storage.put(STATE, state);
    }

    return travellerView(state);
  }

  /** The journey as the traveller's phone sees it. */
  async view(): Promise<JourneyView | null> {
    const state = await this.load();

    return state ? travellerView(state) : null;
  }

  /** The journey as the circle sees it, without the traveller's name (D1 has that). */
  async circleView(now = Date.now()): Promise<Omit<CircleJourneyView, "travellerName" | "travellerPhone" | "demo" | "policeEnabled"> | null> {
    const state = await this.load();

    if (!state) return null;

    return {
      ...travellerView(state),
      status: state.status,
      alert: state.alert
        ? {
            reason: state.alert.reason,
            raisedAt: state.alert.raisedAt,
            // Once climbed, it stays; until the alarm runs, the clock already says where it is.
            step: state.alert.step === "hotline" ? "hotline" : alertStep(state.alert, now),
            reached: (state.alert.reached ?? []).map(({ name, at, outcome }) => ({ name, at, outcome })),
          }
        : null,
    };
  }

  /** Someone in the circle opened their link. Once an alert is out, that stops the climb to the hotline. */
  async markOpened(now = Date.now()): Promise<void> {
    const state = await this.load();

    if (!state?.alert || state.alert.openedAt !== null) return;
    state.alert.openedAt = now;
    state.ladderAt = null;
    await this.save(state);
  }

  /**
   * A contact says they reached the traveller (#22, screen 24a). It informs
   * the rest of the circle and never cancels the alert or stops the ladder:
   * only the traveller's safe code does. A contact saying it again replaces
   * their note. Not after the duress PIN, where contacting the traveller is
   * discouraged (screen 24b offers no such button).
   */
  async markReached(contactId: string, name: string, outcome: ReachedOutcome, now = Date.now()): Promise<"ok" | "no_alert"> {
    const state = await this.load();

    if (!state?.alert || state.status === "ended" || state.alert.reason === "duress") return "no_alert";
    const others = (state.alert.reached ?? []).filter((r) => r.contactId !== contactId);
    state.alert.reached = [...others, { contactId, name, at: now, outcome }];
    await this.ctx.storage.put(STATE, state);

    return "ok";
  }

  /**
   * The duress PIN was entered somewhere other than this journey's own
   * screens (changing the codes, signing out). The phone shows nothing; the
   * circle is alerted.
   */
  async duress(now = Date.now()): Promise<void> {
    const state = await this.load();

    if (!state || state.status === "ended") return;
    this.raiseAlert(state, "duress", now);
    await this.save(state);
  }

  /**
   * Asks "are you safe?" now, as if the traveller had left the route: the
   * demo dashboard's button, and older apps that ran the route rules on the
   * phone. The server runs them itself on every update (#19).
   */
  async requestCheckIn(now = Date.now()): Promise<JourneyView | null> {
    const state = await this.load();

    if (!state) return null;

    if (state.status === "active") {
      this.askCheckIn(state, "off_route", now);
      await this.save(state);
    } else if (hiddenDuress(state) && state.shownStatus === "active") {
      // The circle is already alerted; the phone gets the check-in it would get after the safe code.
      this.askCheckIn(state, "off_route", now);
      await this.save(state);
    }

    return travellerView(state);
  }

  /**
   * The traveller held SOS: alerts the circle now, with no code. Lost contact
   * only ever told the circle calmly, so an SOS outranks it; any other alert
   * stays as it is and the circle is not told twice (`outranks`).
   */
  async sos(now = Date.now()): Promise<JourneyView | null> {
    const state = await this.load();

    if (!state || endedForPhone(state)) return null;

    // After a hidden duress PIN the circle already has the stronger alert; the phone shows SOS as it would anyway.
    if (hiddenDuress(state)) {
      state.shownStatus = "alerted";
      state.deadlineAt = null;
      this.endCheckIn(state);
    }

    this.raiseAlert(state, "sos", now);
    await this.save(state);

    return travellerView(state);
  }

  /**
   * Answers a check-in. The safe code clears any check-in or alert and the
   * journey carries on; the duress PIN looks the same on the phone but
   * alerts the circle. Too many wrong codes count as no answer, and lock out
   * every code for a while.
   */
  async answer(check: CodeCheck, now = Date.now()): Promise<CodeResult> {
    const state = await this.load();

    if (!state || endedForPhone(state)) return "not_found";

    if (lockedOut(state, now)) return "too_many_tries";

    if (check === "wrong") return this.wrongCode(state, now);

    const nextDeadline = Math.max(arrivalDeadline(state.expectedArrivalAt), now + TIMERS.arrivalBufferMs);
    state.wrongCodes = 0;
    state.deadlineAt = nextDeadline;
    state.shownStatus = "active";

    // Off route but fine: they're taking another way, so stop holding them to the old one.
    if (state.checkIn?.reason === "off_route") state.route = null;
    this.endCheckIn(state);

    if (check === "duress") {
      this.raiseAlert(state, "duress", now);
    } else {
      if (state.alert) state.outbox.push({ kind: "safe_now" });
      state.alert = null;
      state.ladderAt = null;
      state.status = "active";
    }

    await this.save(state);

    return "ok";
  }

  /**
   * Ends the journey. The safe code ends it and drops its location; the
   * duress PIN shows "ended" on the phone but alerts the circle and keeps
   * the journey open for them.
   */
  async end(check: CodeCheck, now = Date.now()): Promise<CodeResult> {
    const state = await this.load();

    if (!state || endedForPhone(state)) return "not_found";

    if (lockedOut(state, now)) return "too_many_tries";

    if (check === "wrong") return this.wrongCode(state, now);

    state.wrongCodes = 0;
    state.shownStatus = "ended";
    state.deadlineAt = null;
    this.endCheckIn(state);

    if (check === "duress") {
      this.raiseAlert(state, "duress", now);
      // Nothing on the phone can close it without giving the PIN away, so the server does, later (#55).
      state.closeAt = now + TIMERS.duressCloseMs;
      state.closeNoticeAt = state.closeAt - TIMERS.duressCloseNoticeMs;
    } else {
      if (state.alert) state.outbox.push({ kind: "safe_now" });
      closeJourney(state);
    }

    await this.save(state);

    return "ok";
  }

  /**
   * Demo only: the next deadline or the climb to the hotline fires now
   * instead of in minutes. Check-in calls still ring on their own clock, so
   * one skip during a check-in is "nobody answered either call".
   */
  async skipToDeadline(): Promise<void> {
    const state = await this.load();
    const timers = state ? [state.deadlineAt, state.ladderAt ?? null].filter((t): t is number => t !== null) : [];

    if (!state || timers.length === 0) return;

    if (Math.min(...timers) === state.deadlineAt) state.deadlineAt = Date.now();
    else state.ladderAt = Date.now();
    await this.save(state);
  }

  /** Demo only: the trip as the dashboard sees it, the truth and what the phone shows. */
  async demoView(now = Date.now()): Promise<Omit<DemoJourneyView, "travellerName" | "travellerPhone" | "circle" | "demo" | "policeEnabled"> | null> {
    const view = await this.circleView(now);
    const state = await this.load();

    return view && state
      ? { ...view, shownStatus: state.shownStatus, lastHeardAt: state.lastHeardAt, simulated: state.simulated ?? false }
      : null;
  }

  /** Demo only: what the dashboard needs to draw its route: the planned one, or where to find one from. */
  async demoPlan(): Promise<{ route: string | null; from: LatLng | null; to: LatLng } | null> {
    const state = await this.load();

    if (!state) return null;
    const { lat, lng } = state.destination;

    return {
      route: state.route ?? null,
      from: state.lastUpdate ? { lat: state.lastUpdate.lat, lng: state.lastUpdate.lng } : null,
      to: { lat, lng },
    };
  }

  /** Demo only: the dashboard puts the traveller here. From now on the phone's GPS is ignored. */
  async simulate(update: LocationUpdate, now = Date.now()): Promise<boolean> {
    const state = await this.load();

    if (!state || state.status === "ended") return false;
    state.lastUpdate = update;
    state.lastHeardAt = now;
    state.simulated = true;

    if (this.watch(state, update, now)) await this.save(state);
    else await this.ctx.storage.put(STATE, state);

    return true;
  }

  /** Demo only: deletes everything this journey holds, for "start again" and expiry. */
  async forget(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** Demo only: contact is lost now, as if the phone had gone quiet past the arrival deadline. */
  async loseContact(now = Date.now()): Promise<void> {
    const state = await this.load();

    if (!state || state.status === "ended" || !state.lostContactEnabled) return;
    this.raiseAlert(state, "lost_contact", now);
    await this.save(state);
  }

  override async alarm(): Promise<void> {
    const state = await this.load();

    if (!state) return;
    const now = Date.now();

    if (state.deadlineAt !== null && now >= state.deadlineAt) {
      state.deadlineAt = null;
      this.onDeadline(state, now);
    }

    if (state.ladderAt != null && now >= state.ladderAt) {
      state.ladderAt = null;
      this.climb(state);
    }

    if (state.closeNoticeAt != null && now >= state.closeNoticeAt) {
      state.closeNoticeAt = null;

      if (state.closeAt != null && state.status !== "ended") {
        state.outbox.push({ kind: "closing_soon", hours: Math.round((state.closeAt - now) / 3_600_000) });
      }
    }

    if (state.closeAt != null && now >= state.closeAt) {
      state.closeAt = null;
      state.closeNoticeAt = null;
      // A "closing soon" not sent yet would arrive after the trip closed, with a dead link.
      state.outbox = state.outbox.filter((notice) => notice.kind !== "closing_soon");
      closeJourney(state);
    }

    const call = this.nextCall(state, now);
    const outbox = state.outbox;
    const statusChanged = state.syncedStatus !== state.status;
    state.outbox = [];
    state.syncedStatus = state.status;

    // Saved before sending, so a crash mid-send never sends the same notice twice.
    await this.save(state);
    await this.deliver(state, outbox, statusChanged, call);
  }

  /**
   * Runs the route rules on an update (#19) and asks "are you safe?" when
   * the traveller has left the route or stopped too long. Only while the
   * journey runs normally: never on top of a check-in or an alert. True when
   * a check-in started, so the caller saves with the alarm.
   */
  private watch(state: JourneyState, update: LocationUpdate, now: number): boolean {
    const running = state.status === "active" || hiddenDuress(state);

    if (!running || state.shownStatus !== "active") return false;

    const route = state.route ? decodePolyline(state.route) : null;
    const reading = { lat: update.lat, lng: update.lng, at: now, accuracyM: update.accuracyM };
    const { watch, reason } = watchRoute(state.watch ?? freshWatch, reading, route, state.destination);
    state.watch = watch;

    if (!reason) return false;
    this.askCheckIn(state, reason, now);

    return true;
  }

  /**
   * Asks "are you safe?": the app shows screen 03 if it is open, and the
   * server rings the phone now and once more `TIMERS.checkInRetryMs` later
   * (#20). The alert comes when the second call stops ringing.
   */
  private askCheckIn(state: JourneyState, reason: CheckInReason, now: number): void {
    // After a hidden duress PIN the circle already has the alert; only the phone is asked, and rung, as it would be after the safe code.
    if (!hiddenDuress(state)) state.status = "check_in";
    state.shownStatus = "check_in";
    state.deadlineAt = checkInDeadline(now);
    state.checkIn = { reason, askedAt: now };
    state.callAt = checkInCallTimes(now)[0];
    state.callsRung = 0;
  }

  /** The check-in is over (answered, or it became an alert): no more calls, and the route rules start afresh. */
  private endCheckIn(state: JourneyState): void {
    state.checkIn = null;
    state.callAt = null;
    state.watch = freshWatch;
  }

  /** The check-in call due now, if any, and when the next one is. */
  private nextCall(state: JourneyState, now: number): 1 | 2 | null {
    if (state.callAt == null || now < state.callAt) return null;

    if (state.shownStatus !== "check_in" || !state.checkIn) {
      state.callAt = null;

      return null;
    }

    const call = (state.callsRung ?? 0) >= 1 ? 2 : 1;
    state.callsRung = call;
    state.callAt = call === 1 ? checkInCallTimes(state.checkIn.askedAt)[1] : null;

    return call;
  }

  private onDeadline(state: JourneyState, now: number): void {
    if (hiddenDuress(state)) {
      this.phoneDeadline(state, now);

      return;
    }

    if (state.status === "check_in") {
      this.raiseAlert(state, "no_answer", now);

      return;
    }

    if (state.status !== "active") return;

    const next = atArrivalDeadline({
      now,
      status: state.status,
      lostContactEnabled: state.lostContactEnabled,
      lastHeardAt: state.lastHeardAt,
    });

    if (next === "lost_contact") {
      this.raiseAlert(state, "lost_contact", now);
    } else if (next === "check_in") {
      this.askCheckIn(state, "late", now);
    }
  }

  /**
   * A deadline after a hidden duress PIN. The circle is already alerted and
   * hears nothing new; the phone moves on exactly as it would after the
   * safe code, so nobody watching it can tell (#50): a check-in at the
   * arrival deadline (or lost contact if it went quiet), then the alert
   * screen if that check-in goes unanswered.
   */
  private phoneDeadline(state: JourneyState, now: number): void {
    if (state.shownStatus === "check_in") {
      state.shownStatus = "alerted";
      this.endCheckIn(state);

      return;
    }

    if (state.shownStatus !== "active") return;

    const next = atArrivalDeadline({
      now,
      status: "active",
      lostContactEnabled: state.lostContactEnabled,
      lastHeardAt: state.lastHeardAt,
    });

    if (next === "lost_contact") {
      state.shownStatus = "lost_contact";
      state.deadlineAt = null;
    } else {
      this.askCheckIn(state, "late", now);
    }
  }

  /**
   * The phone is heard from again after it showed lost contact (screen 16):
   * it goes back to active and the server checks in once the buffer passes
   * again, since the traveller is late. If the journey really is in lost
   * contact, the alert ends and the circle is told. A duress PIN entered
   * meanwhile (changing codes, signing out) keeps its alert, but the phone
   * looks exactly as it would after the safe code.
   */
  private backOnline(state: JourneyState, now: number): void {
    state.shownStatus = "active";
    state.deadlineAt = Math.max(arrivalDeadline(state.expectedArrivalAt), now + TIMERS.arrivalBufferMs);

    if (state.status !== "lost_contact") return;
    state.status = "active";
    state.alert = null;
    state.ladderAt = null;

    // A lost-contact alert not sent yet is dropped instead: the circle never heard, so there is nothing to undo.
    const unsent = state.outbox.some((notice) => notice.kind === "alert");
    state.outbox = state.outbox.filter((notice) => notice.kind !== "alert");

    if (!unsent) state.outbox.push({ kind: "back_online" });
  }

  /**
   * Nobody in the circle opened their link within 10 minutes: resend the
   * alert to everyone and move to the hotline step, where the circle's page
   * puts Tổng đài 111 and Blue Dragon first (#18). Nobody is called
   * automatically; police are never more than a number on the page.
   */
  private climb(state: JourneyState): void {
    const alert = state.alert;

    if (!alert || alert.openedAt !== null || alert.step === "hotline") return;
    alert.step = "hotline";

    state.outbox.push({
      kind: "alert",
      reason: alert.reason,
      step: "hotline",
      likelyBatteryDied: alert.reason === "lost_contact" ? likelyBatteryDied(state.lastUpdate) : undefined,
    });
  }

  /**
   * Alerts the circle. Lost contact stays "lost contact" (circle only, PRD);
   * every other reason is an alert and starts the 10-minute climb to the
   * hotline. An alert already out is replaced only by a stronger reason (the
   * duress PIN after a missed check-in), which starts over at the circle
   * unless the ladder already climbed. The phone is told, except after the
   * duress PIN.
   */
  private raiseAlert(state: JourneyState, reason: AlertReason, now: number): void {
    if (state.alert && !outranks(reason, state.alert.reason)) return;
    const climbed = state.alert?.step === "hotline";
    state.alert = { reason, raisedAt: now, openedAt: null, step: climbed ? "hotline" : "circle" };
    state.status = reason === "lost_contact" ? "lost_contact" : "alerted";
    state.ladderAt = reason === "lost_contact" || climbed ? null : now + TIMERS.circleOpenTimeoutMs;
    // An alert not sent yet is replaced, so the circle hears only the strongest one, and never "safe now" for it.
    const unsent = state.outbox.findIndex((notice) => notice.kind === "alert");

    if (unsent !== -1) {
      state.outbox = [
        ...state.outbox.slice(0, unsent),
        ...state.outbox.slice(unsent).filter((notice) => notice.kind !== "alert" && notice.kind !== "safe_now"),
      ];
    }

    if (reason !== "duress") {
      state.shownStatus = state.status;
      state.deadlineAt = null;
      this.endCheckIn(state);
    }

    // A phone that died at low battery gets a calm "phone probably died" message (PRD, "Lost contact").
    state.outbox.push({
      kind: "alert",
      reason,
      step: state.alert.step,
      likelyBatteryDied: reason === "lost_contact" ? likelyBatteryDied(state.lastUpdate) : undefined,
    });
  }

  private async wrongCode(state: JourneyState, now: number): Promise<CodeResult> {
    // An old run of wrong codes no longer counts once the lock time has passed without one.
    const recent = now - (state.wrongCodeAt ?? 0) < JOURNEY_CODES.lockMs;
    state.wrongCodes = (recent ? state.wrongCodes : 0) + 1;
    state.wrongCodeAt = now;

    // Someone guessing at the code during a check-in is no answer. After a hidden duress PIN the circle
    // already has the stronger alert, and the phone shows what an unanswered check-in would.
    if (state.wrongCodes >= JOURNEY_CODES.wrongTries && state.status === "check_in") {
      this.raiseAlert(state, "no_answer", now);
    } else if (state.wrongCodes >= JOURNEY_CODES.wrongTries && hiddenDuress(state) && state.shownStatus === "check_in") {
      state.shownStatus = "alerted";
      state.deadlineAt = null;
      this.endCheckIn(state);
    }

    await this.save(state);

    return state.wrongCodes >= JOURNEY_CODES.wrongTries ? "too_many_tries" : "wrong_code";
  }

  /** Rings the phone if a check-in call is due, sends what the alarm took from the outbox and mirrors the status to D1. */
  private async deliver(
    state: JourneyState,
    outbox: CircleNotice[],
    statusChanged: boolean,
    call: 1 | 2 | null,
  ): Promise<void> {
    const db = createDb(this.env.DB);
    const journey = { id: state.id, userId: state.userId, locale: state.locale };

    try {
      // First: a call is only worth anything while it rings.
      if (call !== null) await checkInCallsService(db, pushSenderFor(this.env)).ring(journey, call);
    } catch (err) {
      logError(err instanceof Error ? err : new Error(String(err)), "journey-object.ring");
    }

    try {
      if (statusChanged) {
        await journeysRepository(db).setStatus(state.id, state.status, state.status === "ended" ? new Date() : undefined);
      }

      if (outbox.length > 0) {
        const sender = messageSenderFor(this.env, db);

        // The demo sends nothing; it keeps each message for the dashboard's log instead.
        const circle = circleMessagesService(
          db,
          this.env.DEMO_MODE === "on" ? loggingSender(sender, db, state.id) : sender,
          this.env.CIRCLE_WEB_URL,
        );

        for (const notice of outbox) await circle.send(journey, notice);
      }

      // Links already stop working with the journey; this clears their rows. Last, because sending adds links.
      if (state.status === "ended") await circleLinksRepository(db).deleteForJourney(state.id);
    } catch (err) {
      logError(err instanceof Error ? err : new Error(String(err)), "journey-object.alarm");
    }
  }

  private async load(): Promise<JourneyState | undefined> {
    return this.ctx.storage.get<JourneyState>(STATE);
  }

  /** Stores the state and points the alarm at the next thing to do: the outbox now, or the next timer. */
  private async save(state: JourneyState): Promise<void> {
    await this.ctx.storage.put(STATE, state);
    const pending = state.outbox.length > 0 || state.syncedStatus !== state.status;
    const next = pending ? Date.now() : nextTimer(state);

    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }
}

/**
 * The duress PIN raised the alert and the phone was told nothing: it still
 * shows the trip going on (or its own check-in), while the circle sees the
 * alert.
 */
function hiddenDuress(state: JourneyState): boolean {
  return state.status === "alerted" && state.alert?.reason === "duress" && state.shownStatus !== "alerted" && state.shownStatus !== "ended";
}

/**
 * The journey is over as far as the phone knows: ended with the safe code,
 * or with the duress PIN, which keeps it open for the circle. Either way the
 * phone's token, check-ins and SOS answer as for an ended journey.
 */
function endedForPhone(state: JourneyState): boolean {
  return state.status === "ended" || state.shownStatus === "ended";
}

/**
 * Ends the journey for everyone: the circle's links stop, and its location
 * data is deleted (PRD, privacy). Saving to the journal comes with #32.
 */
function closeJourney(state: JourneyState): void {
  state.status = "ended";
  state.shownStatus = "ended";
  state.alert = null;
  state.ladderAt = null;
  state.deadlineAt = null;
  state.closeNoticeAt = null;
  state.closeAt = null;
  state.lastUpdate = null;
  state.route = null;
}

/**
 * The journey's next timer: its deadline, the next check-in call, the
 * alert's climb to the hotline or closing a duress-ended trip, whichever
 * comes first.
 */
function nextTimer(state: JourneyState): number | null {
  const timers = [
    state.deadlineAt,
    state.ladderAt ?? null,
    state.callAt ?? null,
    state.closeNoticeAt ?? null,
    state.closeAt ?? null,
  ].filter((t): t is number => t !== null);

  return timers.length > 0 ? Math.min(...timers) : null;
}

/**
 * True while too many wrong codes were entered too recently. The caller
 * refuses every code then, the safe code and the duress PIN included, so
 * guessing can't stop at the first code that works.
 */
function lockedOut(state: JourneyState, now: number): boolean {
  return state.wrongCodes >= JOURNEY_CODES.wrongTries && now - (state.wrongCodeAt ?? 0) < JOURNEY_CODES.lockMs;
}

function travellerView(state: JourneyState): JourneyView {
  return {
    id: state.id,
    status: state.shownStatus,
    destination: state.destination,
    expectedArrivalAt: state.expectedArrivalAt,
    locale: state.locale,
    startedAt: state.startedAt,
    lastUpdate: state.lastUpdate,
    nextDeadlineAt: state.deadlineAt,
    likelyBatteryDied: likelyBatteryDied(state.lastUpdate),
    checkIn: state.shownStatus === "check_in" ? (state.checkIn ?? null) : null,
  };
}
