"use client";

/**
 * LiveStreamProvider — single shared SSE connection for the dashboard.
 *
 * Owns the EventSource and exposes:
 *   - agents: latest list (patched by agent_added / agent_updated / agent_removed)
 *   - events: rolling buffer (patched by event_added)
 *   - snapshots: the stored collector observations (polled read-only)
 *   - live agent states + activity derived from those observations
 *   - connection: 'connecting' | 'open' | 'closed'
 *   - lastMessageAt: wall-clock ms of the most recent SSE message
 *
 * Used by:
 *   - HeroStrip, SummarySection, AgentsSection on the overview page
 *   - LiveAgentHero, LiveActivityFeed on the per-agent page
 *
 * The provider mounts ONE EventSource per page, regardless of how many
 * consumers read from it. The previous design had LiveActivityFeed open
 * its own connection — that left the cards and summary tiles stale.
 *
 * Snapshots
 * ---------
 * V2 has no event stream for host observations: the collector writes one
 * row per poll and the dashboard reads those rows. The provider therefore
 * also polls the snapshot read route (read-only, same allowlist as every
 * other dashboard read) and derives the live picture from it. The SSE
 * `snapshot_updated` message triggers an immediate refresh so the page
 * follows the collector without waiting for the next poll tick.
 *
 * SSR-safe: provider renders its children immediately with the initial
 * server-fetched data, then the SSE connection opens in an effect.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { Agent, Event, SnapshotRecord, SseMessage } from "@openclaw-mc/shared";
import { apiProxyPrefix } from "@/lib/api-client";
import {
  deriveActivityEntries,
  deriveLiveAgentStates,
  latestSnapshotByAgent,
  type ActivityEntry,
  type LiveAgentState,
} from "@/lib/live-state";

const MAX_EVENTS = 500;
const SNAPSHOT_LIMIT = 120;
const AGENT_SNAPSHOT_LIMIT = 60;
const SNAPSHOT_POLL_MS = 30_000;

export type ConnectionState = "connecting" | "open" | "closed";

export interface LiveStreamState {
  agents: Agent[];
  events: Event[];
  snapshots: SnapshotRecord[];
  /** True when the last snapshot read failed; shown, never hidden. */
  snapshotError: boolean;
  /** Wall clock used to age snapshots; null until the client takes over. */
  now: number | null;
  connection: ConnectionState;
  lastMessageAt: number | null;
}

const LiveStreamContext = createContext<LiveStreamState | null>(null);

interface ProviderProps {
  initialAgents: Agent[];
  initialEvents: Event[];
  /** Newest stored observations, server-fetched for the first paint. */
  initialSnapshots?: SnapshotRecord[];
  /** Restrict the snapshot poll to one agent (per-agent page). */
  snapshotAgentId?: string;
  /**
   * Wall clock captured on the server for the first paint.
   *
   * Without it the server render measures snapshot ages against a null
   * clock (age 0, so every agent looks fresh) while the client measures
   * them against the real clock - the same agent would render as Idle
   * on the server and Stale in the browser, which is a hydration
   * mismatch and a lie in the HTML that ships first.
   */
  initialNow?: number;
  streamUrl: string;
  children: React.ReactNode;
}

