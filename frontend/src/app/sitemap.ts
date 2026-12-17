import type { MetadataRoute } from "next";
import { SITE_URL } from "@/config/site";

/** Public, wallet-independent pages. */
const ROUTES = ["/", "/markets", "/leaderboard"];

export default function sitemap(): MetadataRoute.Sitemap {
  return ROUTES.map((path) => ({ url: new URL(path, SITE_URL).href }));
}
