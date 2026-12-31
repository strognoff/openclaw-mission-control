/**
 * Mission Control — main overview page.
 *
 * Server component: fetches initial data, then hands off to
 * <LiveStreamProvider> which owns the SSE connection and feeds
 * the client-side sections (HeroStrip, SummarySection, etc.)
 * so the cards and tiles update without a page reload.
 */

import { redirect } from "next/navigation";
import { listAgents, listRecentEvents, listSnapshots } from "@/lib/api.server";
import { liveStreamUrl } from "@/lib/api.server";
import { readOwnerSession } from "@/lib/owner-session";
import { LiveStreamProvider } from "@/components/LiveStreamProvider";
import { SnapshotPanel } from "@/components/SnapshotPanel";
import { SectionNav } from "@/components/SectionNav";
import { DASHBOARD_SECTIONS } from "@/lib/dashboard-sections";
import {
  AgentsSection,
  LiveActivitySection,
} from "@/components/OverviewClient";

export const revalidate = 0;
export const dynamic = "force-dynamic";

export default async function OverviewPage() {
  // Defence in depth: the middleware already redirects unauthenticated
  // page requests, but no agent data is fetched before the owner check.
  if (!(await readOwnerSession())) {
    redirect("/login");
  }

  const [agents, recent, snapshots] = await Promise.all([
    listAgents().catch(() => []),
    listRecentEvents(120).catch(() => ({ events: [] })),
    listSnapshots(120).catch(() => []),
  ]);

  return (
    <LiveStreamProvider
      initialAgents={agents}
      initialEvents={recent.events}
      initialSnapshots={snapshots}
      initialNow={Date.now()}
      streamUrl={liveStreamUrl()}
    >
      <>
        {/*
          The navigation bar sits above the content, not beside it, so the
          Kanban board keeps the full width of the window. It links to the
          sections that are on this page already — it adds no route and
          asks for no data.
        */}
        <SectionNav sections={DASHBOARD_SECTIONS} />
        <div className="mt-6 space-y-10">
          <SnapshotPanel />
          <details id="mc-agents" className="mc-card p-5" data-testid="agent-office-panel"><summary className="cursor-pointer text-sm font-medium text-ink-300">Agent office & detail view</summary><div className="mt-5"><AgentsSection /></div></details>
          <LiveActivitySection />
        </div>
      </>
    </LiveStreamProvider>
  );
}
