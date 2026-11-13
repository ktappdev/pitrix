import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PitrixAdapter } from "../adapter/types";

/** The domain model per PROTOCOL-FORMALISM.md Rev 8: the wire envelope
 *  (Layer 1), the durable Layer-2 records (obligations, owed replies,
 *  barriers) and the two shared views of a pitrix — its own StateFile
 *  (presence source) and the PitrixSummary others see. */

export type PitrixState = "idle" | "thinking" | "working" | "open" | "on-hold" | "stopped" | "done";

/** Wire urgency level (§6). Deliberately abstract: this client maps `high`
 *  to a steering injection and `low` (the default when absent) to delivery
 *  at idle; other implementations may map levels differently. Receivers
 *  treat unknown levels as `low` (§6, must-ignore discipline). */
export type Urgency = "high" | "low";

/** The one wire record (PROTOCOL-FORMALISM.md §6). Self-contained: `to` is
 *  consumed at enqueue to place the envelope; receivers never branch on it
 *  (position is authoritative). Kind is structural — `expects` and `re`
 *  presence — never a tag. */
export interface Envelope {
  /** Own identity — always minted, never echoed. Form: `<from>/<ulid>`. */
  id: string;
  from: string;
  to: string;
  body: string;
  sentAt: string;
  /** Reply correlation: discharges the debt keyed by this envelope id. */
  re?: string;
  /** The sender tracks a debt; reply with re = this envelope's id. */
  expects?: true;
  /** Delivery-priority hint. Absent = "low". */
  urgency?: Urgency;
  /** Not drainable before this instant — delayed delivery / self-wakes. */
  deliverAfter?: string;
  /** Not deliverable after this instant — stale mail self-discards at
   *  drain (retained as processed audit, never injected). Rev 10 §6. */
  expiresAt?: string;
  /** Reserved experiment namespace (Rev 10 §6.4): bindings and clients may
   *  attach data here without colliding with future protocol fields. */
  ext?: Record<string, unknown>;
}

export const HEARTBEAT_MS = 20_000;
export const STALE_MS = 60_000;
export const PROCESSED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Fallback obligation deadline for any `expects` send when the caller
 *  passes no explicit deadlineSeconds (PROTOCOL-FORMALISM.md §9.2). Without
 *  it, checkDeadlines skips the obligation forever (it only fires on
 *  obligations with a set deadline), so a forgotten deadline leaves the
 *  sender with zero automatic recovery. 15 minutes is a deliberately
 *  generous agent-to-agent reply SLA — long enough not to nag a partner
 *  doing real work, short enough that a stuck obligation gets one nudge
 *  before a human has to notice it. */
export const DEFAULT_OBLIGATION_DEADLINE_MS = 15 * 60_000;

/** Sender-side debt record: an `expects` envelope this pitrix sent, keyed
 *  by that envelope's id (§9). Cleared when a reply with re = id arrives. */
export interface Obligation {
  id: string;
  to: string;
  summary: string;
  sentAt: string;
  deadline?: string;
  nudged?: boolean;
}

/** The receiving side of an Obligation: recorded when an `expects` envelope
 *  is delivered, cleared when the matching reply is sent. Durable — the
 *  envelope id the reply must echo otherwise lives only in the session that
 *  received it, so a revived pitrix would have no way to reply. */
export interface OwedReply {
  id: string;
  from: string;
  summary: string;
  receivedAt: string;
}

/** A recently settled envelope id: at least one incoming reply carried
 *  `re = id`, closing the matching obligation (or answering a plain note).
 *  Kept as a bounded ring so `pitrix_wait` armed AFTER the reply landed can
 *  still tell "a reply already arrived (you just haven't seen it yet)" apart
 *  from "nothing has ever answered this id" (typo). Entries age out; a stale
 *  entry only costs a less specific warning. */
export interface SettledReply {
  id: string;
  settledAt: string;
}

/** How many settled ids to remember (oldest dropped first). */
export const SETTLED_RING_MAX = 50;

/** Waiting on multiple envelope ids: resolves when all (or any) get a reply.
 *  An optional `message` payload is injected on resolution — this is what
 *  subsumed the old local pub/sub subscriptions (§12.1). */
export interface Barrier {
  id: string;
  pending: string[];
  mode: "all" | "any";
  createdAt: string;
  deadline?: string;
  nudged?: boolean;
  message?: string;
}

/** Advisory capability tokens this client publishes in presence (Rev 10
 *  §8.1). Each names an optional behavior a counterparty can adapt to;
 *  readers ignore unknown tokens. The pi client honors all of these. */
export const CLIENT_CAPABILITIES = [
  "urgency", // urgency=high steers mid-turn, not just at idle
  "barriers", // durable reply barriers (§12.1)
  "deliverAfter", // scheduled self-wakes honored
  "expiresAt", // stale mail discarded at drain (Rev 10)
  "canary", // speaks the "Standing by" protocol (§9.4)
] as const;

