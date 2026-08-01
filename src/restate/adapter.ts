import { connect } from "@restatedev/restate-sdk-clients";
import type { StateFile, Envelope, PitrixSummary } from "../core/types";
import { toSummary } from "../core/types";
import type { StorageAdapter, JournalAdapter } from "../adapter/types";
import type { PitrixObjectApi, PitrixRegistryApi } from "./service";

const PitrixObjectRef = { name: "Pitrix" } as PitrixObjectApi;
const RegistryRef = { name: "PitrixRegistry" } as PitrixRegistryApi;

const POLL_MS = 2000;

/** Client-side adapter — the `pi` process is a Restate *ingress client*, not
 *  a hosted handler. All storage/mailbox operations become RPCs into the
 *  `Pitrix`/`PitrixRegistry` virtual objects defined in ./service.ts (run
 *  separately via `npm run restate:serve`, registered with a self-hosted
 *  `restate-server`). See README.md "Running with the Restate adapter".
 *
 *  deliverAfter needs no client-side machinery here: the service holds
 *  future envelopes out of drainInbox until due, and its own durable delayed
 *  self-invocation revives a stopped pitrix when one comes due. */
export function createRestateAdapter(opts: { url?: string }): StorageAdapter & JournalAdapter {
  const ingress = connect({ url: opts.url ?? "http://localhost:8080" });
  const pitrix = (id: string) => ingress.objectClient(PitrixObjectRef, id);

  return {
    async configure() {
      // No local root — each pitrix is addressed by id against the ingress
      // URL, not a cwd-scoped directory.
    },

    async loadPitrixState(pitrixId: string): Promise<StateFile | undefined> {
      return (await pitrix(pitrixId).loadPitrixState()) ?? undefined;
    },

    async savePitrixState(pitrixId: string, state: StateFile) {
      await pitrix(pitrixId).savePitrixState(state);
    },

    async appendJournal(pitrixId: string, entry: string) {
      await this.acquireJournalLock(pitrixId);
      try {
        await pitrix(pitrixId).appendJournal(entry);
      } finally {
        await this.releaseJournalLock(pitrixId);
      }
    },

    async readJournal(pitrixId: string): Promise<string | undefined> {
      return (await pitrix(pitrixId).readJournal()) ?? undefined;
    },

    async setJournal(pitrixId: string, content: string) {
      await this.acquireJournalLock(pitrixId);
      try {
        await pitrix(pitrixId).setJournal(content);
      } finally {
        await this.releaseJournalLock(pitrixId);
      }
    },

    async deleteJournal(pitrixId: string) {
      await this.acquireJournalLock(pitrixId);
      try {
        await pitrix(pitrixId).setJournal("");
      } finally {
        await this.releaseJournalLock(pitrixId);
      }
    },

    // Restate virtual object already serializes per-key — the journal
    // mutations are atomic in the service's own journal key, so no client-
    // side lock is needed (and none could be observed by the service anyway).
    async acquireJournalLock(_threadId: string) {
      // no-op: restate virtual object serializes per-key
    },

    async releaseJournalLock(_threadId: string) {
      // no-op
    },

    async listPcodes(): Promise<PitrixSummary[]> {
      const ids = await ingress.objectClient(RegistryRef, "all").list();
      const out: PitrixSummary[] = [];
      for (const id of ids) {
        const s = await pitrix(id).loadPitrixState();
        if (s) out.push(toSummary(s));
      }
      return out;
    },

    async threadExists(pitrixId: string): Promise<boolean> {
      return (await pitrix(pitrixId).loadPitrixState()) != null;
    },

    async countQueued(pitrixId: string): Promise<number> {
      return (await pitrix(pitrixId).countQueued()) ?? 0;
    },

    async enqueueMessage(message: Envelope) {
      await pitrix(message.to).enqueueMessage(message);
    },

    async drainInbox(pitrixId: string): Promise<Envelope[]> {
      return pitrix(pitrixId).drainInbox();
    },

    // Restate is transactional: drainInbox atomically removes messages from
    // the persistent queue, so a crash after drain is no worse than a crash
    // before — the RPC either committed or it didn't. No claimed/ staging needed.
    async finalizeDrain(_threadId: string) {
      // no-op: at-most-once is inherent in the RPC transaction boundary
    },

    watchInbox(_threadId: string, cb: () => void): () => void {
      // No push-based watch across a network boundary — poll instead. Worse
      // live-latency than local fs.watch, same durability guarantee (the
      // cold-start drain at session_start is what actually guarantees
      // delivery, same as the local backend).
      const timer = setInterval(cb, POLL_MS);
      return () => clearInterval(timer);
    },
  };
}
