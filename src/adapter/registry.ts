import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLocalFsAdapter } from "./local-fs";
import type { PitrixAdapter } from "./types";
import { createRestateAdapter } from "../restate/adapter";

export interface AdapterOptions {
  /** Backend-specific connection target, e.g. a Restate ingress URL. */
  url?: string;
}

export type AdapterFactory = (opts: AdapterOptions) => PitrixAdapter;

/** Backend registry — the pluggability point for pitrix's storage
 *  layer. Adding a new backend (Temporal, etc.) means writing one factory
 *  and registering it here; nothing else in src/ needs to change. */
export const adapterRegistry: Record<string, AdapterFactory> = {
  local: () => createLocalFsAdapter(),
  restate: opts => createRestateAdapter(opts),
};

/** Resolve the configured backend from CLI flags: `--pitrix-storage
 *  <name>` (default "local") and `--pitrix-storage-url <url>`. */
export function createConfiguredAdapter(pi: ExtensionAPI): PitrixAdapter {
  const name = pi.getFlag("pitrix-storage");
  const backend = typeof name === "string" && name ? name : "local";
  const factory = adapterRegistry[backend];
  if (!factory) {
    const known = Object.keys(adapterRegistry).join(", ");
    throw new Error(`Unknown --pitrix-storage "${backend}". Known backends: ${known}.`);
  }
  const url = pi.getFlag("pitrix-storage-url");
  return factory({ url: typeof url === "string" && url ? url : undefined });
}
