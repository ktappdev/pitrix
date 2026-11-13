import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { PitrixStore } from "../core/types";
import { compactEntry, splitJournalEntries } from "../journal";
import {
  formatIssues,
  issueJournalPath,
  readIssues,
  reportIssue,
} from "../../bin/issue-journal.mjs";
import { err } from "./shared";

/** The single journal surface. `action="report"` writes into the shared
 *  papercut log; `action="list"` reads it; `action="archive"` still reads a
 *  work journal written before this replaced the fork journal, so old threads
 *  are not lost. */
export function registerJournalTool(pi: ExtensionAPI, store: PitrixStore) {
  pi.registerTool({
    name: "pitrix_journal",
    label: "Pitrix Papercuts",
    description:
      "Report or list tool, harness, and setup friction in the shared .pitrix/issues.md papercut journal. Default: list open issues. At the end of a work run, review its session context and report observed problems, impact, workarounds, and help needed before your final report/response. Do not interrupt work to log nonblocking friction, and write nothing for a clean run. Do not report task progress, ordinary target bugs, or any secret/credential. Agents cannot mark issues solved; the operator uses /pitrix-journal solve. action=archive with a pitrix id reads an old work journal (read-only compatibility).",
    promptSnippet:
      "Review tool/harness/setup friction at the end of your work run and report actionable papercuts before finishing; clean run = no report. No work summaries or secrets. Escalate blockers immediately; defer nonblocking logging.",
    parameters: Type.Object({
      action: Type.Optional(
        Type.Union([Type.Literal("list"), Type.Literal("report"), Type.Literal("archive")]),
      ),
      id: Type.Optional(
        Type.String({
          description:
            "Issue id (PC-001) for list, or old pitrix id for archive. Legacy id-only calls read archives.",
        }),
      ),
      status: Type.Optional(
        Type.Union([Type.Literal("open"), Type.Literal("solved"), Type.Literal("all")]),
      ),
      title: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 200,
          description:
            "Report: short stable title. Reuse the title/area of an existing open issue to record a repeat.",
        }),
      ),
      area: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 100,
          description: "Report: affected tool, harness, or setup component.",
        }),
      ),
      problem: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 2000,
          description:
            "Report: observed failure, with concise evidence. No credentials, hashes, tokens, or loot.",
        }),
      ),
      impact: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 2000,
          description: "Report: why it mattered or what it blocked.",
        }),
      ),
      workaround: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
      help: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 2000,
          description: "Report: specific operator help needed, if any.",
        }),
      ),
      tail: Type.Optional(
        Type.Integer({
          minimum: 0,
          description:
            "Latest N matching issues/archive entries. Default 15; 0 for all (output is bounded).",
        }),
      ),
      lookbackMinutes: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
      compact: Type.Optional(
        Type.Boolean({ description: "One-line summaries by default; false for issue details." }),
      ),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      try {
        const action =
          params.action ?? (params.id && !/^PC-\d+$/.test(params.id) ? "archive" : "list");
        if (action === "report") {
          const { title, area, problem, impact, workaround, help } = params;
          if (!title || !area || !problem || !impact)
            throw new Error("Reporting requires title, area, problem, and impact.");
          const result = await reportIssue(
            ctx.cwd,
            { title, area, problem, impact, workaround, help },
            `${store.role} · ${store.pitrixId}`,
            signal,
          );
          return {
            content: [
              {
                type: "text" as const,
                text: `${result.repeated ? "Recorded repeat of" : "Reported"} ${result.id} in ${issueJournalPath(ctx.cwd)}. If blocking, also request the specific help needed from Morpheus/the operator.`,
              },
            ],
            details: { ok: true, ...result },
          };
        }
        if (action === "archive") {
          if (!params.id) throw new Error("archive requires a pitrix id.");
          if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(params.id))
            throw new Error("Invalid pitrix id.");
          if (!store.adapter.readJournal)
            throw new Error("This storage backend has no journal channel (legacy archive).");
          if (!(await store.threadExists(params.id)))
            throw new Error(`No pitrix "${params.id}" found. Call pitrix_list to see known ids.`);
          let entries = splitJournalEntries((await store.readJournal(params.id)) ?? "");
          if (params.lookbackMinutes) {
            const cutoff = Date.now() - params.lookbackMinutes * 60_000;
            entries = entries.filter(entry => {
              const stamp = /^<!--\s*(.+?)\s*-->/.exec(entry)?.[1];
              const ts = stamp ? Date.parse(stamp.replace(" ", "T") + ":00Z") : NaN;
              return !Number.isFinite(ts) || ts >= cutoff;
            });
          }
          const tail = params.tail ?? 15;
          if (tail > 0) entries = entries.slice(-tail);
          const journal =
            entries
              .map(entry => (params.compact === false ? entry : compactEntry(entry)))
              .join("\n") || "(no archived journal entries)";
          return {
            content: [
              {
                type: "text" as const,
                text: `Archived work journal for ${params.id}:\n\n${journal.slice(0, 24_000)}`,
              },
            ],
            details: { ok: true, id: params.id, journal },
          };
        }
        if (action !== "list")
          throw new Error(
            "action must be list, report, or archive; only the operator can solve issues.",
          );
        const issues = readIssues(ctx.cwd);
        const journal = formatIssues(issues, {
          ...params,
          status: params.status ?? (params.id ? "all" : "open"),
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `Papercut journal (${issueJournalPath(ctx.cwd)}):\n\n${journal}`,
            },
          ],
          details: { ok: true, journal },
        };
      } catch (error) {
        return { ...err(error instanceof Error ? error.message : String(error)), isError: true };
      }
    },
  });
}
