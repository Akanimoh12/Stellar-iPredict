// ── Internationalisation ──────────────────────────────────────────────────────
//
// To add a language: create `messages/<tag>.ts` typed as `Messages`, register it
// in `catalogs`, and build with NEXT_PUBLIC_LOCALE=<tag>. The type check fails
// if a catalog is missing a key. The locale is fixed at build time, so server
// and client render identical text and numbers.

import { en, type Messages } from "./messages/en";

const catalogs: Record<string, Messages> = { en };

const requested = process.env.NEXT_PUBLIC_LOCALE ?? "";

/** BCP 47 tag of the active catalog; also drives Intl formatting. */
export const locale = Object.hasOwn(catalogs, requested) ? requested : "en";

export const t: Messages = catalogs[locale];
