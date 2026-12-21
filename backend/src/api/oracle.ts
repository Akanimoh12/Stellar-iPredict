/**
 * Oracle API module.
 *
 * Split by route group (#875). The public surface is unchanged: import from
 * this file exactly as before. Implementation lives in:
 *   - oracle-auth.ts      credential checks, auth-failure reporting
 *   - oracle-signature.ts canonical message + signature verify/sign
 *   - oracle-submit.ts    submission routes (v1 + legacy)
 */
export type { OracleAuthFailureCarrier } from "./oracle-auth.js";
export {
  detectAuthScheme,
  reportOracleAuthFailure,
  compareSecretValues,
  extractApiKeyToken,
  authenticateOracleRequest,
  assertCredentialMayActFor,
} from "./oracle-auth.js";

export type { OracleVerificationInput } from "./oracle-signature.js";
export {
  buildCanonicalOracleMessage,
  outcomeSchema,
  verifyOracleSubmissionSignature,
  signOracleMessage,
} from "./oracle-signature.js";

export {
  ORACLE_SUBMIT_PATH,
  LEGACY_ORACLE_SUBMIT_PATH,
  oracleRoutes,
  registerOracleRoutes,
} from "./oracle-submit.js";