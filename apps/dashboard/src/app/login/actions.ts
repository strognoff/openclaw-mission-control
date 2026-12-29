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

export async function loginOwnerAction(formData: FormData): Promise<void> {
  const base = dashboardBasePath();
  const ownerToken = readOwnerToken(process.env);
  if (!ownerToken) {
    redirect(base + "/login?error=not_configured");
  }

  const supplied = String(formData.get("token") ?? "").trim();
  if (!supplied || !safeEqual(supplied, ownerToken)) {
    redirect(base + "/login?error=invalid");
  }

  const value = await createOwnerSession({ ownerToken });
  (await cookies()).set(
    OWNER_SESSION_COOKIE,
    value,
    ownerCookieOptions({ basePath: base })
  );
  redirect(base + "/");
}

export async function logoutOwnerAction(): Promise<void> {
  const base = dashboardBasePath();
  (await cookies()).delete({
    name: OWNER_SESSION_COOKIE,
    path: base,
  });
  redirect(base + "/login");
}
