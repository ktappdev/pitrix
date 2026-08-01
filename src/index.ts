import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createPitrixStore } from "./state";
import { createInbox } from "./inbox";
import { registerLifecycle } from "./lifecycle";
import { registerTools } from "./tools/index";
import { registerCommands } from "./commands";
import { createConfiguredAdapter } from "./adapter/registry";

/** Extension entry point: register the CLI flags, build the configured
 *  storage adapter → store → inbox stack, and attach the three surfaces
 *  (lifecycle hooks, model-facing tools, human-facing slash commands). */
export default function (pi: ExtensionAPI) {
  pi.registerFlag("pitrix-id", {
    type: "string",
    description: "Stable id for this pitrix, used for cross-pitrix addressing (e.g. pitrix-b)",
  });
  pi.registerFlag("pitrix", {
    type: "boolean",
    description:
      "Shorthand for --pitrix-id coordinator. Use when you want the default coordinator role.",
  });
  pi.registerFlag("pitrix-parent", {
    type: "string",
    description: "Parent pitrix id, for Blocker escalation",
  });
  pi.registerFlag("pitrix-role", {
    type: "string",
    description:
      "Role label for this pitrix (e.g. dev, qa) — targetable via pitrix_send role:<role>",
  });
  pi.registerFlag("pitrix-journal", {
    type: "string",
    description:
      'Journal cadence: "turn", "done" (default, one entry per run at agent_end), or "off". Overrides .pitrix/models.json "journal-cadence" key.',
  });
  pi.registerFlag("pitrix-journal-model", {
    type: "string",
    description:
      'Model for journal fork entries (e.g. deepseek/deepseek-chat). Overrides .pitrix/models.json "journal" key. Default: the pitrix\'s own model — a pinned model must resolve on this machine or journaling fails.',
  });
  pi.registerFlag("pitrix-storage", {
    type: "string",
    description: 'Storage backend: "local" (default) or "restate"',
  });
  pi.registerFlag("pitrix-storage-url", {
    type: "string",
    description: "Backend connection URL (e.g. Restate ingress URL) — ignored by the local backend",
  });
  pi.registerFlag("pitrix-theme", {
    type: "string",
    description:
      "Theme to apply (built-in name like 'tokyo-night' or path to custom .json theme file)",
  });

  const adapter = createConfiguredAdapter(pi);
  const store = createPitrixStore(pi, adapter);
  const inbox = createInbox(store, pi);

  registerLifecycle(pi, store, inbox);
  registerTools(pi, store, inbox);
  registerCommands(pi, store, inbox);
}
