import { bench, describe } from "vitest";
import fastJson from "fast-json-stringify";
import { marketsListResponseSchema } from "./markets.js";

const markets = Array.from({ length: 100 }, (_, index) => ({
  id: index + 1,
  question: `Market ${index + 1}`,
  image_url: null,
  category: "Crypto",
  end_time: "2027-01-01T00:00:00.000Z",
  total_yes: "100",
  total_no: "50",
  resolved: false,
  outcome: null,
  cancelled: false,
  creator: "G".padEnd(56, "A"),
  bet_count: index,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
}));

const payload = { markets, total: markets.length, page: 1, limit: 100 };
const schemaSerializer = fastJson(marketsListResponseSchema);

describe("markets list serialisation", () => {
  bench("JSON.stringify (generic)", () => {
    JSON.stringify(payload);
  });

  bench("Fast JSON schema (route response)", () => {
    schemaSerializer(payload);
  });
});
