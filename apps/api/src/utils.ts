import { formatTime, i18nFor, type Locale } from "@cage/i18n";
import { CIRCLE_LINK, JOURNEY_TOKEN } from "./constants";
import type { DeliveryLogEntry, Message } from "./types";

// --- Encoding ------------------------------------------------------------

const enc = new TextEncoder();
export const toBase64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
export const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

const toBase64Url = (bytes: ArrayBuffer | Uint8Array) =>
  toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

// --- Code hashing --------------------------------------------------------
//
// A four-digit code has only 10,000 values, so a slow hash alone would not
// stop anyone holding a copy of the database. Instead each code is an
// HMAC-SHA256 keyed with a server-side secret (the pepper, a Worker secret
// that never sits in D1) over a per-code random salt. Without the pepper the
// stored values are useless; through the API, guesses are rate limited.
//
// Each hash names the pepper that made it, so the pepper can be rotated: new
// hashes use the current one, and older hashes keep matching while their
// pepper is kept in `CODE_PEPPERS_OLD` (code-peppers.ts, docs/deploy.md).

const SCHEME = "hmac-sha256";

/** The id of the first pepper, and of hashes saved before hashes named one (`hmac-sha256$<salt>$<digest>`). */
export const FIRST_PEPPER_ID = "1";

/** The pepper new hashes use, and every pepper an older hash may name, by id. */
export interface CodePeppers {
  current: { id: string; secret: string };
  byId: ReadonlyMap<string, string>;
}

/** One pepper with the first id: for tests and setups that never rotated. */
export function singlePepper(secret: string): CodePeppers {
  return { current: { id: FIRST_PEPPER_ID, secret }, byId: new Map([[FIRST_PEPPER_ID, secret]]) };
}

async function hmac(pepper: string, salt: Uint8Array, code: string): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey("raw", enc.encode(pepper), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);

  return crypto.subtle.sign("HMAC", key, new Uint8Array([...salt, ...enc.encode(code)]));
}

/** Compares every byte, so the time doesn't depend on where two digests differ. */
function equalDigests(a: ArrayBuffer | Uint8Array, b: Uint8Array): boolean {
  const x = new Uint8Array(a);
  let diff = x.length ^ b.length;

  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ (b[i] ?? 0);

  return diff === 0;
}

/** `hmac-sha256$<pepper id>$<salt>$<digest>`, with the current pepper and a fresh random salt each time. */
export async function hashCode(peppers: CodePeppers, code: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const { id, secret } = peppers.current;

  return `${SCHEME}$${id}$${toBase64(salt)}$${toBase64(await hmac(secret, salt, code))}`;
}

function decodeBase64(s: string | undefined): Uint8Array | null {
  try {
    return s ? fromBase64(s) : null;
  } catch {
    return null;
  }
}

/** The parts of a stored hash. The three-part form predates pepper ids and means the first pepper. */
function parseHash(stored: string | null): { pepperId: string; salt: Uint8Array; digest: Uint8Array } | null {
  const [scheme, ...rest] = (stored ?? "").split("$");

  if (scheme !== SCHEME || rest.length < 2 || rest.length > 3) return null;

  const [pepperId, salt, digest] = rest.length === 2 ? [FIRST_PEPPER_ID, ...rest] : rest;
  const saltBytes = decodeBase64(salt);
  const digestBytes = decodeBase64(digest);

  return pepperId && saltBytes && digestBytes ? { pepperId, salt: saltBytes, digest: digestBytes } : null;
}

/**
 * Same work whether the hash matches or not, is missing or unreadable, or
 * names a pepper that is no longer kept (which never matches).
 */
export async function matchesHash(peppers: CodePeppers, code: string, stored: string | null): Promise<boolean> {
  const parsed = parseHash(stored);
  const pepper = parsed ? peppers.byId.get(parsed.pepperId) : undefined;
  const expected = parsed?.digest ?? new Uint8Array(32);
  const salt = parsed?.salt ?? new Uint8Array(16);
  const actual = await hmac(pepper ?? peppers.current.secret, salt, code);

  return equalDigests(actual, expected) && pepper !== undefined;
}

/** True when two strings are equal, in a time that doesn't depend on where they differ. */
export function sameString(a: string, b: string): boolean {
  return equalDigests(enc.encode(a), enc.encode(b));
}

// --- Journey tokens and circle links --------------------------------------
//
// Both are random, not signed blobs: only their SHA-256 is stored (journey
// tokens in the journey's Durable Object, circle links in D1) and checked
// against the journey's state on every use, so they die the moment the
// journey ends, with no revocation list and no extra secret.

/** A fresh journey token, e.g. `jt_3q2-...`. */
export function newJourneyToken(): string {
  return JOURNEY_TOKEN.prefix + toBase64Url(crypto.getRandomValues(new Uint8Array(JOURNEY_TOKEN.bytes)));
}

/** A fresh circle link token: short enough for an SMS, 128 bits so it can't be guessed. */
export function newCircleLinkToken(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(CIRCLE_LINK.bytes)));
}

/** What is stored in place of a journey token or a circle link token. */
export async function hashToken(token: string): Promise<string> {
  return toBase64(await crypto.subtle.digest("SHA-256", enc.encode(token)));
}

/**
 * How the circle sees the traveller's name: the name they set, else their
 * number in the local form (+84912345678 becomes 0912 345 678).
 */
export function displayName(name: string, phoneNumber: string): string {
  if (name.trim()) return name.trim();

  if (!phoneNumber.startsWith("+84")) return phoneNumber;
  const local = `0${phoneNumber.slice(3)}`;

  return `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}`.trim();
}

// --- Messages ------------------------------------------------------------

/** The SMS text of a message. A code message never names Cage, so it reads like any verification message. */
export function messageText(message: Message, locale: Locale): string {
  const { t } = i18nFor(locale);

  switch (message.kind) {
    case "code":
      return t("messages.code", { code: message.code });
    case "journey_started":
      return t("messages.journeyStarted", {
        name: message.name,
        destination: message.destination,
        time: formatTime(message.arriveAt, locale),
        url: message.url,
      });
    case "alert":
      if (message.reason === "lost_contact" && message.likelyBatteryDied) {
        return t("messages.lostContactBattery", { name: message.name, url: message.url });
      }

      return t(`messages.alert.${message.reason}`, { name: message.name, url: message.url });
    case "safe_now":
      return t("messages.safeNow", { name: message.name });
    case "back_online":
      return t("messages.backOnline", { name: message.name, url: message.url });
    case "codes_reset":
      return t("messages.codesReset", { name: message.name });
    case "closing_soon":
      return t("messages.closingSoon", { name: message.name, hours: message.hours, url: message.url });
  }
}

/** Zalo wants a Vietnamese number without the plus: +84912345678 becomes 84912345678. */
export function zaloPhone(e164: string): string | null {
  return e164.startsWith("+84") ? e164.slice(1) : null;
}

/** Writes one delivery line to the Worker logs (Workers Logs keeps them). */
export function logDelivery(entry: DeliveryLogEntry): void {
  console.warn(JSON.stringify(entry));
}

/** "0912 ••• 678": enough to recognise a number on a screen others can see. */
export function maskPhone(e164: string): string {
  const local = displayName("", e164).replace(/\s/g, "");

  return local.length < 7 ? local : `${local.slice(0, 4)} ••• ${local.slice(-3)}`;
}
