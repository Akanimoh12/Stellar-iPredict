import { createHash } from "node:crypto";
import type { Pool } from "pg";

export function hashPublicApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** Look up an active public API key directly; revocations therefore take effect immediately. */
export async function isActivePublicApiKey(pool: Pool, key: string): Promise<boolean> {
  if (!key || key.trim().length === 0) return false;

  const keyHash = hashPublicApiKey(key);
  const result = await pool.query(
    "SELECT 1 FROM public_api_keys WHERE key_hash = $1 AND revoked_at IS NULL LIMIT 1",
    [keyHash],
  );
  return result.rowCount !== null && result.rowCount > 0;
}
