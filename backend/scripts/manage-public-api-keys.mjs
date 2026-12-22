import { randomBytes, createHash } from "node:crypto";
import pg from "pg";

const { Pool } = pg;

function usage(exitCode = 0) {
  console.log(`Usage:
  node scripts/manage-public-api-keys.mjs issue --name <name>
  node scripts/manage-public-api-keys.mjs revoke --key <key>
  node scripts/manage-public-api-keys.mjs revoke --name <name>

DATABASE_URL must be set.`);
  process.exit(exitCode);
}

function argumentsByName(args) {
  const values = new Map();
  for (let i = 0; i < args.length; i += 1) {
    if (!args[i].startsWith("--")) continue;
    const name = args[i].slice(2);
    const value = args[i + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for --${name}`);
    }
    values.set(name, value);
    i += 1;
  }
  return values;
}

function hashKey(key) {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

const [command, ...rest] = process.argv.slice(2);
if (!command || !["issue", "revoke"].includes(command)) usage(1);

let args;
try {
  args = argumentsByName(rest);
} catch (error) {
  console.error(error.message);
  usage(1);
}

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL must be set");
  process.exit(1);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

try {
  if (command === "issue") {
    const name = args.get("name");
    if (!name) {
      console.error("--name is required");
      usage(1);
    }
    const key = `ipk_${randomBytes(32).toString("base64url")}`;
    await pool.query(
      "INSERT INTO public_api_keys (key_hash, name) VALUES ($1, $2)",
      [hashKey(key), name],
    );
    console.log(JSON.stringify({ name, key }));
  } else {
    const key = args.get("key");
    const name = args.get("name");
    if (!key && !name) {
      console.error("One of --key or --name is required");
      usage(1);
    }

    const result = key
      ? await pool.query(
          "UPDATE public_api_keys SET revoked_at = COALESCE(revoked_at, now()) WHERE key_hash = $1",
          [hashKey(key)],
        )
      : await pool.query(
          "UPDATE public_api_keys SET revoked_at = COALESCE(revoked_at, now()) WHERE name = $1 AND revoked_at IS NULL",
          [name],
        );
    console.log(JSON.stringify({ revoked: result.rowCount ?? 0 }));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await pool.end();
}
