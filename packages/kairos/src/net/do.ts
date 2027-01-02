// kairos/net/do — Cloudflare Durable Objects WebSocket Hibernation room (0 cloud runtime deps, compiles with tsconfig.core.json AND @cloudflare/workers-types!).

import { Schema } from "effect";
import { controllerId, type ControllerId } from "../protocol/ids.ts";
import type { World } from "../sim/world.ts";
import { decodeWorldState } from "./_codec.ts";
import { makeTickPump } from "./_pump.ts";
import { makeHost, NetProjectionError, type NetHost, type NetHostViewOptions, type NetPeer, type NetSession } from "./host.ts";

export interface DurableRoomSocket extends NetPeer {
  readonly readyState: number;
}

export interface DurableRoomStorage {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown, options?: { readonly allowUnconfirmed?: boolean }): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(atMs: number, options?: { readonly allowUnconfirmed?: boolean }): Promise<void>;
}

export interface DurableRoomState {
  readonly id: { readonly name?: string };
  acceptWebSocket(socket: DurableRoomSocket, tags?: ReadonlyArray<string>): void;
  getWebSockets(tag?: string): ReadonlyArray<DurableRoomSocket>;
  readonly storage: DurableRoomStorage;
}

export interface DurableRoomOptions<Env> {
  readonly world: () => World;
  readonly session: NetSession;
  readonly build: string;
  readonly maxPeers?: number;
  /** Optional seat-filtered authoritative projection mode (NEVER sends `world.save()` over WebSocket; DO storage still checkpoints `world.save()`). */
  readonly view?: NetHostViewOptions;
  /** Interval in seconds between unconfirmed WorldState storage checkpoints + lobby heartbeats (default 30s). */
  readonly checkpointSec?: number;
  /** How long a saved world stays in storage after the last checkpoint/idle before `alarm()` deletes it (default 30 min). */
  readonly retainMs?: number;
  /** Disconnect silent/half-open seated peers after N seconds without client traffic (default 90s; 0 disables). */
  readonly peerTimeoutSec?: number;
  /** Close unauthenticated sockets that fail to send `hello` within N ms (default 10s). */
  readonly helloTimeoutMs?: number;
  /** Optional room -> lobby reporter called on peer count changes and at every checkpoint heartbeat. */
  readonly onPeers?: (env: Env, code: string, peers: number) => Promise<void> | void;
  readonly onError: (error: unknown) => void;
  /** Optional pair factory for headless local testing without patching global `WebSocketPair`. */
  readonly createPair?: () => readonly [client: DurableRoomSocket, server: DurableRoomSocket];
}

export interface DurableRoom {
  fetch(request: { readonly headers: { get(name: string): string | null } }): Promise<{ readonly status: number }>;
  webSocketMessage(socket: DurableRoomSocket, message: unknown): void;
  webSocketClose(socket: DurableRoomSocket): void;
  webSocketError(socket: DurableRoomSocket): void;
  alarm(): Promise<void>;
}

// Module-local Workers globals so this file needs neither DOM, Bun, nor @cloudflare/workers-types.
declare const WebSocketPair: new () => { readonly 0: DurableRoomSocket; readonly 1: DurableRoomSocket };
declare const Response: new (body: string | null, init: { readonly status: number; readonly webSocket?: DurableRoomSocket }) => { readonly status: number };
declare function setInterval(run: () => void, ms: number): unknown;
declare function clearInterval(timer: unknown): void;
declare function setTimeout(run: () => void, ms: number): unknown;
declare function clearTimeout(timer: unknown): void;

const WORLD_KEY = "kairos.world";
const SEATS_KEY = "kairos.seats";
const OPEN = 1;
const CLOSED = 3;

const SavedSeatsSchema = Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 0xffff_ffff })));
const decodeSavedSeatsRaw = Schema.decodeUnknownSync(SavedSeatsSchema);

function decodeSavedSeats(raw: unknown): ReadonlyArray<ControllerId> {
  if (raw === undefined) return [];
  return decodeSavedSeatsRaw(raw).map((c) => controllerId(c));
}

interface LiveRoom {
  readonly host: NetHost;
  readonly world: World;
  readonly bootTick: number;
  timer: unknown;
  savedTick: number;
  peers: number;
}

