import { createHash } from "node:crypto";
import type { AuthMcpClientAccess } from "./auth.ts";
import { LINK_THREAD_HISTORY_PATH, LINK_THREAD_ITEM_PATH, LINK_THREAD_STREAM_PATH, PEER_LINK_CLIENT_PAIRING_PATH } from "./hub-peer-link-http.ts";
import { parseSharedPeerLinkInput, type HubSharedPeers, type SharedPeerLinkInput, type SharedPeerView } from "./hub-shared-peers.ts";
import type { TerminalClientSocket } from "./hub-terminals.ts";
import { PeerLinkFailure, readJson, withTimeout } from "./peer-link-client.ts";

/**
 * `peerLinks.*` for the environments shared by the whole Hub, answered from the Hub's own link, so a
 * person links, lists, unlinks and reads them whether or not any chat VM is awake. The answers are the
 * ones T3's own server gives (`PeerLinks`, `PeerClientPairing`, `PeerThreadRelay`).
 */

const PAIRING_TIMEOUT_MS = 20_000;
const READ_TIMEOUT_MS = 30_000;
/** T3 takes a linked thread's stream without a sign of life for this long as lost (the peer pings every 20 s). */
const STREAM_SILENCE_MS = 75_000;
/** One event of a linked thread: its first snapshot may hold a long chat. */
const STREAM_EVENT_MAX_CHARS = 64 * 1024 * 1024;

/** A subscription's options and the link route's names for them. `compactIds` is left out: only a T3 server undoes it. */
const STREAM_OPTIONS = {
  acceptCompactTurnItems: "compactTurnItems",
  acceptDedupedBodies: "dedupeBodies",
  acceptTextDeltas: "textDeltas",
  acceptCompactItemBodies: "compactItemBodies",
} as const;

export interface SharedPeerRpcDeps {
  beginOperation(ws: object, reqKey: string): { signal: AbortSignal; end: () => void };
  clientPermissions(clientId: string): readonly string[];
  /** How a person's device is named to the peer it is paired with. */
  clientLabel(clientId: string): string;
  sendChunk(socket: TerminalClientSocket, requestId: string | number, values: unknown[]): void;
  sendExitSuccess(socket: TerminalClientSocket, requestId: string | number, value: unknown): void;
  sendExitFail(socket: TerminalClientSocket, requestId: string | number, error: Record<string, unknown>): void;
}

export class HubSharedPeerRpc {
  streamSilenceMs = STREAM_SILENCE_MS;

  constructor(
    private readonly shared: HubSharedPeers,
    private readonly deps: SharedPeerRpcDeps,
  ) {}

  async link(ws: TerminalClientSocket, reqId: string | number, payload: Record<string, unknown>): Promise<void> {
    const op = this.deps.beginOperation(ws, String(reqId));
    const linked = await this.tryLink(parseSharedPeerLinkInput(payload)).finally(op.end);
    if (op.signal.aborted) return;
    if (linked instanceof PeerLinkFailure) this.deps.sendExitFail(ws, reqId, linkError(linked));
    else this.deps.sendExitSuccess(ws, reqId, linked);
  }

  /** The link made, or why it was not; an interrupted request does not undo it, as in T3. */
  async tryLink(input: SharedPeerLinkInput | undefined): Promise<SharedPeerView | PeerLinkFailure> {
    if (!input) return new PeerLinkFailure("pairing_rejected", "Linking needs an address, a pairing code and an access level.");
    try {
      return await this.shared.link(input);
    } catch (err) {
      if (err instanceof PeerLinkFailure) return err;
      console.error(`[hub] linking an environment failed: ${err instanceof Error ? err.message : String(err)}`);
      return new PeerLinkFailure("unreachable", "The environment could not be linked. Sentinel's log has details.");
    }
  }

  async unlink(ws: TerminalClientSocket, reqId: string | number, environmentId: string): Promise<void> {
    const op = this.deps.beginOperation(ws, String(reqId));
    try {
      const done = await this.shared.unlink(environmentId).finally(op.end);
      if (!op.signal.aborted) this.deps.sendExitSuccess(ws, reqId, done);
    } catch (err) {
      console.error(`[hub] unlinking an environment failed: ${err instanceof Error ? err.message : String(err)}`);
      this.deps.sendExitFail(ws, reqId, linkError(new PeerLinkFailure("storage", "The link could not be removed. Sentinel's log has details.")));
    }
  }

