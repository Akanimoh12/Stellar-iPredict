import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "@/server";
import { DOCS_ROUTE } from "@/api/openapi";
import { createFakePool } from "../test/fakePool.js";

const snapshotPath = fileURLToPath(new URL("../../openapi.snapshot.json", import.meta.url));

describe("committed OpenAPI snapshot", () => {
  it("matches the spec generated from registered route schemas", async () => {
    const server: FastifyInstance = buildServer({ corsOrigins: [], pool: createFakePool() });

    try {
      const response = await server.inject({ method: "GET", url: DOCS_ROUTE });
      expect(response.statusCode).toBe(200);

      const generated = `${JSON.stringify(response.json(), null, 2)}\n`;
      if (process.env.UPDATE_OPENAPI_SNAPSHOT === "1") {
        writeFileSync(snapshotPath, generated);
        return;
      }

      expect(generated).toBe(readFileSync(snapshotPath, "utf8"));
    } finally {
      await server.close();
    }
  });
});
