import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Inbox } from "../inbox";
import { connect, type Socket } from "node:net";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Event types we subscribe to from Herdr.
 *  Note: pane.agent_status_changed requires a specific pane_id per subscription,
 *  so global worker-death detection uses pane.closed/pane.exited for now.
 *  Per-pane status tracking is a future enhancement. */
const WATCHED_EVENTS = ["pane.closed", "pane.exited"] as const;

interface HerdrEvent {
  event: string;
  data: Record<string, unknown>;
}

/** Resolve the path to the Herdr API socket.
 *  Falls back to a Herdr default if HERDR_CONFIG_PATH is set. */
function herdrSocketPath(): string | null {
  const configPath = process.env.HERDR_CONFIG_PATH;
  if (configPath) {
    const candidate = join(configPath, "herdr.sock");
    if (existsSync(candidate)) return candidate;
  }
  const home = homedir();
  const candidate = join(home, ".config", "herdr", "herdr.sock");
  return existsSync(candidate) ? candidate : null;
}

/** Format a Herdr event as a message for the coordinator.
 *  Returns null if the event is not in our workspace or not a watched type. */
function formatEvent(event: HerdrEvent, workspaceId: string): string | null {
  if ((event.data.workspace_id as string | undefined) !== workspaceId) return null;

  const paneId = (event.data.pane_id as string) || "unknown";
  const agent = (event.data.agent as string) || "";
  const label = (event.data.label as string) || "";

  switch (event.event) {
    case "pane_closed":
      return `[pitrix-system] Pane ${paneId} (${label || agent || "worker"}) was closed.`;
    case "pane_exited":
      return `[pitrix-system] Pane ${paneId} (${label || agent || "worker"}) process exited.`;
    default:
      return null;
  }
}

const MAX_RECONNECT_ATTEMPTS = 10;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 60_000;
/** Ignore events for this many ms after startup — belt-and-suspenders
 *  alongside the tracked-panes filter to catch any async stale closes. */
const STARTUP_GRACE_MS = 5_000;

/** Handle for a running Herdr event listener. */
export interface HerdrListenerHandle {
  stop: () => void;
  /** Register a pane ID as tracked — only events for tracked panes are
   *  injected into the coordinator session. Called by pitrix_spawn_worker. */
  trackPane: (paneId: string) => void;
  /** Stop tracking a pane ID. */
  untrackPane: (paneId: string) => void;
  /** Get the count of currently tracked panes. */
  trackedPaneCount: () => number;
}

/** Module-level singleton — set by lifecycle.ts on coordinator startup,
 *  read by pitrix_spawn_worker to track newly spawned panes. */
let activeHandle: HerdrListenerHandle | null = null;

/** Set the active listener handle (called by lifecycle.ts). */
export function setListenerHandle(handle: HerdrListenerHandle | null): void {
  activeHandle = handle;
}

/** Track a pane ID on the active listener (called by pitrix_spawn_worker).
 *  No-op if no listener is running. */
export function trackPane(paneId: string): void {
  activeHandle?.trackPane(paneId);
}

/** Untrack a pane ID on the active listener. */
export function untrackPane(paneId: string): void {
  activeHandle?.untrackPane(paneId);
}

/** Get the count of currently tracked panes (for sit-rep timer gating). */
export function getTrackedPaneCount(): number {
  return activeHandle?.trackedPaneCount() ?? 0;
}

/** Start a persistent Herdr event subscription.
 *  Returns a handle with stop() and pane tracking functions.
 *
 *  Only close/exit events for **tracked** pane IDs are injected — this
 *  prevents stale panes from previous sessions from flooding the coordinator.
 *  pitrix_spawn_worker calls trackPane() for each pane it creates or reuses.
 *
 *  Resilience features:
 *  - All state in closure (no module globals — safe with multiple instances)
 *  - Exponential backoff with cap, resets on successful subscribe
 *  - Max reconnect attempts before giving up (stops spinning if socket gone)
 *  - Heartbeat: if no data received within HEARTBEAT_INTERVAL_MS, force reconnect
 *  - Socket destroyed on error before close handler
 *  - Debug logging via HERDR_LISTENER_DEBUG env var (off by default) */
