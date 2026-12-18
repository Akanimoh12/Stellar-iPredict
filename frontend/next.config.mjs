import { createRequire } from "module";
import { assertNoPublicSecrets } from "./src/config/public-env-guard.mjs";
const require = createRequire(import.meta.url);
const withBundleAnalyzer = require("@next/bundle-analyzer")({
  enabled: process.env.ANALYZE === "true",
});

// Fail fast if a NEXT_PUBLIC_ variable would ship a secret (e.g. a sponsor
// secret key) into the client bundle. See src/config/public-env-guard.mjs.
assertNoPublicSecrets(process.env);

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "ipredict-stellar.vercel.app" },
      { protocol: "https", hostname: "images.unsplash.com" },
      { protocol: "https", hostname: "coin-images.coingecko.com" },
      { protocol: "https", hostname: "assets.coingecko.com" },
      { protocol: "https", hostname: "cryptologos.cc" },
      { protocol: "https", hostname: "s2.coinmarketcap.com" },
      { protocol: "https", hostname: "i.ibb.co" },
      { protocol: "https", hostname: "raw.githubusercontent.com" },
      { protocol: "https", hostname: "avatars.githubusercontent.com" },
      { protocol: "https", hostname: "www.drips.network" },
    ],
  },
  webpack: (config, { isServer }) => {
    if (!isServer) {
      // Buffer polyfill for Stellar SDK compatibility
      config.resolve.fallback = {
        ...config.resolve.fallback,
        buffer: require.resolve("buffer/"),
      };
      const webpack = require("webpack");
      config.plugins.push(
        new webpack.ProvidePlugin({
          Buffer: ["buffer", "Buffer"],
        })
      );
    }
    return config;
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: buildSecurityHeaders(),
      },
    ];
  },
};

function originFromUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return url.origin;
    }
  } catch {
    // Ignore malformed env values instead of emitting an invalid CSP source.
  }
  return null;
}

function buildSecurityHeaders() {
  const isDev = process.env.NODE_ENV !== "production";
  const isTestnet = process.env.NEXT_PUBLIC_NETWORK === "testnet";

  const sorobanRpc =
    process.env.NEXT_PUBLIC_SOROBAN_RPC_URL ||
    (isTestnet
      ? "https://soroban-testnet.stellar.org"
      : "https://mainnet.sorobanrpc.com");
  const horizon =
    process.env.NEXT_PUBLIC_HORIZON_URL ||
    (isTestnet
      ? "https://horizon-testnet.stellar.org"
      : "https://horizon.stellar.org");
  const friendbot =
    process.env.NEXT_PUBLIC_FRIENDBOT_URL ||
    (isTestnet ? "https://friendbot.stellar.org" : "");
  const api = process.env.NEXT_PUBLIC_API_URL || "";

  const connectSources = new Set(["'self'"]);
  for (const value of [sorobanRpc, horizon, friendbot, api]) {
    const origin = originFromUrl(value);
    if (origin) connectSources.add(origin);
  }
  // Next.js dev mode uses a websocket for HMR.
  if (isDev) connectSources.add("ws:");

  const scriptSources = ["'self'", "'unsafe-inline'"];
  if (isDev) scriptSources.push("'unsafe-eval'");

  const csp = [
    "default-src 'self'",
    `script-src ${scriptSources.join(" ")}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https://fonts.gstatic.com",
    `connect-src ${[...connectSources].join(" ")}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    // Albedo's implicit-session flow renders a hidden iframe from albedo.link;
    // its interactive flow and xBull use window.open popups instead.
    "frame-src 'self' https://albedo.link",
    "frame-ancestors 'none'",
  ].join("; ");

  return [
    { key: "Content-Security-Policy", value: csp },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    {
      key: "Permissions-Policy",
      value:
        "camera=(), microphone=(), geolocation=(), payment=(), usb=(), display-capture=()",
    },
  ];
}

export default withBundleAnalyzer(nextConfig);