export function LiveStreamProvider({
  initialAgents,
  initialEvents,
  initialSnapshots = [],
  snapshotAgentId,
  initialNow,
  streamUrl,
  children,
}: ProviderProps) {
  const [agents, setAgents] = useState<Map<string, Agent>>(
    () => new Map(initialAgents.map((a) => [a.id, a])),
  );
  const [events, setEvents] = useState<Event[]>(() =>
    initialEvents.slice(0, MAX_EVENTS),
  );
  const [snapshots, setSnapshots] = useState<SnapshotRecord[]>(initialSnapshots);
  const [snapshotError, setSnapshotError] = useState(false);
  const [now, setNow] = useState<number | null>(initialNow ?? null);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [lastMessageAt, setLastMessageAt] = useState<number | null>(null);

  // Snapshot polling — one poller for the whole page.
  const refreshSnapshots = useCallback(async () => {
    const prefix = apiProxyPrefix();
    const path = snapshotAgentId
      ? `${prefix}/${encodeURIComponent(snapshotAgentId)}/snapshots?limit=${AGENT_SNAPSHOT_LIMIT}`
      : `${prefix}/snapshots?limit=${SNAPSHOT_LIMIT}`;
    try {
      const response = await fetch(path, { cache: "no-store" });
      if (!response.ok) throw new Error("unavailable");
      const body = (await response.json()) as { snapshots: SnapshotRecord[] };
      setSnapshots(Array.isArray(body.snapshots) ? body.snapshots : []);
      setSnapshotError(false);
      setNow(Date.now());
    } catch {
      setSnapshotError(true);
    }
  }, [snapshotAgentId]);

  useEffect(() => {
    setNow(Date.now());
    void refreshSnapshots();
    const onSnapshot = () => {
      void refreshSnapshots();
    };
    window.addEventListener("mc:snapshot", onSnapshot);
    const timer = window.setInterval(() => {
      setNow(Date.now());
      void refreshSnapshots();
    }, SNAPSHOT_POLL_MS);
    return () => {
      window.removeEventListener("mc:snapshot", onSnapshot);
      window.clearInterval(timer);
    };
  }, [refreshSnapshots]);

  // SSE — exponential backoff reconnect (capped at 30s).
  useEffect(() => {
    let es: EventSource | null = null;
    let retryMs = 1_000;
    let cancelled = false;

    function open() {
      if (cancelled) return;
      es = new EventSource(streamUrl);
      setConnection("connecting");
      es.addEventListener("hello", () => setConnection("open"));
      es.addEventListener("open", () => setConnection("open"));
      for (const evt of [
        "event_added",
        "agent_added",
        "agent_updated",
        "agent_removed",
        "snapshot_updated",
      ] as const) {
        es.addEventListener(evt, (ev) => {
          try {
            const msg = JSON.parse((ev as MessageEvent).data) as SseMessage;
            setLastMessageAt(Date.now());
            handleMessage(msg);
          } catch {
            /* ignore malformed messages */
          }
        });
      }
      es.addEventListener("error", () => {
        es?.close();
        es = null;
        setConnection("closed");
        const wait = Math.min(retryMs, 30_000);
        retryMs = Math.min(retryMs * 2, 30_000);
        setTimeout(() => {
          if (!cancelled) open();
        }, wait);
      });
    }

    function handleMessage(msg: SseMessage) {
      if (msg.type === "snapshot_updated") {
        // A new observation landed upstream: re-read the stored snapshots
        // (the rows are the source of truth) and re-derive the live state.
        if (typeof window !== "undefined") {
          window.dispatchEvent(new Event("mc:snapshot"));
        }
      } else if (msg.type === "event_added") {
        setEvents((prev) => [msg.event, ...prev].slice(0, MAX_EVENTS));
      } else if (msg.type === "agent_added" || msg.type === "agent_updated") {
        setAgents((prev) => {
          const next = new Map(prev);
          next.set(msg.agent.id, msg.agent);
          return next;
        });
      } else if (msg.type === "agent_removed") {
        setAgents((prev) => {
          const next = new Map(prev);
          next.delete(msg.agentId);
          return next;
        });
      }
    }

    open();
    return () => {
      cancelled = true;
      es?.close();
    };
  }, [streamUrl]);

  const value = useMemo<LiveStreamState>(
    () => ({
      agents: Array.from(agents.values()),
      events,
      snapshots,
      snapshotError,
      now,
      connection,
      lastMessageAt,
    }),
    [agents, events, snapshots, snapshotError, now, connection, lastMessageAt],
  );

  return (
    <LiveStreamContext.Provider value={value}>
      {children}
    </LiveStreamContext.Provider>
  );
}

export function useLiveStream(): LiveStreamState {
  const ctx = useContext(LiveStreamContext);
  if (!ctx) {
    throw new Error(
      "useLiveStream must be used within a <LiveStreamProvider>",
    );
  }
  return ctx;
}

export function useAgents(): Agent[] {
  return useLiveStream().agents;
}

export function useEvents(): Event[] {
  return useLiveStream().events;
}

export function useConnection(): ConnectionState {
  return useLiveStream().connection;
}

export function useAgent(id: string): Agent | undefined {
  const { agents } = useLiveStream();
  return useMemo(() => agents.find((a) => a.id === id), [agents, id]);
}

/** The stored observations the page knows about. */
export function useSnapshots(): SnapshotRecord[] {
  return useLiveStream().snapshots;
}

/** True when the last snapshot read failed — surfaced, never hidden. */
export function useSnapshotError(): boolean {
  return useLiveStream().snapshotError;
}

/** Wall clock used to age observations; null before the client takes over. */
export function useNow(): number | null {
  return useLiveStream().now;
}

/** Newest stored observation per agent. */
export function useLatestSnapshots(): Map<string, SnapshotRecord> {
  const snapshots = useSnapshots();
  return useMemo(() => latestSnapshotByAgent(snapshots), [snapshots]);
}

/** Live state per agent, derived from the stored observations. */
export function useLiveAgentStates(): Map<string, LiveAgentState> {
  const snapshots = useSnapshots();
  const now = useNow();
  return useMemo(
    () => deriveLiveAgentStates(snapshots, now),
    [snapshots, now],
  );
}

/** Live state for one agent, derived from the stored observations. */
export function useLiveAgentState(agentId: string): LiveAgentState | undefined {
  const states = useLiveAgentStates();
  return states.get(agentId);
}

/** Real activity derived from consecutive stored observations. */
export function useSnapshotActivity(limit = 40): ActivityEntry[] {
  const snapshots = useSnapshots();
  return useMemo(() => deriveActivityEntries(snapshots, limit), [snapshots, limit]);
}