  /** A pairing code for the person's own device (`pairClient`) or for another link (`pairLink`), made by the peer. */
  async pair(ws: TerminalClientSocket, reqId: string | number, environmentId: string, linkAccess: AuthMcpClientAccess | undefined): Promise<void> {
    const op = this.deps.beginOperation(ws, String(reqId));
    try {
      const peer = this.shared.access(environmentId);
      if (!peer) return this.deps.sendExitFail(ws, reqId, linkError(new PeerLinkFailure("unknown_link", "This Hub is no longer linked to that environment.")));
      const { access, ...at } = peer;
      const unsupported = (reason: string) => this.deps.sendExitSuccess(ws, reqId, { type: "unsupported", ...at, reason });
      if (access !== "full-access") return unsupported("link_access");
      const capabilities = await this.shared.capabilities(environmentId);
      if (!capabilities) return unsupported("unreachable");
      if (capabilities.linkClientPairing !== true || (linkAccess && capabilities.linkPairingForLink !== true)) return unsupported("version");
      const clientId = ws.data.clientId ?? "";
      const clientLabel = Array.from(this.deps.clientLabel(clientId).trim() || "T3 Code client").slice(0, 80).join("");
      const body = linkAccess ? { scopes: [], clientLabel, link: { access: linkAccess } } : { scopes: [...this.deps.clientPermissions(clientId)], clientLabel };
      const res = await this.shared.request(environmentId, PEER_LINK_CLIENT_PAIRING_PATH, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: withTimeout(op.signal, PAIRING_TIMEOUT_MS),
      });
      const answer = (await readJson(res)) as { credential?: unknown; expiresAt?: unknown } | undefined;
      if (op.signal.aborted) return;
      if (res.status !== 200 || typeof answer?.credential !== "string" || typeof answer.expiresAt !== "string") return unsupported("refused");
      this.deps.sendExitSuccess(ws, reqId, { type: "credential", ...at, credential: answer.credential, expiresAt: answer.expiresAt });
    } catch (err) {
      if (op.signal.aborted) return;
      if (err instanceof PeerLinkFailure && err.reason !== "unreachable") this.deps.sendExitFail(ws, reqId, linkError(err));
      else this.deps.sendExitSuccess(ws, reqId, { type: "unsupported", ...this.placeOf(environmentId), reason: "unreachable" });
    } finally {
      op.end();
    }
  }

  private placeOf(environmentId: string): { environmentId: string; label: string; urls: string[] } {
    const peer = this.shared.access(environmentId);
    return { environmentId, label: peer?.label ?? environmentId, urls: peer?.urls ?? [] };
  }

  /** `subscribeThread`, `threadHistoryPage` and `threadItem` of a thread on the peer. */
  async readThread(ws: TerminalClientSocket, reqId: string | number, tag: string, environmentId: string, p: Record<string, unknown>): Promise<void> {
    const op = this.deps.beginOperation(ws, String(reqId));
    const label = this.shared.access(environmentId)?.label ?? null;
    const fail = (error: Record<string, unknown>) => {
      if (!op.signal.aborted) this.deps.sendExitFail(ws, reqId, error);
    };
    try {
      const query = new URLSearchParams({ thread: typeof p.threadId === "string" ? p.threadId : "" });
      const stream = tag === "peerLinks.subscribeThread";
      if (stream) {
        if (typeof p.ifSnapshotMatches === "string") query.set("ifSnapshotMatches", p.ifSnapshotMatches);
        for (const [option, name] of Object.entries(STREAM_OPTIONS)) if (p[option] === true) query.set(name, "1");
      } else if (tag === "peerLinks.threadHistoryPage") query.set("cursor", String(p.cursor ?? ""));
      else query.set("item", String(p.itemId ?? ""));
      const path = stream ? LINK_THREAD_STREAM_PATH : tag === "peerLinks.threadHistoryPage" ? LINK_THREAD_HISTORY_PATH : LINK_THREAD_ITEM_PATH;

      // A stream that goes silent is over; any other read has one bound for all of it
      const silence = new AbortController();
      const signal = stream ? AbortSignal.any([op.signal, silence.signal]) : withTimeout(op.signal, READ_TIMEOUT_MS);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const heard = () => {
        clearTimeout(timer);
        timer = setTimeout(() => silence.abort(), this.streamSilenceMs);
      };
      try {
        if (stream) heard();
        const res = await this.shared.request(environmentId, `${path}?${query}`, {
          method: "GET",
          headers: { accept: stream ? "text/event-stream" : "application/json" },
          signal,
        });
        if (res.status !== 200) {
          const body = (await readJson(res).catch(() => undefined)) as { error?: unknown } | undefined;
          return fail(threadStatusError(res.status, body?.error, label));
        }
        if (!stream) {
          const value = await res.json();
          if (!op.signal.aborted) this.deps.sendExitSuccess(ws, reqId, value);
          return;
        }
        for await (const values of threadEvents(res.body!, heard, typeof p.ifSnapshotMatches === "string" ? p.ifSnapshotMatches : undefined)) {
          if (op.signal.aborted) return;
          this.deps.sendChunk(ws, reqId, values);
        }
        // The peer ended it (it restarts, or the thread's machine went to sleep): the client opens it again
        fail(unreachableThread(label));
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      const ended = !this.shared.owns(environmentId) || (err instanceof PeerLinkFailure && err.reason !== "unreachable");
      if (!ended) return fail(unreachableThread(label));
      const reason = err instanceof PeerLinkFailure && (err.reason === "expired" || err.reason === "incompatible") ? err.reason : "unknown_link";
      fail(threadError(reason, label, err instanceof PeerLinkFailure ? err.message : "This Hub is no longer linked to the environment this thread is on."));
    } finally {
      op.end();
    }
  }
}

