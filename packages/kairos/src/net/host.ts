// kairos/net/host — Runtime-agnostic authoritative NetHost (lockstep OR seat-filtered view projection, strict FIFO global intent budget, ping/pong RTT, peerTimeoutTicks, DO hibernation `idle`, zero ghost entities!).

import { controllerId, seqNo, type ControllerId, type SimTick } from "../protocol/ids.ts";
import type { Intent, IntentEnvelope } from "../protocol/intent.ts";
import type { ClientNetMessage, HostNetMessage, HostViewNetMessage } from "../protocol/net.ts";
import type { WorldState } from "../protocol/state.ts";
import { makeProjectWorldView } from "../sim/_world_internal.ts";
import type { ProjectWorldView } from "../sim/plugin.ts";
import type { World } from "../sim/world.ts";
import { applyTickBundle, type NetSession } from "./_apply.ts";
import { decodeClientMessage, encodeNetMessage } from "./_codec.ts";
import { encodeBoundedHostMessage } from "./_view_codec.ts";

export type { NetSession };

/** Minimal runtime-agnostic socket contract (fits Bun ServerWebSocket, Cloudflare Durable Object WebSocket & in-memory peers structurally!). */
export interface NetPeer {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** Raised when `NetHostOptions.view.project` / `events` fails or exceeds wire size cap (kept distinct from sim errors so Durable Objects never wipe saved Worlds on a presentation bug!). */
export class NetProjectionError extends Error {
  override readonly name = "NetProjectionError";
}

export interface NetHostViewOptions {
  /** Seat-filtered authoritative state projection (read-only World view; MUST return a defined JSON-serializable value). */
  readonly project: (world: ProjectWorldView, seat: ControllerId) => unknown;
  /** Optional per-tick seat-filtered event projection (omitted from wire frame when empty). */
  readonly events?: (world: ProjectWorldView, seat: ControllerId) => ReadonlyArray<unknown>;
}

export interface NetHostOptions {
  readonly world: World;
  readonly session: NetSession;
  readonly build: string;
  readonly maxPeers?: number;
  /** Broadcast authoritative post-step StateHash every N ticks in lockstep mode (default 60; 0 disables; never sent in `view` mode). */
  readonly hashEvery?: number;
  /** Disconnect silent/half-open peers after N ticks without any valid client message (default 0 = disabled). */
  readonly peerTimeoutTicks?: number;
  /** Enables seat-filtered authoritative projection mode (NEVER sends `world.save()`, `hash`, or other seats' intents over the wire!). */
  readonly view?: NetHostViewOptions;
  /** Optional list of previously host-allocated network seats to reclaim via `session.leave` on the next step (used by Durable Object wake-up; never touches non-network AI/NPC possessions!). */
  readonly reclaimControllers?: ReadonlyArray<ControllerId>;
}

export interface NetHost {
  readonly peerCount: number;
  /** True only when zero peers are connected AND zero pending leaves remain (safe to pause/save for Durable Object hibernation!). */
  readonly idle: boolean;
  readonly fixedDt: number;
  readonly tick: SimTick;
  readonly controllers: ReadonlyArray<ControllerId>;
  /** All network-allocated controllers currently present in the World (joined peers plus pending leaves; persisted by Durable Objects for clean hibernation reclaim). */
  readonly seatedControllers: ReadonlyArray<ControllerId>;
  receive(peer: NetPeer, data: string): void;
  disconnect(peer: NetPeer): void;
  /** Advances the authoritative World by 1 deterministic tick and broadcasts TickBundles (lockstep) or seat-filtered Views (`view` mode). */
  step(): void;
  closeAll(code?: number, reason?: string): void;
}

interface QueuedPeerIntent {
  readonly intent: Intent;
  readonly bufferTicks?: number;
}

interface PeerSeat {
  readonly peer: NetPeer;
  readonly controller: ControllerId;
  readonly inbox: QueuedPeerIntent[];
  active: boolean;
  joined: boolean;
  resyncRequested: boolean;
  lastResyncTick: number;
  lastHeardTick: number;
  pingsThisStep: number;
}

const MAX_INTENTS_PER_PEER_PER_TICK = 32;
const MAX_GLOBAL_INTENTS_PER_TICK = 480;
const MAX_PEER_INBOX = 256;
const MAX_PINGS_PER_STEP = 8;
const RESYNC_MIN_INTERVAL_TICKS = 60;

// Strict FIFO drain (preserves press -> release order even under lag bursts, and enforces per-peer + global caps under IntentScheduler's 512 limit!).
function drainPeerInboxFifo(seat: PeerSeat, tick: SimTick, limit: number, nextSeq: () => number, out: IntentEnvelope[]): void {
  const takeCount = Math.min(seat.inbox.length, limit);
  if (takeCount <= 0) return;
  for (let i = 0; i < takeCount; i += 1) {
    const item = seat.inbox[i];
    if (item === undefined) continue;
    out.push({
      tick,
      controller: seat.controller,
      seq: seqNo(nextSeq()),
      intent: item.intent,
      ...(item.bufferTicks === undefined ? {} : { bufferTicks: item.bufferTicks }),
    });
  }
  seat.inbox.splice(0, takeCount);
}

function isHelloCompatible(
  msg: Extract<ClientNetMessage, { readonly t: "hello" }>,
  options: NetHostOptions,
): boolean {
  if (msg.build !== options.build) return false;
  if (options.view !== undefined) return msg.mode === "view";
  if (msg.mode === "view") return false;
  return msg.fingerprint === options.world.fingerprint && msg.fixedDt === options.world.clock.fixedDt;
}

function projectSeatFrames(
  viewOpts: NetHostViewOptions,
  roView: ProjectWorldView,
  tick: SimTick,
  seats: ReadonlyArray<PeerSeat>,
): ReadonlyArray<{ readonly seat: PeerSeat; readonly payload: string }> {
  const frames: Array<{ readonly seat: PeerSeat; readonly payload: string }> = [];
  for (const seat of seats) {
    if (!seat.joined || !seat.active) continue;
    const projected = viewOpts.project(roView, seat.controller);
    const serializedView: unknown = JSON.stringify(projected);
    if (projected === undefined || typeof serializedView !== "string") {
      throw new NetProjectionError("NetHost view.project() returned undefined or non-JSON-serializable value");
    }
    const evs = viewOpts.events?.(roView, seat.controller);
    const msg: HostViewNetMessage = {
      t: "view",
      controller: seat.controller,
      tick,
      view: projected,
      ...(evs !== undefined && evs.length > 0 ? { events: evs } : {}),
    };
    frames.push({ seat, payload: encodeBoundedHostMessage(msg) });
  }
  return frames;
}

export function makeHost(options: NetHostOptions): NetHost {
  const maxPeers = Math.max(1, Math.min(64, Math.floor(options.maxPeers ?? 8)));
  const hashEvery = Math.max(0, Math.floor(options.hashEvery ?? 60));
  const peerTimeoutTicks = Math.max(0, Math.floor(options.peerTimeoutTicks ?? 0));
  const viewOpts = options.view;
  const roView = viewOpts === undefined ? undefined : makeProjectWorldView(options.world);
  const seats = new Map<NetPeer, PeerSeat>();
  const pendingLeaves = new Set<ControllerId>();

  // Advance nextCtrl past all existing possessions (AI/NPC/simulation controllers + reclaimed network seats) without touching non-network possessions!
  const existingPossessions = options.world.intents.possession.save();
  let maxCtrl = existingPossessions.reduce((m, [c]) => Math.max(m, c), 0);
  for (const c of options.reclaimControllers ?? []) {
    if (c > maxCtrl) maxCtrl = c;
    pendingLeaves.add(c);
  }
  const seqRef = { next: 0, nextCtrl: maxCtrl + 1 };

  const allocSeq = (): number => {
    const s = seqRef.next;
    seqRef.next = s === 0xffff_ffff ? 0 : s + 1;
    return s;
  };

  function dropPeer(peer: NetPeer): void {
    const seat = seats.get(peer);
    if (seat === undefined) return;
    seats.delete(peer);
    seat.active = false;
    seat.inbox.length = 0;
    if (seat.joined) pendingLeaves.add(seat.controller);
  }

  function safeSend(seat: PeerSeat, payload: string): void {
    try {
      seat.peer.send(payload);
    } catch {
      try { seat.peer.close(1011, "send_failed"); } catch { /* ignore */ }
      dropPeer(seat.peer);
    }
  }

  function closeAll(code = 1000, reason = "host_closed"): void {
    for (const seat of Array.from(seats.values())) {
      seat.active = false;
      if (seat.joined) pendingLeaves.add(seat.controller);
      try { seat.peer.close(code, reason); } catch { /* ignore */ }
    }
    seats.clear();
  }

  function handleHello(peer: NetPeer, msg: Extract<ClientNetMessage, { readonly t: "hello" }>): void {
    const existing = seats.get(peer);
    if (existing !== undefined) {
      existing.lastHeardTick = options.world.clock.tick;
      if (existing.joined && viewOpts === undefined) existing.resyncRequested = true;
      return;
    }
    if (!isHelloCompatible(msg, options)) {
      peer.close(4001, viewOpts === undefined ? "build_or_schema_mismatch" : "build_or_mode_mismatch");
      return;
    }
    if (seats.size >= maxPeers) {
      peer.close(4002, "session_full");
      return;
    }
    const ctrl = controllerId(seqRef.nextCtrl);
    seqRef.nextCtrl += 1;
    seats.set(peer, {
      peer,
      controller: ctrl,
      inbox: [],
      active: true,
      joined: false,
      resyncRequested: false,
      lastResyncTick: -1000,
      lastHeardTick: options.world.clock.tick,
      pingsThisStep: 0,
    });
  }

  function handlePing(seat: PeerSeat, ts: number): void {
    seat.pingsThisStep += 1;
    if (seat.pingsThisStep > MAX_PINGS_PER_STEP) {
      try { seat.peer.close(4004, "ping_flood"); } catch { /* ignore */ }
      dropPeer(seat.peer);
      return;
    }
    safeSend(seat, encodeNetMessage({ t: "pong", ts }));
  }

  function pruneSilentPeers(tick: SimTick): void {
    if (peerTimeoutTicks <= 0) return;
    for (const seat of Array.from(seats.values())) {
      if (tick - seat.lastHeardTick >= peerTimeoutTicks) {
        try { seat.peer.close(4008, "peer_timeout"); } catch { /* ignore */ }
        dropPeer(seat.peer);
      }
    }
  }

  function sendLockstepWelcomesAndResyncs(tick: SimTick): ReadonlyArray<PeerSeat> {
    const joiners: PeerSeat[] = [];
    const resyncers: PeerSeat[] = [];
    for (const seat of seats.values()) {
      if (!seat.joined) joiners.push(seat);
      else if (seat.resyncRequested && tick - seat.lastResyncTick >= RESYNC_MIN_INTERVAL_TICKS) resyncers.push(seat);
    }
    if (joiners.length === 0 && resyncers.length === 0) return [];
    const state: WorldState = options.world.save();
    for (const seat of joiners) safeSend(seat, encodeNetMessage({ t: "welcome", controller: seat.controller, state }));
    for (const seat of resyncers) {
      seat.resyncRequested = false;
      seat.lastResyncTick = tick;
      safeSend(seat, encodeNetMessage({ t: "welcome", controller: seat.controller, state }));
    }
    return joiners.filter((s) => s.active);
  }

  function acceptJoiners(tick: SimTick): ReadonlyArray<ControllerId> {
    const accepted = viewOpts !== undefined
      ? Array.from(seats.values()).filter((s) => !s.joined && s.active)
      : (() => {
          try { return sendLockstepWelcomesAndResyncs(tick); } catch (err: unknown) { closeAll(1011, "host_save_error"); throw err; }
        })();
    const joins: ControllerId[] = [];
    for (const s of accepted) { s.joined = true; joins.push(s.controller); }
    joins.sort((a, b) => a - b);
    return joins;
  }

  function drainAllPeerIntents(tick: SimTick): ReadonlyArray<IntentEnvelope> {
    const activeJoined = Array.from(seats.values()).filter((s) => s.joined && s.active);
    const perPeerCap = Math.max(1, Math.min(MAX_INTENTS_PER_PEER_PER_TICK, Math.floor(MAX_GLOBAL_INTENTS_PER_TICK / Math.max(1, activeJoined.length))));
    const intents: IntentEnvelope[] = [];
    for (const seat of activeJoined) {
      const roomLeft = MAX_GLOBAL_INTENTS_PER_TICK - intents.length;
      if (roomLeft <= 0) break;
      drainPeerInboxFifo(seat, tick, Math.min(perPeerCap, roomLeft), allocSeq, intents);
    }
    return intents;
  }

  function broadcastProjectedViews(): void {
    if (viewOpts === undefined || roView === undefined) return;
    const frames = (() => {
      try {
        return projectSeatFrames(viewOpts, roView, options.world.clock.tick, Array.from(seats.values()));
      } catch (err: unknown) {
        closeAll(1011, "host_project_error");
        throw err instanceof NetProjectionError ? err : new NetProjectionError("NetHost view projection failed", { cause: err });
      }
    })();
    for (const frame of frames) {
      if (frame.seat.active) safeSend(frame.seat, frame.payload);
    }
  }

  return {
    get peerCount(): number { return seats.size; },
    get idle(): boolean { return seats.size === 0 && pendingLeaves.size === 0; },
    get fixedDt(): number { return options.world.clock.fixedDt; },
    get tick(): SimTick { return options.world.clock.tick; },
    get controllers(): ReadonlyArray<ControllerId> {
      return Array.from(seats.values()).map((s) => s.controller);
    },
    get seatedControllers(): ReadonlyArray<ControllerId> {
      const out = new Set<ControllerId>(pendingLeaves);
      for (const s of seats.values()) {
        if (s.joined) out.add(s.controller);
      }
      return Array.from(out).toSorted((a, b) => a - b);
    },
    receive(peer, data): void {
      const msg = (() => {
        try { return decodeClientMessage(data); } catch { peer.close(4000, "invalid_message"); dropPeer(peer); return undefined; }
      })();
      if (msg === undefined) return;
      if (msg.t === "hello") { handleHello(peer, msg); return; }
      const seat = seats.get(peer);
      if (seat === undefined) { peer.close(4003, "not_authenticated"); return; }
      seat.lastHeardTick = options.world.clock.tick;
      if (msg.t === "ping") { handlePing(seat, msg.ts); return; }
      if (msg.t === "resync") { if (viewOpts === undefined) seat.resyncRequested = true; return; }
      if (seat.inbox.length >= MAX_PEER_INBOX) { peer.close(4004, "inbox_overflow"); dropPeer(peer); return; }
      seat.inbox.push({ intent: msg.intent, ...(msg.bufferTicks === undefined ? {} : { bufferTicks: msg.bufferTicks }) });
    },
    disconnect: dropPeer,
    step(): void {
      const tick = options.world.clock.tick;
      pruneSilentPeers(tick);
      for (const seat of seats.values()) seat.pingsThisStep = 0;

      const joins = acceptJoiners(tick);
      const leaves = Array.from(pendingLeaves).toSorted((a, b) => a - b);
      const intents = drainAllPeerIntents(tick);

      const bundleBase: Extract<HostNetMessage, { readonly t: "bundle" }> = {
        t: "bundle",
        tick,
        ...(leaves.length === 0 ? {} : { leaves }),
        ...(joins.length === 0 ? {} : { joins }),
        intents,
      };
      try {
        applyTickBundle(options.world, options.session, bundleBase);
      } catch (err: unknown) {
        closeAll(1011, "host_step_error");
        throw err;
      }
      // Clear pendingLeaves BEFORE sending so any send failure that drops a peer cleanly queues its leave for the next tick!
      pendingLeaves.clear();

      if (viewOpts !== undefined) {
        broadcastProjectedViews();
        return;
      }
      const includeHash = hashEvery > 0 && tick % hashEvery === 0;
      const wireBundle: HostNetMessage = includeHash
        ? { ...bundleBase, hash: options.world.snapshot().stateHash }
        : bundleBase;
      const encoded = encodeNetMessage(wireBundle);
      for (const seat of Array.from(seats.values())) {
        if (seat.joined && seat.active) safeSend(seat, encoded);
      }
    },
    closeAll,
  };
}
