import "server-only";
import { readFile, stat } from "node:fs/promises";
import type { NextRequest } from "next/server";
import { OWNER_SESSION_COOKIE, readOwnerToken, verifyOwnerSession } from "@/lib/owner-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Optional local artwork. Never bundle or expose private local assets in the public repo. */
export async function GET(req: NextRequest) {
  const ownerToken = readOwnerToken(process.env);
  if (!ownerToken) return new Response("owner auth not configured", { status: 503, headers: {"cache-control":"no-store"} });
  if (!await verifyOwnerSession({cookieValue:req.cookies.get(OWNER_SESSION_COOKIE)?.value ?? null,ownerToken})) {
    return new Response("unauthorized",{status:401,headers:{"cache-control":"no-store"}});
  }
  const path = process.env.MC_PIXEL_OFFICE_ART || "/opt/menuboard-mc-v2/runtime/pixel-office.webp";
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size < 16 || info.size > 2_000_000) throw new Error("invalid art");
    const bytes = await readFile(path);
    if (bytes.toString("ascii",0,4)!=="RIFF" || bytes.toString("ascii",8,12)!=="WEBP") throw new Error("invalid format");
    return new Response(new Uint8Array(bytes), {headers:{"content-type":"image/webp","cache-control":"private, max-age=3600","x-content-type-options":"nosniff"}});
  } catch {
    return new Response("local art not configured",{status:404,headers:{"cache-control":"no-store"}});
  }
}
