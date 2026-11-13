import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PitrixStore, PitrixState } from "./core/types";
import { createInjectBatch, type Inbox, type Injection } from "./inbox";
import { threadModelPrompt } from "./core/system-prompt";
import { roleEmoji } from "./core/roles";
import { purgeStalePcodes, referencedPitrixIds } from "./tools/purge";
import {
  startHerdrListener,
  setListenerHandle,
  getTrackedPaneCount,
  type HerdrListenerHandle,
} from "./herdr/listener";
import { execSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { detectRuntime, type RuntimeKind } from "./runtime/detect";
import {
  advanceSitrep,
  initialSitrepStreak,
  resolveSitrepInterval,
  resolveSitrepMaxIdle,
  sitrepActionable,
  sitrepSignature,
  type SitrepInputs,
} from "./core/sitrep";
import { isProtectedTabLabel, tabLabelMap } from "./tools/shared";

/** Resolved at arming time, not module load: env read at import time makes the
 *  policy untestable (and a shell-exported override silently rewrites it for
 *  every test that imports this file). */
function sitRepIntervalMs(): number {
  return resolveSitrepInterval(process.env.PITRIX_SITREP_INTERVAL_MS);
}

/** Consecutive unchanged checks tolerated before the timer stops itself —
 *  see core/sitrep.ts for the policy. 0 = poll forever. */
function sitRepMaxIdle(): number {
  return resolveSitrepMaxIdle(process.env.PITRIX_SITREP_MAX_IDLE);
}

/** Wiring into pi's event stream: state transitions across the turn cycle,
 *  the silent-debtor nudge, journal cadence triggers, and the pitrix-model
 *  system prompt. */

/** Where a pitrix settles between turns: On Hold must survive the turn
 *  boundary instead of being stomped to open/done (§11.1). */
function restingState(store: PitrixStore, whenFree: PitrixState): PitrixState {
  if (store.state === "on-hold") return "on-hold";
  return whenFree;
}

/** Rename this pane in herdr so the label names pitrix and the role
 *  (e.g. 📬 pitrix 🟢 coordinator). The leading badge is what tells a pitrix
 *  pane apart from a plain pi pane at a glance; the role stays the last word
 *  so pane-role parsing (extractRole) keeps working. Uses $HERDR_PANE_ID —
 *  never rely on focused pane. Startup-only, so execSync is fine. Errors
 *  logged, not fatal. */
function setHerdrPaneLabel(store: PitrixStore): void {
  if (process.env.HERDR_ENV !== "1" || !process.env.HERDR_PANE_ID) return;
  const label = `📬 pitrix ${roleEmoji(store.role)} ${store.role ?? "worker"}`;
  try {
    execSync(`herdr pane rename "${process.env.HERDR_PANE_ID}" "${label}"`, {
      stdio: "pipe",
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`[pitrix] Failed to set herdr pane label: ${msg}`);
  }
}

/** True once this session has stamped its own pitrix-identity entry — the
 *  signal that lets a later launch of the *same* session stay a pitrix
 *  without repassing --pitrix-id. Mirrors the lookup in state.ts's init().
 *
 *  Forked sessions are excluded: `--fork` copies all entries (including
 *  pitrix-identity) into a new session with a `parentSession` header. Without
 *  this guard, a fork would inherit the coordinator's identity, activate, and
 *  persist state over the real pitrix — two processes, one id. A fork is
 *  never the same pitrix, even if it carries the identity entry. */
function hasThreadIdentity(ctx: ExtensionContext): boolean {
  try {
    // A forked session (header.parentSession set) is never a pitrix, even if
    // it inherited a pitrix-identity entry from the source session.
    const header = ctx.sessionManager.getHeader();
    if (header?.parentSession) return false;
    for (const e of ctx.sessionManager.getEntries()) {
      if (e.type === "custom" && e.customType === "pitrix-identity") return true;
    }
  } catch {
    // --no-session or unreadable session — nothing to recover.
  }
  return false;
}

/** Strip the rendered-envelope header/hint/barrier wrapper to recover the
 *  raw message body. `renderEnvelope` produces `${header}\n${body}${hint}`
 *  and `deliver` may append `\n\n[barrier …]` notes after it.
 *  Falls back to the full string if no header newline is found. */
function extractBodyFromRendered(rendered: string): string {
  const nl = rendered.indexOf("\n");
  if (nl === -1) return rendered;
  let body = rendered.slice(nl + 1);
  const hint = body.indexOf("\n(this expects");
  if (hint !== -1) body = body.slice(0, hint);
  const barrier = body.indexOf("\n\n[barrier");
  if (barrier !== -1) body = body.slice(0, barrier);
  return body;
}

/** First non-empty content line of a task body, with leading markdown noise
 *  (`**` bold wrappers) stripped. Markdown headings (`#`, `##`, etc.) are
 *  skipped — they're structural, not content. Falls back to the first
 *  80 chars of the raw body when every line strips to empty. */
export function extractFirstLine(body: string): string {
  if (!body) return "";
  const lines = body.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Skip markdown headings — they're structural, not the task description
    if (/^#+\s/.test(trimmed)) continue;
    const cleaned = trimmed.replace(/\*\*/g, "").trim();
    if (cleaned) return cleaned.slice(0, 80);
  }
  return body.slice(0, 80);
}

export function registerLifecycle(pi: ExtensionAPI, store: PitrixStore, inbox: Inbox) {
  let toolUsedThisTurn = false;
  // Opt-in gate (§2.3 — participation is opt-in): this extension only turns
  // a directory into a pitrix workspace when explicitly asked —
  // --pitrix-id on this launch, or a pitrix-identity entry already stamped
  // into this session's own history from an earlier one. Every handler below
  // no-ops while this is false, so an unrelated session (including forked
  // children, which never inherit participation) never gets a .pitrix/ dir,
  // a random identity, the pitrix_* tools, or the pitrix-model system prompt.
  let active = false;
  let stopHerdrListener: HerdrListenerHandle | null = null;
  let sitRepTimer: NodeJS.Timeout | null = null;

  // --- Periodic sit-rep, bounded (core/sitrep.ts) -------------------------
  // Armed only for a coordinator running inside herdr. The timer stops itself
  // once consecutive checks stop finding news, and restarts on real activity.
  let sitRepEligible = false;
  let sitRepCtx: ExtensionContext | null = null;
  let sitRepStreak = initialSitrepStreak();

  /** The picture a sit-rep inspects, right now. */
  function currentSitrepInputs(): SitrepInputs {
    return {
      trackedPanes: getTrackedPaneCount(),
      obligations: store.obligations.map(o => o.id),
      barriers: store.barriers.map(b => b.id),
      owed: store.owed.map(o => o.id),
    };
  }

  function stopSitRepTimer(): void {
    if (sitRepTimer) clearInterval(sitRepTimer);
    sitRepTimer = null;
  }

  /** Real activity: the next check gets a fresh baseline, and a timer that
   *  paused itself starts checking again. Deliberately NOT called for the
   *  sit-rep's own injection — that would reset the very cap it enforces. */
  function notePitrixActivity(): void {
    sitRepStreak = initialSitrepStreak();
    if (sitRepEligible && sitRepCtx && !sitRepTimer) armSitRepTimer(sitRepCtx);
  }

  /** (Re)start the sit-rep interval against this session's context. */
  function armSitRepTimer(ctx: ExtensionContext): void {
    stopSitRepTimer();
    sitRepCtx = ctx;
    sitRepTimer = setInterval(() => {
      // Skip if coordinator is actively working or thinking
      if (store.state === "thinking" || store.state === "working" || store.state === "on-hold") {
        return;
      }
      // Skip if compaction is in progress — injection would race context rewrite
      if (!inbox.canInject()) {
        return;
      }
      // Only wake the model when coordination is actually in flight — a reply
      // this pitrix is waiting on, an armed barrier, or a reply it owes. Idle
      // worker panes that already answered need nothing: they are reusable
      // context, and treating their pane as the gate is what made sit-reps
      // fire after the work was delivered.
      const inputs = currentSitrepInputs();
      if (!sitrepActionable(inputs)) {
        return;
      }

      const signature = sitrepSignature(inputs);
      const maxIdle = sitRepMaxIdle();
      const { streak, decision } = advanceSitrep(sitRepStreak, signature, maxIdle);
      sitRepStreak = streak;

      // Nothing has changed for maxIdle checks in a row: stop waking the model
      // over an unchanged picture. The session stays alive and silent — the
      // next operator message or delivered envelope re-arms the timer via
      // notePitrixActivity. `maxIdle === 0` never pauses.
      if (decision === "pause") {
        stopSitRepTimer();
        ctx.ui.notify(
          `Sit-rep paused: ${maxIdle} checks in a row found no changes. No further checks until you send a message or pitrix traffic arrives.`,
          "info",
        );
        return;
      }

      // Inject sit-rep as followUp (non-interrupting — waits for current
      // turn). A pitrix-system CustomMessage keeps it collapsed in the
      // operator view.
      const sitrep =
        "[pitrix-system] Periodic sit-rep: coordination is still in flight. Run pitrix_panes(), pitrix_list(), and pitrix_status(tail=5). Check for: (1) zombie workers — working but no recent activity, (2) stale barriers — expired deadlines from dead pitrixes. Act on real problems — close zombie panes (pitrix_cleanup_panes), purge stale barriers (pitrix_purge), answer any reply you owe. Leave idle workers that already replied alone: they are reusable context, not clutter. Don't just report.";
      pi.sendMessage(
        { customType: "pitrix-system", content: sitrep, display: true, details: {} },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    }, sitRepIntervalMs());
  }

  // Targeted guard: upstream extensions (e.g. pi-windsurf) can throw
  // ERR_INVALID_STATE when cancelling a locked ReadableStream on idle
  // timeout. The error escapes as an uncaughtException because the
  // cancel() Promise rejection isn't awaited. Pi has no global handler,
  // so the process dies. Catch only this specific error — let everything
  // else crash normally so real bugs surface.
  const streamGuard = (err: Error) => {
    if (
      err instanceof Error &&
      (err as NodeJS.ErrnoException).code === "ERR_INVALID_STATE" &&
      /ReadableStream|cancel/i.test(err.message)
    ) {
      console.error(
        `[pitrix] Suppressed upstream stream error (likely pi-windsurf idle timeout): ${err.message}`,
      );
      return;
    }
    // Re-throw — not ours to handle
    throw err;
  };
  process.on("uncaughtException", streamGuard);

  pi.on("session_start", async (_event, ctx) => {
    // Export bundled themes dir so worker spawn commands can resolve
    // --pitrix-theme <name> to an absolute file path (pi treats --pitrix-theme as a
    // file path, not a name). In ESM, __dirname doesn't exist — derive
    // it from import.meta.url. At runtime this is dist/lifecycle.js, so
    // dirname is dist/ and ../themes points to the project-root themes/.
    const themesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "themes");
    process.env.PITRIX_THEMES_DIR = themesDir;

    // Auto-apply matrix theme — the only theme pitrix ships. If user
    // passed --pitrix-theme, respect that instead.
    const themeFlag = pi.getFlag("pitrix-theme");
    const themeToApply = typeof themeFlag === "string" && themeFlag ? themeFlag : "pitrix-matrix";
    try {
      const matrixPath = join(themesDir, "pitrix-matrix.json");
      ctx.ui.setTheme(
        themeToApply === "pitrix-matrix" && existsSync(matrixPath) ? matrixPath : themeToApply,
      );
    } catch {
      // Non-fatal — theme apply is best-effort
    }

    const flagId = pi.getFlag("pitrix-id");
    const pitrixShorthand = pi.getFlag("pitrix");
    // --pitrix (boolean) defaults to coordinator when no --pitrix-id given
    const resolvedId =
      typeof flagId === "string" && flagId.length > 0
        ? flagId
        : pitrixShorthand === true
          ? "coordinator"
          : undefined;
    active = typeof resolvedId === "string" || hasThreadIdentity(ctx);
    if (!active) {
      // Keep the pitrix_* tools out of this session's active set entirely —
      // an unrelated session shouldn't see them offered, let alone have the
      // model attempt one against an uninitialized store.
      const PITRIX_TOOLS = new Set([
        "pitrix_send",
        "pitrix_wait",
        "pitrix_status",
        "pitrix_list",
        "pitrix_journal",
        "pitrix_suspend",
        "pitrix_resume",
        "pitrix_purge",
        "pitrix_panes",
        "pitrix_pane_read",
        "pitrix_spawn_worker",
        "pitrix_cleanup_panes",
        "pitrix_run",
        "pitrix_tab_create",
        "pitrix_tab_close",
      ]);
      pi.setActiveTools(pi.getActiveTools().filter(name => !PITRIX_TOOLS.has(name)));
      return;
    }

    try {
      await store.init(ctx.cwd, ctx);
    } catch (e) {
      if (e instanceof Error) {
        ctx.ui.notify(e.message, "error");
        ctx.shutdown();
        return;
      }
      // Non-Error throwable (string, number, etc.) — notify and shutdown
      // instead of re-throwing, which would crash pi.
      ctx.ui.notify(String(e), "error");
      ctx.shutdown();
      return;
    }

    let runtimeKind: RuntimeKind = "none";
    try {
      runtimeKind = detectRuntime();
      if (store.role === "coordinator" && runtimeKind === "none") {
        throw new Error(
          "Coordinator must run inside Herdr. Set PITRIX_RUNTIME=herdr to select it.",
        );
      }
    } catch (error) {
      ctx.ui.notify(`Pitrix runtime: ${String(error)}`, "error");
      ctx.shutdown();
      return;
    }

    // Clean up stale worker panes BEFORE starting the event listener,
    // so their close events don't flood the coordinator on startup.
    if (store.role === "coordinator" && runtimeKind === "herdr" && process.env.HERDR_WORKSPACE_ID) {
      try {
        // List panes and close stale workers synchronously
        const listRaw = execSync(`herdr api snapshot`, {
          encoding: "utf-8",
          timeout: 10_000,
          stdio: ["pipe", "pipe", "pipe"],
        });
        const snap = JSON.parse(listRaw).result?.snapshot;
        const panes = snap?.panes || [];
        const ws = process.env.HERDR_WORKSPACE_ID;
        const myPane = process.env.HERDR_PANE_ID;
        // User-owned tabs (e.g. "don't close — frontend") are off-limits:
        // never close their panes during startup cleanup.
        const tabLabels = tabLabelMap(snap?.tabs);
        for (const p of panes) {
          if (p.workspace_id !== ws) continue;
          if (p.pane_id === myPane) continue;
          if (isProtectedTabLabel(tabLabels.get(p.tab_id as string) || "")) continue;
          const status = p.agent_status;
          if (status === "working" || status === "idle") continue;
          try {
            execSync(`herdr pane close ${p.pane_id}`, { stdio: "pipe", timeout: 5_000 });
          } catch {
            // Non-fatal — pane may already be gone
          }
        }
      } catch {
        // Non-fatal — snapshot or close failed
      }
    }

    // Start Herdr real-time event listener AFTER stale cleanup so close
    // events from dead panes don't flood the coordinator.
    if (store.role === "coordinator" && runtimeKind === "herdr" && process.env.HERDR_WORKSPACE_ID) {
      stopHerdrListener = startHerdrListener(inbox, ctx, process.env.HERDR_WORKSPACE_ID);
      setListenerHandle(stopHerdrListener);

      // Start periodic sit-rep timer — wakes the coordinator to check worker
      // health and stale barriers. Fires only while coordination is in flight,
      // and pauses itself once consecutive checks stop finding news. A
      // delivered envelope is real activity: it restarts a paused timer.
      sitRepEligible = true;
      inbox.onInjected = () => notePitrixActivity();
      armSitRepTimer(ctx);
    }

    // Auto-purge stale pitrix data on coordinator startup (fire-and-forget)
    if (store.role === "coordinator") {
      try {
        const root = execSync("git rev-parse --show-toplevel", {
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        const result = purgeStalePcodes(root, store.pitrixId, false, referencedPitrixIds(store));
        if (result.count > 0) {
          ctx.ui.notify(`Auto-purged ${result.count} stale pitrix(s) on startup`, "info");
        }
      } catch {
        // Non-fatal — git not available or purge failed
      }
    }

    // Restore outstanding coordination state passively. Work journals are
    // archives, not current task memory; papercuts are read on demand.
    if (store.role === "coordinator") {
      const parts: string[] = [];
      if (store.obligations.length) {
        parts.push(
          `[pitrix-system] Outstanding obligations: ${store.obligations.map(o => o.id).join(", ")}`,
        );
      }
      if (store.owed.length) {
        parts.push(`[pitrix-system] Owed replies: ${store.owed.map(o => o.id).join(", ")}`);
      }
      if (store.barriers.length) {
        parts.push(`[pitrix-system] Active barriers: ${store.barriers.map(b => b.id).join(", ")}`);
      }
      if (parts.length) {
        setImmediate(() => {
          // The coordination context (obligations, owed, barriers) rides as
          // a collapsed pitrix-system message appended to context without
          // triggering a turn. The next operator prompt supplies the turn
          // that re-orients the coordinator.
          pi.sendMessage(
            {
              customType: "pitrix-system",
              content: parts.join("\n\n"),
              display: true,
              details: {},
            },
            { triggerTurn: false },
          );
        });
      }
    }

    // Current-task widget: workers only (§ — coordinator routes, doesn't
    // have a single task). Use onInject hook so every drained envelope
    // updates the widget with the first line of the most recent request body.
    if (store.role !== "coordinator") {
      inbox.onInject = (parts: Injection[], injectCtx: ExtensionContext) => {
        const taskParts = parts.filter(p => /^\[(request|reply\+request) from /.test(p.text));
        if (taskParts.length > 0) {
          const lastTask = taskParts[taskParts.length - 1];
          const body = extractBodyFromRendered(lastTask.text);
          const firstLine = extractFirstLine(body);
          const ui = injectCtx.ui as unknown as Record<string, unknown>;
          if (typeof ui.setWidget === "function") {
            ui.setWidget("current-task", ["🎯 " + firstLine], { placement: "aboveEditor" });
          }
        }
      };
    }

    // Set the terminal title so the role is visible in window lists and tmux
    // status bars, even when the user is not in herdr. The leading "pitrix"
    // is what distinguishes a pitrix session from a plain pi one at a glance.
    const titleRole = `${roleEmoji(store.role)} ${store.role ?? "worker"}`;
    ctx.ui.setTitle(`pitrix · ${titleRole} · ${basename(ctx.cwd)}`);
    // A plain pi session and a fresh pitrix session render identically, and
    // the role emoji alone does not say "pitrix". Stamp a persistent badge
    // above the editor so the pane is identifiable before any work — or any
    // worker panes — appear.
    if (ctx.hasUI) {
      ctx.ui.setWidget("pitrix-badge", [`📬 pitrix · ${titleRole}`], {
        placement: "aboveEditor",
      });
    }
    if (runtimeKind === "herdr") {
      setHerdrPaneLabel(store);
    }

    // Read-only roles keep inspection tools but cannot modify files. Runner
    // still needs bash for long-lived processes; coordinator does not.
    const READ_ONLY_ROLES = new Set([
      "coordinator",
      "reviewer",
      "scout",
      "designer",
      "bug-hunter",
      "planner",
      "runner",
    ]);
    if (READ_ONLY_ROLES.has(store.role)) {
      const DENIED = new Set(["write", "edit", "pitrix_run"]);
      if (store.role === "coordinator") DENIED.add("bash");
      const filtered = pi.getActiveTools().filter(name => !DENIED.has(name));
      pi.setActiveTools(filtered);
    }

    // Defer initial drain to next tick — calling pi.sendUserMessage
    // synchronously from session_start deadlocks turn scheduling.
    setImmediate(() => void inbox.drainInbox(ctx));
    store.startWatcher(inbox.drainInbox, ctx);
    // The heartbeat also re-attempts the drain: it is the retry path for
    // messages the injection gate left on disk (compaction, idle preflight)
    // and for deliverAfter envelopes that have come due.
    store.startHeartbeat(async () => {
      // Coalesce both heartbeat-driven sources into ONE inject() per tick
      // (§7.5, Errata 3): if drainInbox injected on its own here, its
      // idle-time inFlightSince write would gate out the deadline check for
      // a full heartbeat interval.
      const batch = createInjectBatch();
      await inbox.drainInbox(ctx, batch);
      await inbox.checkDeadlines(ctx, batch);
      // inject() runs the batch's commits (finalizeDrain, deadline persist)
      // itself, and only after the send actually queues — a gate flip that
      // buffers the batch leaves the envelopes claimed and the nudges
      // un-persisted, so nothing is marked delivered from RAM.
      inbox.inject(batch.parts, ctx, async () => {
        for (const commit of batch.onDelivered) await commit();
      });
    });
  });

  // The TUI holds user input while a compaction runs; extension-initiated
  // prompts get no such guard, and one injected mid-compaction starts an
  // agent run that races the context rewrite. Mirror the TUI: hold the
  // inbox during compaction, flush as soon as it ends.
  pi.on("session_before_compact", async () => {
    if (active) inbox.noteCompactionStart();
  });

  pi.on("session_compact", async (_event, ctx) => {
    if (!active) return;
    inbox.noteCompactionEnd();
    await inbox.drainInbox(ctx);
  });

  pi.on("session_shutdown", async event => {
    stopSitRepTimer();
    sitRepEligible = false;
    sitRepCtx = null;
    process.off("uncaughtException", streamGuard);
    if (stopHerdrListener) {
      stopHerdrListener.stop();
      stopHerdrListener = null;
      setListenerHandle(null);
    }
    if (active) await store.shutdown(event.reason);
  });

  pi.on("input", async event => {
    if (!active) return { action: "continue" as const };
    // Extension-sourced input is pitrix's own machinery (envelope injections,
    // system prompts) — the operator-activity signal is for humans and RPC
    // clients only.
    if (event.source !== "extension") {
      // The operator is back: give an idle or self-paused sit-rep timer a
      // fresh baseline and let it check again.
      notePitrixActivity();
    }
    return { action: "continue" as const };
  });

  pi.on("turn_start", async (_event, ctx) => {
    if (!active) return;
    inbox.noteRunStarted();
    const wasOnHold = store.state === "on-hold";
    toolUsedThisTurn = false;
    await store.transition("thinking", ctx);
    if (wasOnHold) {
      // A prompt landing on a suspended pitrix is an implicit resume.
      store.holdReason = null;
      await store.persist();
      await inbox.drainInbox(ctx);
    }
  });

  pi.on("tool_execution_start", async (_event, ctx) => {
    if (!active) return;
    toolUsedThisTurn = true;
    await store.transition("working", ctx);
  });

  pi.on("turn_end", async (_event, ctx) => {
    if (!active) return;
    await store.transition(restingState(store, "open"), ctx);

    // Silent-debtor nudge (§9.4): a pitrix holding owed replies that ends a
    // pure-text turn instead of replying via pitrix_send — the classic
    // channel confusion, where the model "answers" but only the human sees
    // it. Inject a passive reminder (no turn trigger — a forced turn goads
    // the model into acting just to have something to do). Gated by
    // owedNudgePending so a long run of consecutive silent+owed turns queues
    // exactly one reminder, not one per turn; agent_end re-arms the gate so
    // a persistently silent pitrix still gets one fresh, escalating nudge
    // per run rather than exactly one ever. The reminder solicits the
    // "Standing by" canary — an acknowledged hold is conforming (§9.4/§9.5).
    if (toolUsedThisTurn) {
      store.owedSilentStreak = 0;
      store.owedNudgePending = false;
    } else if (store.owed.length > 0) {
      store.owedSilentStreak = Math.min(store.owedSilentStreak + 1, 3);
      if (!store.owedNudgePending) {
        store.owedNudgePending = true;
        const items = store.owed.map(o => `${o.from} (re #${o.id})`).join(", ");
        const escalation =
          store.owedSilentStreak >= 2
            ? ` This is turn ${store.owedSilentStreak} with no reply — restating it as plain text is invisible to them.`
            : "";
        pi.sendMessage(
          {
            customType: "pitrix-owed-reminder",
            content: `[pitrix-system] Automated reminder (not from the human): you still owe a reply to ${items}. Plain text reaches only the human — never them. Reply for real via pitrix_send with the re id.${escalation} Still working on it? Acknowledge with "Standing by". Missing information from the requester? Pass the ball: reply with what you need and expects=true.`,
            display: true,
          },
          { triggerTurn: false, deliverAs: "nextTurn" },
        );
      }
    }

    // The turn boundary is the documented "Open" moment — pick up anything
    // the watcher couldn't deliver while the injection gate was closed.
    await inbox.drainInbox(ctx);
  });

  pi.on("agent_end", async (_event, ctx) => {
    if (!active) return;
    await store.transition(restingState(store, "done"), ctx);
    // Re-arm the owed-reply nudge gate: each new run gets one fresh chance to
    // remind, while owedSilentStreak (untouched here) keeps climbing across
    // consecutive silent runs — that's what makes the streak>=2 escalation
    // in turn_end's guard reachable at all.
    store.owedNudgePending = false;

    // Messages steered from agent_end handlers are still consumed: pi checks
    // its queues once more after these handlers settle and continues the run.
    await inbox.drainInbox(ctx);
  });

  pi.on("before_agent_start", async event => {
    if (!active) return;
    return {
      systemPrompt: event.systemPrompt + "\n\n" + threadModelPrompt(store),
    };
  });
}
