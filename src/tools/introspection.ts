import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { PitrixStore } from "../core/types";
import { barrierLines, formatThreadLine, obligationLines, owedLines } from "../core/format";
import { issueSummary } from "../../bin/issue-journal.mjs";
import { registerJournalTool } from "./journal";

/** Read-only tools: this pitrix's status, the workspace roster, and the
 *  shared papercut journal. */
export function registerIntrospectionTools(pi: ExtensionAPI, store: PitrixStore) {
  pi.registerTool({
    name: "pitrix_status",
    label: "Pitrix Status",
    description:
      "Read this pitrix's coordination state, owed-reply ids, and open papercut count. Use this to recover coordination context after a compaction — the journal is not a work diary, so task context comes from your conversation and the request envelope.",
    promptSnippet:
      "Read this pitrix's coordination state, owed-reply ids, and open papercut count.",
    parameters: Type.Object({
      // Kept so callers written against the old work-journal status do not
      // hard-fail. Work summaries no longer live here.
      tail: Type.Optional(Type.Number({ description: "Deprecated; use pitrix_journal." })),
      lookbackMinutes: Type.Optional(
        Type.Number({ description: "Deprecated; use pitrix_journal." }),
      ),
      compact: Type.Optional(Type.Boolean({ description: "Deprecated; use pitrix_journal." })),
    }),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const papercuts = issueSummary(ctx.cwd);
      // Build status header — only include sections that have content, so
      // an idle pitrix doesn't get six "none" lines of noise.
      const sections: string[] = [
        `Id: ${store.pitrixId}`,
        `Role: ${store.role ?? "-"}`,
        `State: ${store.state}${store.holdReason ? ` (${store.holdReason})` : ""}`,
        `Status: ${store.status}`,
      ];
      if (store.barriers.length) sections.push(`Barriers:${barrierLines(store.barriers)}`);
      if (store.obligations.length)
        sections.push(`Obligations:${obligationLines(store.obligations)}`);
      if (store.owed.length) sections.push(`Owed replies:${owedLines(store.owed)}`);
      return {
        content: [
          {
            type: "text" as const,
            text: `${sections.join("\n")}\n\n${papercuts} (pitrix_journal to view).`,
          },
        ],
        details: {
          id: store.pitrixId,
          role: store.role,
          state: store.state,
          status: store.status,
          holdReason: store.holdReason,
          obligations: store.obligations,
          owed: store.owed,
          barriers: store.barriers,
        },
      };
    },
  });

  pi.registerTool({
    name: "pitrix_list",
    label: "Pitrix List",
    description:
      "List all known threads sharing this workspace and their last known state. Use this to find a valid `to` id before calling pitrix_send.",
    promptSnippet:
      "List all pitrixes in the workspace and their last known state (find a valid `to` id before pitrix_send).",
    parameters: Type.Object({}),
    async execute() {
      const threads = await store.listPcodes();
      const lines = threads.map(formatThreadLine);
      return {
        content: [
          {
            type: "text" as const,
            text: lines.length ? lines.join("\n") : "(no other threads found)",
          },
        ],
        details: { threads },
      };
    },
  });

  registerJournalTool(pi, store);
}
