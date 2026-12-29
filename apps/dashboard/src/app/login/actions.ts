/**
 * Owner login / logout server actions.
 *
 * The owner token is exchanged for a signed, HttpOnly session cookie. The
 * raw token is never stored, never written to a cookie and never logged.
 *
 * Errors are reported by redirecting back to the login page with a reason
 * code, so the form works without any client-side JavaScript.
 */

"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  OWNER_SESSION_COOKIE,
  createOwnerSession,
  ownerCookieOptions,
  readOwnerToken,
  safeEqual,
} from "@/lib/owner-auth";
import { dashboardBasePath } from "@/lib/owner-session";
import { dashboardRoute } from "@/lib/dashboard-paths";

export async function loginOwnerAction(formData: FormData): Promise<void> {
  const base = dashboardBasePath();
  // Redirect targets are basePath-RELATIVE app routes. Next.js applies the
  // base path to redirect() exactly once (server action forward + client
  // router); prefixing the base path here applies it twice and lands on
  // "/agents/agents/". See lib/dashboard-paths.ts.
  const ownerToken = readOwnerToken(process.env);
  if (!ownerToken) {
    redirect(dashboardRoute("/login?error=not_configured", base));
  }

  const supplied = String(formData.get("token") ?? "").trim();
  if (!supplied || !safeEqual(supplied, ownerToken)) {
    redirect(dashboardRoute("/login?error=invalid", base));
  }

  const value = await createOwnerSession({ ownerToken });
  (await cookies()).set(
    OWNER_SESSION_COOKIE,
    value,
    ownerCookieOptions({ basePath: base })
  );
  redirect(dashboardRoute("/", base));
}

export async function logoutOwnerAction(): Promise<void> {
  const base = dashboardBasePath();
  (await cookies()).delete({
    name: OWNER_SESSION_COOKIE,
    path: base,
  });
  redirect(dashboardRoute("/login", base));
}
