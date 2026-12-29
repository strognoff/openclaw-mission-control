/**
 * Owner login.
 *
 * This page renders no operational data at all — it is the only route that
 * is reachable without a session. The form posts the owner token to a server
 * action, which exchanges it for a signed session cookie.
 */

import { dashboardBasePath } from "@/lib/owner-session";
import { loginOwnerAction } from "./actions";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const ERROR_MESSAGES: Record<string, string> = {
  invalid: "That owner token was not accepted.",
  not_configured:
    "Owner authentication is not configured on this server (MC_OWNER_TOKEN is unset).",
  expired: "That session expired. Sign in again.",
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const reason = (await searchParams)?.error ?? "";
  const message = ERROR_MESSAGES[reason];

  return (
    <div className="mx-auto max-w-md space-y-6 py-10">
      <header className="space-y-2 text-center">
        <h2 className="text-lg font-semibold tracking-tight text-ink-100">
          Owner sign-in
        </h2>
        <p className="text-sm text-ink-400">
          Mission Control is restricted to the owner. Enter the owner token to
          continue.
        </p>
      </header>

      <form action={loginOwnerAction} className="mc-card space-y-4 p-6">
        <div className="space-y-2">
          <label
            htmlFor="mc-owner-token"
            className="block text-sm font-medium text-ink-300"
          >
            Owner token
          </label>
          <input
            id="mc-owner-token"
            name="token"
            type="password"
            autoComplete="current-password"
            required
            spellCheck={false}
            className="mc-input w-full"
          />
        </div>

        {message ? (
          <p role="alert" className="text-xs text-rose-300">
            {message}
          </p>
        ) : null}

        <button type="submit" className="mc-button-primary w-full">
          Sign in
        </button>
      </form>

      <p className="text-center text-xs text-ink-500">
        Served at {dashboardBasePath()} · loopback only
      </p>
    </div>
  );
}