export function makeDurableRoom<Env>(options: DurableRoomOptions<Env>): new (state: DurableRoomState, env: Env) => DurableRoom {
  const retainMs = Math.max(1000, options.retainMs ?? 30 * 60_000);
  const checkpointSec = Math.max(1, options.checkpointSec ?? 30);
  const peerTimeoutSec = Math.max(0, options.peerTimeoutSec ?? 90);
  const helloTimeoutMs = Math.max(50, options.helloTimeoutMs ?? 10_000);
  const maxPeers = Math.max(1, Math.min(64, Math.floor(options.maxPeers ?? 8)));
  const maxSockets = maxPeers * 2;
  const openPair = options.createPair ?? ((): readonly [DurableRoomSocket, DurableRoomSocket] => {
    const pair = new WebSocketPair();
    return [pair[0], pair[1]];
  });

  return class implements DurableRoom {
    readonly #state: DurableRoomState;
    readonly #env: Env;
    readonly #helloTimers = new Map<DurableRoomSocket, unknown>();
    #live: LiveRoom | undefined;
    #booting: Promise<LiveRoom> | undefined;

    constructor(state: DurableRoomState, env: Env) {
      this.#state = state;
      this.#env = env;
      // Any WebSocket surviving an eviction/restart lost its in-memory seat: ask it to reconnect cleanly.
      for (const socket of state.getWebSockets()) {
        if (socket.readyState !== CLOSED) socket.close(1012, "restarted");
      }
    }

    #armHelloDeadline(socket: DurableRoomSocket): void {
      const handle = setTimeout(() => {
        this.#helloTimers.delete(socket);
        if (socket.readyState !== CLOSED) socket.close(4008, "hello_timeout");
      }, helloTimeoutMs);
      this.#helloTimers.set(socket, handle);
    }

    #clearHelloDeadline(socket: DurableRoomSocket): void {
      const handle = this.#helloTimers.get(socket);
      if (handle === undefined) return;
      this.#helloTimers.delete(socket);
      clearTimeout(handle);
    }

    async #boot(): Promise<LiveRoom> {
      if (this.#live !== undefined) return this.#live;
      if (this.#booting !== undefined) return this.#booting;
      this.#booting = (async () => {
        const [saved, savedSeats] = await Promise.all([
          this.#state.storage.get(WORLD_KEY),
          this.#state.storage.get(SEATS_KEY),
        ]);
        const restoredWorld = this.#restored(saved);
        const world = restoredWorld ?? options.world();
        const reclaimControllers = restoredWorld === undefined ? [] : this.#decodeSeatsSafe(savedSeats);
        const peerTimeoutTicks = peerTimeoutSec > 0 ? Math.max(1, Math.round(peerTimeoutSec / world.clock.fixedDt)) : 0;
        const host = makeHost({
          world,
          session: options.session,
          build: options.build,
          maxPeers,
          peerTimeoutTicks,
          ...(reclaimControllers.length === 0 ? {} : { reclaimControllers }),
          ...(options.view === undefined ? {} : { view: options.view }),
        });
        const live: LiveRoom = { host, world, bootTick: host.tick, timer: undefined, savedTick: host.tick, peers: 0 };
        this.#live = live;
        return live;
      })();
      try {
        return await this.#booting;
      } finally {
        this.#booting = undefined;
      }
    }

    #decodeSeatsSafe(raw: unknown): ReadonlyArray<ControllerId> {
      try {
        return decodeSavedSeats(raw);
      } catch (error: unknown) {
        options.onError(error);
        return [];
      }
    }

    #restored(saved: unknown): World | undefined {
      if (saved === undefined) return undefined;
      const world = options.world();
      try {
        world.restore(decodeWorldState(saved));
        return world;
      } catch (error: unknown) {
        options.onError(error);
        return undefined;
      }
    }

    #track(work: Promise<unknown>): void {
      work.catch(options.onError);
    }

    #reportPeers(peers: number): void {
      const cb = options.onPeers;
      if (cb === undefined) return;
      // Wrap in async IIFE so even a synchronous throw inside onPeers is routed to onError instead of killing #tick!
      this.#track((async () => { await cb(this.#env, this.#state.id.name ?? "", peers); })());
    }

    #save(live: LiveRoom): void {
      // Save BEFORE bumping savedTick so a throwing world.save() never bypasses the crash-loop guard!
      const saved = live.world.save();
      const seated = live.host.seatedControllers;
      live.savedTick = live.host.tick;
      this.#track(this.#state.storage.put(WORLD_KEY, saved, { allowUnconfirmed: true }));
      this.#track(this.#state.storage.put(SEATS_KEY, seated, { allowUnconfirmed: true }));
      this.#track(this.#state.storage.setAlarm(Date.now() + retainMs, { allowUnconfirmed: true }));
    }

    #start(live: LiveRoom): void {
      if (live.timer !== undefined || live.host.idle) return;
      this.#track(this.#state.storage.setAlarm(Date.now() + retainMs, { allowUnconfirmed: true }));
      const pump = makeTickPump(live.host, Date.now());
      live.timer = setInterval(() => { this.#tick(live, pump); }, Math.max(4, Math.floor(live.host.fixedDt * 500)));
    }

    #tick(live: LiveRoom, pump: (nowMs: number) => number): void {
      try {
        pump(Date.now());
        const peersChanged = live.host.peerCount !== live.peers;
        if (peersChanged) {
          live.peers = live.host.peerCount;
          this.#reportPeers(live.peers);
        }
        if (live.host.idle) {
          clearInterval(live.timer);
          live.timer = undefined;
          this.#save(live);
        } else if ((live.host.tick - live.savedTick) * live.host.fixedDt >= checkpointSec) {
          this.#save(live);
          // Heartbeat lobby on every checkpoint so steady active rooms never age out of live listings!
          if (!peersChanged) this.#reportPeers(live.peers);
        }
      } catch (error: unknown) {
        clearInterval(live.timer);
        live.timer = undefined;
        this.#live = undefined;
        options.onError(error);
        live.host.closeAll(1011, "room_error");
        // On NetProjectionError, the authoritative World is healthy -> persist progress before tearing down so zero ticks are lost!
        if (error instanceof NetProjectionError) {
          try { this.#save(live); } catch (saveErr: unknown) { options.onError(saveErr); }
        } else if (live.savedTick === live.bootTick) {
          // Failed before one good checkpoint since boot -> drop corrupt saved World so the DO cannot crash-loop!
          this.#track(this.#state.storage.delete(WORLD_KEY));
          this.#track(this.#state.storage.delete(SEATS_KEY));
        }
        if (live.peers !== 0) this.#reportPeers(0);
      }
    }

    async fetch(request: { readonly headers: { get(name: string): string | null } }): Promise<{ readonly status: number }> {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
      // Count only OPEN sockets (readyState === 1) so closing sockets cannot starve incoming players!
      const openSockets = this.#state.getWebSockets().filter((s) => s.readyState === OPEN).length;
      if (openSockets >= maxSockets) return new Response(null, { status: 503 });
      await this.#boot();
      const [client, server] = openPair();
      this.#state.acceptWebSocket(server);
      this.#armHelloDeadline(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    webSocketMessage(socket: DurableRoomSocket, message: unknown): void {
      this.#clearHelloDeadline(socket);
      const live = this.#live;
      if (live === undefined) {
        if (socket.readyState !== CLOSED) socket.close(1012, "restarted");
        return;
      }
      if (typeof message !== "string") {
        live.host.disconnect(socket);
        if (socket.readyState !== CLOSED) socket.close(4000, "text_frames_only");
        return;
      }
      live.host.receive(socket, message);
      this.#start(live);
    }

    webSocketClose(socket: DurableRoomSocket): void {
      this.#clearHelloDeadline(socket);
      this.#live?.host.disconnect(socket);
      // Always reply 1000 (never echo reserved RFC 6455 codes 1004/1005/1006/1015).
      if (socket.readyState !== CLOSED) socket.close(1000, "bye");
    }

    webSocketError(socket: DurableRoomSocket): void {
      this.#clearHelloDeadline(socket);
      this.#live?.host.disconnect(socket);
    }

    async alarm(): Promise<void> {
      const hasOpenSocket = this.#state.getWebSockets().some((s) => s.readyState === OPEN);
      if (this.#live?.timer !== undefined || hasOpenSocket || this.#booting !== undefined) {
        await this.#state.storage.setAlarm(Date.now() + retainMs);
        return;
      }
      this.#live = undefined;
      await this.#state.storage.delete(WORLD_KEY);
      await this.#state.storage.delete(SEATS_KEY);
    }
  };
}