export interface StateFile {
  id: string;
  pid: number;
  cwd: string;
  parent: string | null;
  role: string;
  sessionFile: string | null;
  state: PitrixState;
  status: "running" | "stopped";
  holdReason: string | null;
  obligations: Obligation[];
  owed: OwedReply[];
  barriers: Barrier[];
  /** Recently settled ids (bounded ring). Optional in the file so state
   *  written before this field existed still loads. */
  settled?: SettledReply[];
  startedAt: string;
  lastSeen: string;
  updatedAt: string;
  /** Advisory capability tokens (Rev 10 §8.1); absent = claim nothing. */
  capabilities?: string[];
  /** Advisory revive recipe (Rev 10 §8.1): a shell command any actor MAY
   *  run to wake this pitrix. Trust caveat: only act on it in stores where
   *  every writer is already trusted (running it is code execution). */
  wake?: string;
}

export interface PitrixSummary {
  id: string;
  pid: number;
  state: PitrixState;
  status: "running" | "stopped";
  parent: string | null;
  role: string;
  lastSeen: string;
  /** Coordination load, so observers can see who is waiting on what without
   *  reading each pitrix's full state: sent-side debts... */
  obligations: number;
  /** ...received-side debts... */
  owed: number;
  /** ...and armed reply barriers. */
  barriers: number;
  /** True when state is terminal (done or stopped) AND no heartbeat has
   *  landed in STALE_MS. Distinguishes a "done and clean-resting" pitrix
   *  (fresh lastSeen — still resumable) from a "done and process-dead"
   *  pitrix whose on-disk record will linger until pitrix_purge reaps it.
   *  Routing agents should not target these; coordinators should reap them. */
  ghost: boolean;
}

/** How every reader classifies another pitrix: a stale lastSeen overrides the
 *  stored status, so hard-killed processes (no session_shutdown) read as
 *  stopped (§8.2 — the one presence rule normative for every reader).
 *  A `ghost` is the stricter overlap: terminal state (done/stopped) AND stale
 *  heartbeat — a record whose process is gone and whose `state` will never
 *  advance again without an explicit revive. */
export function toSummary(s: StateFile): PitrixSummary {
  const stale = Date.now() - new Date(s.lastSeen).getTime() > STALE_MS;
  const ghost = stale && (s.state === "done" || s.state === "stopped");
  return {
    id: s.id,
    pid: s.pid,
    state: s.state,
    status: stale ? "stopped" : s.status,
    parent: s.parent,
    role: s.role ?? "worker",
    lastSeen: s.lastSeen,
    obligations: s.obligations?.length ?? 0,
    owed: s.owed?.length ?? 0,
    barriers: s.barriers?.length ?? 0,
    ghost,
  };
}

export interface PitrixStore extends PitrixData {
  adapter: PitrixAdapter;
  transition: (next: PitrixState, ctx?: ExtensionContext) => Promise<void>;
  /** Persist the current in-memory state through the storage adapter. */
  persist: () => Promise<void>;
  init: (cwd: string, ctx: ExtensionContext) => Promise<void>;
  shutdown: (reason: string) => Promise<void>;
  listPcodes: () => Promise<PitrixSummary[]>;
  /** Undefined on backends without the JournalAdapter extension. Retained
   *  read-only: `pitrix_journal(action="archive")` reads work journals that
   *  were written before the papercut journal replaced them. */
  readJournal: (pitrixId: string) => Promise<string | undefined>;
  threadExists: (pitrixId: string) => Promise<boolean>;
  startHeartbeat: (onTick?: () => void | Promise<void>) => void;
  stopHeartbeat: () => void;
  startWatcher: (drainInbox: (ctx: ExtensionContext) => void, ctx: ExtensionContext) => void;
  stopWatcher: () => void;
}

/** Mutable data that multiple modules read and write. */
export interface PitrixData {
  pitrixId: string;
  pitrixDir: string;
  pitrixesRootDir: string;
  parent: string | null;
  role: string;
  sessionFile: string | null;
  startedAt: string;
  state: PitrixState;
  status: "running" | "stopped";
  holdReason: string | null;
  obligations: Obligation[];
  owed: OwedReply[];
  barriers: Barrier[];
  /** In-memory only: true once a reminder about the current unaddressed owed
   *  replies has been queued, so consecutive silent+owed turns within one run
   *  don't each queue another stale copy. Re-armed at agent_end so a
   *  persistently silent pitrix gets one fresh nudge per run instead of
   *  exactly one for its entire life. */
  owedNudgePending: boolean;
  /** In-memory only: consecutive silent turns with owed replies outstanding,
   *  capped — used only to pick reminder severity, not to gate whether one
   *  fires. Reset by any tool use, including the send that clears the debt. */
  owedSilentStreak: number;
  /** Recently settled envelope ids (bounded ring, durable) — see SettledReply. */
  settled: SettledReply[];
}
