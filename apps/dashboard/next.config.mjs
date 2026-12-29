import { fileURLToPath } from "node:url";
/** @type {import('next').NextConfig} */

// The dashboard is reverse-proxied under /agents/ on menuboard.online.
// We use `basePath` so the dev server and prod build both know about it.
const basePath = process.env.MC_DASHBOARD_BASE_PATH || "/agents";

const nextConfig = {
  reactStrictMode: true,
  experimental: {
    // Avoid bundling the shared package — let Next.js resolve it via Node.
    externalDir: true,
  },
  basePath,
  output: "standalone",
  outputFileTracingRoot: fileURLToPath(new URL("../../", import.meta.url)),
  env: {
    // Same-origin prefix of the server-side API proxy. It is a PATH, not a
    // credential — the admin key stays server-side and is never inlined.
    // Derived from basePath so the browser and the proxy always agree.
    NEXT_PUBLIC_MC_API_PROXY:
      process.env.NEXT_PUBLIC_MC_API_PROXY || `${basePath}/api/v1/agents`,
  },
};

export default nextConfig;