// ── Public env secret guard (issue #806) ─────────────────────────────────────
//
// Next.js inlines every `NEXT_PUBLIC_*` variable into the client JavaScript
// bundle, so anything set in one is readable by every visitor in devtools.
// Fee sponsorship used to read `NEXT_PUBLIC_SPONSOR_SECRET_KEY` in the
// browser; signing now happens server-side in `src/app/api/fee-bump/route.ts`
// with `SPONSOR_SECRET_KEY`. This guard keeps a secret from being shipped
// again by mistake — e.g. a stale `NEXT_PUBLIC_SPONSOR_SECRET_KEY` left in a
// Vercel preview environment — by failing `next build` / `next dev` when one
// is present.
//
// Plain ESM with no dependencies so `next.config.mjs` can import it directly.

/** Public variable names that only ever held a secret. Always rejected when set. */
export const FORBIDDEN_PUBLIC_ENV_VARS = ["NEXT_PUBLIC_SPONSOR_SECRET_KEY"];

/** Name fragments that mark a variable as secret material. */
const SECRET_NAME_PATTERN = /(SECRET|PRIVATE_KEY|SEED|MNEMONIC|PASSWORD)/;

/** A Stellar secret seed: StrKey "S" + 55 base32 characters. */
const STELLAR_SECRET_SEED_PATTERN = /\bS[A-Z2-7]{55}\b/;

/**
 * Return a description of every `NEXT_PUBLIC_*` variable in `env` that would
 * leak a secret into the browser bundle. Empty values are ignored, so an
 * unset-but-declared variable does not block the build.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
export function findExposedSecrets(env) {
  const problems = [];
  for (const [name, rawValue] of Object.entries(env)) {
    if (!name.startsWith("NEXT_PUBLIC_")) continue;
    const value = (rawValue ?? "").trim();
    if (!value) continue;

    if (FORBIDDEN_PUBLIC_ENV_VARS.includes(name)) {
      problems.push(
        `${name} is no longer supported: rename it to SPONSOR_SECRET_KEY (server-side only, read by /api/fee-bump).`,
      );
    } else if (SECRET_NAME_PATTERN.test(name)) {
      problems.push(`${name} looks like a secret but NEXT_PUBLIC_ variables are shipped to every visitor.`);
    } else if (STELLAR_SECRET_SEED_PATTERN.test(value)) {
      problems.push(`${name} contains a Stellar secret seed (S...), which would be shipped to every visitor.`);
    }
  }
  return problems;
}

/**
 * Throw when `env` exposes a secret through a `NEXT_PUBLIC_*` variable.
 *
 * @param {Record<string, string | undefined>} [env]
 */
export function assertNoPublicSecrets(env = process.env) {
  const problems = findExposedSecrets(env);
  if (problems.length > 0) {
    throw new Error(
      [
        "Refusing to build: secret material would be inlined into the browser bundle.",
        ...problems.map((p) => `  - ${p}`),
        "Remove these variables (or drop the NEXT_PUBLIC_ prefix and read them in a server route).",
      ].join("\n"),
    );
  }
}