/**
 * The items of a linked thread's event stream, those that arrived together in one list. A snapshot goes
 * with its hash when the client keeps one to compare, and as `synchronized` when it is the one it has.
 */
export async function* threadEvents(body: ReadableStream<Uint8Array>, heard: () => void, ifSnapshotMatches?: string): AsyncGenerator<unknown[]> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const bytes of body as unknown as AsyncIterable<Uint8Array>) {
    heard();
    // A long snapshot comes in many pieces: only what is new is searched for an event's end
    const from = Math.max(0, pending.length - 1);
    pending += decoder.decode(bytes, { stream: true }).replaceAll("\r", "");
    if (pending.length > STREAM_EVENT_MAX_CHARS) throw new Error("the peer sent an event without an end");
    if (pending.indexOf("\n\n", from) < 0) continue;
    const events = pending.split("\n\n");
    pending = events.pop()!;
    const values: unknown[] = [];
    for (const event of events) {
      const data = event
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data) continue;
      let item: { kind?: unknown } | null;
      try {
        item = JSON.parse(data) as { kind?: unknown } | null;
      } catch {
        continue;
      }
      if (typeof item?.kind !== "string") continue;
      if (item.kind !== "snapshot" || ifSnapshotMatches === undefined) {
        values.push(item);
        continue;
      }
      const snapshotHash = createHash("sha256").update(data, "utf8").digest("hex");
      values.push(snapshotHash === ifSnapshotMatches ? { kind: "synchronized" } : { ...item, snapshotHash });
    }
    if (values.length > 0) yield values;
  }
}

function linkError(failure: PeerLinkFailure): Record<string, unknown> {
  return {
    _tag: "PeerLinkError",
    reason: failure.reason,
    message: failure.message,
    ...(failure.answeredAs !== undefined ? { answeredAs: failure.answeredAs } : {}),
  };
}

function threadError(reason: string, label: string | null, message: string): Record<string, unknown> {
  return { _tag: "PeerLinkThreadReadError", reason, label, message };
}

const unreachableThread = (label: string | null) => threadError("unreachable", label, `${label ?? "That environment"} did not answer.`);

/** T3's reading of a peer's refusal of a linked-thread read. */
function threadStatusError(status: number, error: unknown, label: string | null): Record<string, unknown> {
  const name = label ?? "that environment";
  if (status === 404 && error === "thread_not_found") return threadError("thread_not_found", label, `That thread is no longer on ${name}.`);
  if (status === 404) {
    return threadError("incompatible", label, `${name} runs a T3 Code version that does not share its threads over a link. Update it to read its threads from here.`);
  }
  if (status === 401 || status === 403) {
    return threadError(
      "rejected",
      label,
      error === "linked_environments_off"
        ? `${name} has linked environments turned off. If it runs an older T3 Code version, update it or turn them on in its Settings → Labs.`
        : `${name} refused the read. Its link may have been revoked there; link it again.`,
    );
  }
  return unreachableThread(label);
}
