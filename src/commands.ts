import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { PitrixStore } from "./core/types";
import { formatThreadLine } from "./core/format";
import { resumeThread, suspendThread } from "./core/pitrix-ops";
import type { Inbox } from "./inbox";
import { checkBodySize } from "./tools/messaging";
import { interactiveModelSelector, readModelsConfig } from "./commands-models";
import {
  formatIssues,
  issueJournalPath,
  issueSummary,
  readIssues,
  solveIssue,
} from "../bin/issue-journal.mjs";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** Slash commands: the human operator's view of the same operations the
 *  pitrix_* tools give the model. */

const NOT_ACTIVE =
  "This session hasn't opted into pitrix — restart pi with --pitrix-id <id> to activate.";

/** store.pitrixId is only ever set by state.ts's init(), which lifecycle.ts
 *  skips entirely when the opt-in gate is closed — so an empty id means this
 *  session never activated, not just "hasn't picked a name yet". */
function checkActive(store: PitrixStore, ctx: ExtensionCommandContext): boolean {
  if (store.pitrixId) return true;
  ctx.ui.notify(NOT_ACTIVE, "warning");
  return false;
}

export function registerCommands(pi: ExtensionAPI, store: PitrixStore, inbox: Inbox) {
  pi.registerCommand("/pitrix-status", {
    description: "Show this pitrix's own state and latest journal entry",
    async handler(_args, ctx) {
      if (!checkActive(store, ctx)) return;
      try {
        await ctx.waitForIdle();
        const journal = await store.readJournal(store.pitrixId);
        const lines = journal ? journal.split("\n").slice(-12).join("\n") : "(no journal yet)";
        ctx.ui.notify(
          `Id: ${store.pitrixId} | State: ${store.state} | Status: ${store.status} | Obligations: ${store.obligations.length} | Owed: ${store.owed.length} | Barriers: ${store.barriers.length}\n\n${lines}`,
          "info",
        );
      } catch (e) {
        ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
      }
    },
  });

  pi.registerCommand("/pitrix-journal", {
    description:
      "Papercuts: /pitrix-journal [open|solved|all|show PC-001|solve PC-001 [note]|status]",
    async handler(args, ctx) {
      if (!checkActive(store, ctx)) return;
      try {
        await ctx.waitForIdle();
        const words = args.trim().split(/\s+/).filter(Boolean);
        const subcommand = words[0] ?? "open";
        const id = words[1];
        const note = words.slice(2).join(" ");

        if (subcommand === "status") {
          ctx.ui.notify(`${issueSummary(ctx.cwd)}\n${issueJournalPath(ctx.cwd)}`, "info");
          return;
        }
        if (subcommand === "show") {
          if (!id) throw new Error("Usage: /pitrix-journal show PC-001");
          const issues = readIssues(ctx.cwd);
          if (!issues.some(issue => issue.id === id))
            throw new Error(`No issue ${id} found. Usage: /pitrix-journal show PC-001`);
          ctx.ui.notify(formatIssues(issues, { id, status: "all", compact: false }), "info");
          return;
        }
        if (subcommand === "solve") {
          if (!id) throw new Error("Usage: /pitrix-journal solve PC-001 [resolution note]");
          const result = await solveIssue(ctx.cwd, id, note);
          ctx.ui.notify(
            `${id}: ${result.alreadySolved ? "already solved" : "marked solved"}.`,
            "info",
          );
          return;
        }
        if (!["open", "solved", "all"].includes(subcommand)) {
          ctx.ui.notify(
            "Usage: /pitrix-journal [open|solved|all|show PC-001|solve PC-001 [note]|status]. Old trim/clear/compact actions were removed to preserve issues.",
            "warning",
          );
          return;
        }
        ctx.ui.notify(
          formatIssues(readIssues(ctx.cwd), { status: subcommand as "open" | "solved" | "all" }),
          "info",
        );
      } catch (e) {
        ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
      }
    },
  });

  pi.registerCommand("/pitrix-list", {
    description: "List all known threads sharing this workspace",
    async handler(_args, ctx) {
      if (!checkActive(store, ctx)) return;
      try {
        const threads = await store.listPcodes();
        if (!threads.length) {
          ctx.ui.notify("(no other threads found)", "info");
          return;
        }
        ctx.ui.notify(threads.map(formatThreadLine).join("\n"), "info");
      } catch (e) {
        ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
      }
    },
  });

  pi.registerCommand("/pitrix-send", {
    description: "Send a note to another pitrix: /pitrix-send <to> <body...>",
    async handler(args, ctx) {
      if (!checkActive(store, ctx)) return;
      const parts = args.trim().split(/\s+/);
      const [to, ...bodyParts] = parts;
      const body = bodyParts.join(" ");
      if (!to || !body) {
        ctx.ui.notify("Usage: /pitrix-send <to> <body...>", "warning");
        return;
      }
      if (to === store.pitrixId) {
        ctx.ui.notify("Cannot send to self.", "warning");
        return;
      }
      // Same body-size guard as the pitrix_send tool: /pitrix-send is the
      // human-equivalent entry point and must not bypass the 256KB cap
      // that protects the inbox dir from runaway writes.
      const sizeError = checkBodySize(body);
      if (sizeError) {
        ctx.ui.notify(sizeError, "error");
        return;
      }
      try {
        const targets = (await inbox.resolveTargets(to)).filter(t => t !== store.pitrixId);
        if (!targets.length) {
          ctx.ui.notify(`No matching targets for "${to}".`, "warning");
          return;
        }
        const missing = new Set(await inbox.findMissingTargets(targets));
        // Operator sends are urgent by default — a human steering a pitrix
        // wants it seen at the next opening, not when the target goes idle.
        const sent = await inbox.sendToMany(targets, body, { urgency: "high" });
        for (const s of sent) {
          const unseen = missing.has(s.to);
          ctx.ui.notify(
            `Sent to ${s.to}. id=${s.id} (${s.delivered}).${unseen ? ` Warning: "${s.to}" has never been seen in this workspace — delivers only if a pitrix with that id starts.` : ""}`,
            unseen ? "warning" : "info",
          );
        }
      } catch (e) {
        ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
      }
    },
  });

  pi.registerCommand("/pitrix-suspend", {
    description: "Mark this pitrix On Hold: /pitrix-suspend [reason]",
    async handler(args, ctx) {
      if (!checkActive(store, ctx)) return;
      try {
        await suspendThread(store, args.trim() || null, ctx);
        ctx.ui.notify(
          `Pitrix suspended (On Hold)${store.holdReason ? `: ${store.holdReason}` : ""}. Inbox queues until resume.`,
          "info",
        );
      } catch (e) {
        ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
      }
    },
  });

  pi.registerCommand("/pitrix-resume", {
    description: "Resume this pitrix from On Hold back to Open",
    async handler(_args, ctx) {
      if (!checkActive(store, ctx)) return;
      try {
        if (!(await resumeThread(store, () => inbox.drainInbox(ctx), ctx))) {
          ctx.ui.notify(`Not on hold (state is ${store.state}).`, "warning");
          return;
        }
        ctx.ui.notify("Pitrix resumed (Open). Queued inbox drained.", "info");
      } catch (e) {
        ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
      }
    },
  });

  pi.registerCommand("/pitrix-reset", {
    description:
      "Clear all obligations, owed replies, and barriers across all threads. Use before shutdown for a clean slate.",
    async handler(args, ctx) {
      if (!checkActive(store, ctx)) return;
      try {
        await ctx.waitForIdle();
        const force = args.trim() === "--force";
        const threads = await store.listPcodes();
        const cleared: string[] = [];
        const skipped: { id: string; reason: string }[] = [];

        for (const pitrix of threads) {
          // Never reset the current pitrix unless --force is passed
          if (pitrix.id === store.pitrixId && !force) {
            skipped.push({ id: pitrix.id, reason: "current pitrix (use --force to include)" });
            continue;
          }

          const state = await store.adapter.loadPitrixState(pitrix.id);
          if (!state) {
            skipped.push({ id: pitrix.id, reason: "no state.json" });
            continue;
          }

          const obligations = state.obligations?.length ?? 0;
          const owed = state.owed?.length ?? 0;
          const barriers = state.barriers?.length ?? 0;

          if (obligations === 0 && owed === 0 && barriers === 0) {
            skipped.push({ id: pitrix.id, reason: "no debts to clear" });
            continue;
          }

          // Zero out all three debt arrays
          state.obligations = [];
          state.owed = [];
          state.barriers = [];
          state.updatedAt = new Date().toISOString();

          await store.adapter.savePitrixState(pitrix.id, state);
          cleared.push(
            `${pitrix.id} (obligations: ${obligations}, owed: ${owed}, barriers: ${barriers})`,
          );
        }

        const lines = [];
        if (cleared.length > 0) {
          lines.push(`Cleared ${cleared.length} pitrix(s):`);
          lines.push(...cleared.map(id => `  ${id}`));
        }
        if (skipped.length > 0) {
          lines.push(`Skipped ${skipped.length} pitrix(s):`);
          lines.push(...skipped.map(s => `  ${s.id}: ${s.reason}`));
        }
        if (lines.length === 0) {
          lines.push("No threads found with debts to clear.");
        }

        ctx.ui.notify(lines.join("\n"), cleared.length > 0 ? "info" : "warning");
      } catch (e) {
        ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
      }
    },
  });

  pi.registerCommand("/pitrix-models", {
    description:
      "Configure worker models: /pitrix-models (interactive) | /pitrix-models role model | /pitrix-models --reset",
    async handler(args, ctx) {
      if (!checkActive(store, ctx)) return;
      const modelsPath = join(ctx.cwd, ".pitrix", "models.json");
      const trimmed = args.trim();

      // --reset: delete file, notify defaults
      if (trimmed === "--reset") {
        if (existsSync(modelsPath)) {
          unlinkSync(modelsPath);
        }
        ctx.ui.notify("Cleared .pitrix/models.json — defaults restored.", "info");
        return;
      }

      // "role model" positional args → set directly (bypass selector)
      if (trimmed) {
        const parts = trimmed.split(/\s+/);
        if (parts.length < 2) {
          ctx.ui.notify(
            "Usage: /pitrix-models (interactive) | /pitrix-models role model | /pitrix-models --reset",
            "warning",
          );
          return;
        }
        const [role, model] = parts;
        let models: Record<string, string> = {};
        if (existsSync(modelsPath)) {
          try {
            models = JSON.parse(readFileSync(modelsPath, "utf8")) as Record<string, string>;
          } catch {
            ctx.ui.notify(
              `.pitrix/models.json exists but is invalid JSON — not overwriting.`,
              "error",
            );
            return;
          }
        }
        models[role] = model;
        try {
          writeFileSync(modelsPath, JSON.stringify(models, null, 2));
          ctx.ui.notify(`Set ${role} → ${model} in .pitrix/models.json.`, "info");
        } catch (e) {
          ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
        }
        return;
      }

      // No args → interactive selector (if UI) or text listing (no UI)
      if (!ctx.hasUI) {
        try {
          const models = readModelsConfig(modelsPath);
          const entries = Object.entries(models).filter(([k]) => k !== "theme");
          if (!entries.length) {
            ctx.ui.notify("No models configured (.pitrix/models.json absent or empty).", "info");
            return;
          }
          const lines = entries.map(([role, model]) => `  ${role}: ${model}`).join("\n");
          ctx.ui.notify(`Worker models:\n${lines}`, "info");
        } catch {
          ctx.ui.notify(`.pitrix/models.json exists but is invalid JSON.`, "error");
        }
        return;
      }

      // Interactive: validate JSON first, then enter selector loop
      try {
        // readModelsConfig throws on invalid JSON — validate before entering TUI
        readModelsConfig(modelsPath);
      } catch {
        ctx.ui.notify(
          `.pitrix/models.json exists but is invalid JSON — fix or use --reset.`,
          "error",
        );
        return;
      }
      try {
        const summary = await interactiveModelSelector(ctx, modelsPath);
        ctx.ui.notify(summary, "info");
      } catch (e) {
        ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
      }
    },
  });
}
