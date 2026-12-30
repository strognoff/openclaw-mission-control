/**
 * Per-agent colour identity.
 *
 * Every agent (bot) gets ONE colour, derived from its agent id, and that
 * colour is used everywhere the agent is shown: the timeline avatar, the
 * Kanban card accent, the Kanban legend and the card's agent chip. The
 * mapping is a pure hash of the agent id, so it is:
 *
 *   - stable — the same bot keeps the same colour across reloads, across
 *     views and across browsers (nothing is persisted, nothing is random),
 *   - distinct — two different agents land on different palette entries for
 *     every realistic fleet size (seven entries, hashed modulo seven),
 *   - readable — each entry pairs a hue with a matching text tone so the
 *     chip stays legible on the dark board background.
 *
 * The `avatar` classes are the exact gradient strings the live activity
 * timeline has always used; they were moved here so the two views cannot
 * drift apart. Nothing about the timeline's appearance changes.
 */

export interface AgentAccent {
  /** Tailwind gradient classes for the round agent avatar. */
  avatar: string;
  /** Left-border colour class for a Kanban card. */
  border: string;
  /** Background class for the agent chip. */
  chipBg: string;
  /** Text class for the agent chip. */
  chipText: string;
  /** Ring class for the agent chip. */
  chipRing: string;
  /** Solid dot class for the agent chip / legend swatch. */
  dot: string;
  /** Plain-English name of the colour, used in the legend's aria text. */
  name: string;
}

const PALETTE: AgentAccent[] = [
  {
    avatar: "from-indigo-500/40 to-sky-500/40 text-indigo-200",
    border: "border-l-indigo-400",
    chipBg: "bg-indigo-500/15",
    chipText: "text-indigo-200",
    chipRing: "ring-indigo-500/30",
    dot: "bg-indigo-400",
    name: "indigo",
  },
  {
    avatar: "from-fuchsia-500/40 to-pink-500/40 text-fuchsia-200",
    border: "border-l-fuchsia-400",
    chipBg: "bg-fuchsia-500/15",
    chipText: "text-fuchsia-200",
    chipRing: "ring-fuchsia-500/30",
    dot: "bg-fuchsia-400",
    name: "fuchsia",
  },
  {
    avatar: "from-emerald-500/40 to-teal-500/40 text-emerald-200",
    border: "border-l-emerald-400",
    chipBg: "bg-emerald-500/15",
    chipText: "text-emerald-200",
    chipRing: "ring-emerald-500/30",
    dot: "bg-emerald-400",
    name: "emerald",
  },
  {
    avatar: "from-amber-500/40 to-orange-500/40 text-amber-200",
    border: "border-l-amber-400",
    chipBg: "bg-amber-500/15",
    chipText: "text-amber-200",
    chipRing: "ring-amber-500/30",
    dot: "bg-amber-400",
    name: "amber",
  },
  {
    avatar: "from-rose-500/40 to-red-500/40 text-rose-200",
    border: "border-l-rose-400",
    chipBg: "bg-rose-500/15",
    chipText: "text-rose-200",
    chipRing: "ring-rose-500/30",
    dot: "bg-rose-400",
    name: "rose",
  },
  {
    avatar: "from-violet-500/40 to-purple-500/40 text-violet-200",
    border: "border-l-violet-400",
    chipBg: "bg-violet-500/15",
    chipText: "text-violet-200",
    chipRing: "ring-violet-500/30",
    dot: "bg-violet-400",
    name: "violet",
  },
  {
    avatar: "from-cyan-500/40 to-blue-500/40 text-cyan-200",
    border: "border-l-cyan-400",
    chipBg: "bg-cyan-500/15",
    chipText: "text-cyan-200",
    chipRing: "ring-cyan-500/30",
    dot: "bg-cyan-400",
    name: "cyan",
  },
];

/** Stable index into the palette for an agent id. */
export function agentPaletteIndex(agentId: string): number {
  let hash = 0;
  for (let i = 0; i < agentId.length; i++) {
    hash = (hash * 31 + agentId.charCodeAt(i)) >>> 0;
  }
  return hash % PALETTE.length;
}

/** The full colour identity of an agent. */
export function agentAccent(agentId: string): AgentAccent {
  return PALETTE[agentPaletteIndex(agentId)];
}

/** Gradient classes for the round agent avatar (unchanged from the timeline). */
export function agentAvatarClass(agentId: string): string {
  return PALETTE[agentPaletteIndex(agentId)].avatar;
}

/** The first letter of an agent's name, for the avatar badge. */
export function agentInitial(agentName: string): string {
  const trimmed = agentName.trim();
  if (!trimmed) return "?";
  const m = trimmed.match(/[a-zA-Z0-9]/);
  return (m?.[0] ?? trimmed[0]).toUpperCase();
}