export function startHerdrListener(
  inbox: Inbox,
  ctx: ExtensionContext,
  workspaceId: string,
): HerdrListenerHandle {
  const debug = process.env.HERDR_LISTENER_DEBUG === "1";
  const log = (msg: string) => {
    if (debug) console.log(`[pitrix] herdr-listener: ${msg}`);
  };

  // Tracked pane IDs — only events for these panes are injected
  const trackedPanes = new Set<string>();

  if (process.env.HERDR_ENV !== "1") {
    log("HERDR_ENV not set, skipping");
    return {
      stop: () => {},
      trackPane: () => {},
      untrackPane: () => {},
      trackedPaneCount: () => 0,
    };
  }

  const socketPath = herdrSocketPath();
  if (!socketPath) {
    log("socket not found, skipping");
    return {
      stop: () => {},
      trackPane: () => {},
      untrackPane: () => {},
      trackedPaneCount: () => 0,
    };
  }
  log(`socket at ${socketPath}`);

  let stopped = false;
  let socket: Socket | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let reconnectAttempts = 0;
  let requestId = 0;
  const startTime = Date.now();

  /** True during the startup grace period. */
  function inStartupGrace(): boolean {
    return Date.now() - startTime < STARTUP_GRACE_MS;
  }

  function clearTimers() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function destroySocket() {
    clearTimers();
    if (socket) {
      socket.removeAllListeners();
      socket.destroy();
      socket = null;
    }
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;

    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      log(`max reconnect attempts (${MAX_RECONNECT_ATTEMPTS}) reached, giving up`);
      return;
    }

    reconnectAttempts++;
    const delay = Math.min(BASE_BACKOFF_MS * 2 ** (reconnectAttempts - 1), MAX_BACKOFF_MS);
    log(`reconnecting in ${delay}ms (attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectSocket();
    }, delay);
  }

  function resetHeartbeat() {
    if (heartbeatTimer) clearTimeout(heartbeatTimer);
    heartbeatTimer = setTimeout(() => {
      log("heartbeat timeout — no data received, forcing reconnect");
      destroySocket();
      scheduleReconnect();
    }, HEARTBEAT_INTERVAL_MS);
  }

  function connectSocket() {
    if (stopped || socket) return;

    log("connecting...");
    const s = connect(socketPath!);
    socket = s;
    let buffer = "";

    s.on("connect", () => {
      log("connected, subscribing");
      requestId++;
      const req = {
        jsonrpc: "2.0",
        method: "events.subscribe",
        params: {
          subscriptions: WATCHED_EVENTS.map(type => ({ type })),
        },
        id: `pitrix-${requestId}`,
      };
      s.write(JSON.stringify(req) + "\n");
      resetHeartbeat();
    });

    s.on("data", (chunk: Buffer) => {
      resetHeartbeat();
      buffer += chunk.toString("utf-8");
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;

        try {
          const msg = JSON.parse(line) as HerdrEvent | { result?: unknown; id?: string };
          if ("event" in msg) {
            const paneId = (msg.data.pane_id as string) || "";

            // Only notify for panes the coordinator spawned this session
            if (!trackedPanes.has(paneId)) {
              log(`ignored (not tracked: ${paneId})`);
              continue;
            }

            // Belt-and-suspenders: also skip during startup grace
            if (inStartupGrace()) {
              log(`ignored (startup grace): ${paneId}`);
              continue;
            }

            log(`event=${msg.event} pane=${paneId}`);
            const text = formatEvent(msg, workspaceId);
            if (text) {
              log("injecting urgent pane-death notification through inbox");
              // Auto-untrack on close/exit — pane is gone
              if (msg.event === "pane_closed" || msg.event === "pane_exited") {
                trackedPanes.delete(paneId);
              }
              // Route through the inbox, not pi.sendUserMessage: the inbox
              // gate knows when an injection would race a compaction or an
              // idle preflight, and holds the part until it can ship. A
              // direct send is dropped when pi throws "Agent is already
              // processing" — which is exactly when a worker just died and
              // the coordinator most needs to hear it.
              inbox.inject([{ text, urgency: "high" }], ctx);
            }
          } else if ("result" in msg) {
            reconnectAttempts = 0;
            log("subscription confirmed");
          } else if ("error" in msg) {
            log(`subscribe error: ${JSON.stringify(msg)}`);
          }
        } catch {
          log(`parse error: ${line.slice(0, 100)}`);
        }
      }
    });

    s.on("error", (err: Error) => {
      log(`socket error: ${err.message}`);
      destroySocket();
    });

    s.on("close", () => {
      if (socket === s) socket = null;
      clearTimers();
      if (!stopped) scheduleReconnect();
    });
  }

  connectSocket();

  return {
    stop: () => {
      stopped = true;
      destroySocket();
    },
    trackPane: (paneId: string) => {
      trackedPanes.add(paneId);
      log(`tracking pane ${paneId} (${trackedPanes.size} total)`);
    },
    untrackPane: (paneId: string) => {
      trackedPanes.delete(paneId);
      log(`untracking pane ${paneId} (${trackedPanes.size} total)`);
    },
    trackedPaneCount: () => trackedPanes.size,
  };
}
