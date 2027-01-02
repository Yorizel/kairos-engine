// kairos/net/view_client — Lightweight authoritative thin-client (`makeViewClient`: receives seat-filtered views & events, sends Intents, measures RTT — 0 World, 0 WorldStateSchema!).

import { simTick, type ControllerId, type SimTick } from "../protocol/ids.ts";
import type { Intent, IntentEnvelope } from "../protocol/intent.ts";
import { NET_PROTOCOL_VERSION, type ClientNetMessage } from "../protocol/net.ts";
import { decodeViewHostMessage } from "./_view_codec.ts";

export type NetViewClientStatus = "idle" | "handshaking" | "ready" | "closed";

export interface NetViewClientOptions<TView, TEvent = never> {
  readonly build: string;
  readonly send: (data: string) => void;
  /** Validates and decodes each projected seat view (e.g. `Schema.decodeUnknownSync(MyViewSchema)`). */
  readonly decodeView: (raw: unknown) => TView;
  /** Optional event decoder when the host defines `view.events` (e.g. `Schema.decodeUnknownSync(MyEventSchema)`). */
  readonly decodeEvent?: (raw: unknown) => TEvent;
  readonly onView?: (view: TView, tick: SimTick, controller: ControllerId) => void;
  /** Receives every tick's filtered event batch without losing intermediate ticks between render frames. */
  readonly onEvents?: (events: ReadonlyArray<TEvent>, tick: SimTick) => void;
  /** Monotonic millisecond clock (e.g. `() => performance.now()`) required when calling `client.ping()`. */
  readonly nowMs?: () => number;
}

export interface NetViewClient<TView, TEvent = never> {
  readonly status: NetViewClientStatus;
  readonly controller: ControllerId | 0;
  readonly tick: SimTick;
  readonly view: TView | undefined;
  readonly rttMs: number;
  open(): void;
  ping(): void;
  receive(data: string): void;
  submit(input: Intent | IntentEnvelope, bufferTicks?: number): void;
  close(): void;
  /** Phantom anchor for event type inference (never populated at runtime; consume via `options.onEvents`). */
  readonly eventType?: TEvent;
}

const MAX_WIRE_BUFFER_TICKS = 60;
const MIN_PING_INTERVAL_MS = 1000;
const PING_TIMEOUT_MS = 5000;
const RTT_EMA_ALPHA = 0.25;

export function makeViewClient<TView, TEvent = never>(
  options: NetViewClientOptions<TView, TEvent>,
): NetViewClient<TView, TEvent> {
  if (options.onEvents !== undefined && options.decodeEvent === undefined) {
    throw new RangeError("makeViewClient requires decodeEvent when onEvents is provided");
  }
  const st: {
    status: NetViewClientStatus;
    controller: ControllerId | 0;
    tick: SimTick;
    hasTick: boolean;
    view: TView | undefined;
    rttMs: number;
    hasRtt: boolean;
    pendingPingTs: number | undefined;
    lastPingMs: number;
  } = {
    status: "idle",
    controller: 0,
    tick: simTick(0),
    hasTick: false,
    view: undefined,
    rttMs: 0,
    hasRtt: false,
    pendingPingTs: undefined,
    lastPingMs: -Infinity,
  };

  const sendMsg = (msg: ClientNetMessage): void => {
    options.send(JSON.stringify(msg));
  };

  function handlePong(ts: number): void {
    if (st.pendingPingTs === undefined || ts !== st.pendingPingTs || options.nowMs === undefined) return;
    st.pendingPingTs = undefined;
    const sample = Math.max(0, options.nowMs() - ts);
    if (!Number.isFinite(sample)) return;
    st.rttMs = st.hasRtt ? st.rttMs + (sample - st.rttMs) * RTT_EMA_ALPHA : sample;
    st.hasRtt = true;
  }

  return {
    get status(): NetViewClientStatus { return st.status; },
    get controller(): ControllerId | 0 { return st.controller; },
    get tick(): SimTick { return st.tick; },
    get view(): TView | undefined { return st.view; },
    get rttMs(): number { return st.rttMs; },
    open(): void {
      st.status = "handshaking";
      st.pendingPingTs = undefined;
      // Reset tick gate on reconnect so a Durable Object waking from an older checkpoint tick is never dropped!
      st.hasTick = false;
      sendMsg({ t: "hello", v: NET_PROTOCOL_VERSION, mode: "view", build: options.build });
    },
    ping(): void {
      if (options.nowMs === undefined) throw new RangeError("NetViewClient.ping() requires options.nowMs");
      if (st.status === "idle" || st.status === "closed") return;
      const now = options.nowMs();
      if (!Number.isFinite(now) || now < 0 || now - st.lastPingMs < MIN_PING_INTERVAL_MS) return;
      if (st.pendingPingTs !== undefined && now - st.pendingPingTs < PING_TIMEOUT_MS) return;
      st.pendingPingTs = now;
      st.lastPingMs = now;
      try {
        sendMsg({ t: "ping", ts: now });
      } catch (err: unknown) {
        st.pendingPingTs = undefined;
        throw err;
      }
    },
    receive(data): void {
      if (st.status === "closed") return;
      const msg = decodeViewHostMessage(data);
      if (msg.t === "pong") { handlePong(msg.ts); return; }
      if (st.status === "idle") return;
      if (st.hasTick && msg.tick < st.tick) return;
      const decodedView = options.decodeView(msg.view);
      const decEv = options.decodeEvent;
      const decodedEvents =
        msg.events !== undefined && msg.events.length > 0 && decEv !== undefined
          ? msg.events.map((e) => decEv(e))
          : undefined;
      st.controller = msg.controller;
      st.tick = msg.tick;
      st.hasTick = true;
      st.view = decodedView;
      st.status = "ready";
      options.onView?.(decodedView, msg.tick, msg.controller);
      if (decodedEvents !== undefined && decodedEvents.length > 0) {
        options.onEvents?.(decodedEvents, msg.tick);
      }
    },
    submit(input, bufferTicks): void {
      if (st.status !== "ready") return;
      const isEnv = "intent" in input;
      const intent = isEnv ? input.intent : input;
      const rawBuf = isEnv ? (input.bufferTicks ?? bufferTicks) : bufferTicks;
      const clampedBuf = rawBuf === undefined ? undefined : Math.max(0, Math.min(MAX_WIRE_BUFFER_TICKS, Math.floor(rawBuf)));
      sendMsg({ t: "intent", intent, ...(clampedBuf === undefined ? {} : { bufferTicks: clampedBuf }) });
    },
    close(): void {
      st.status = "closed";
      st.pendingPingTs = undefined;
      st.hasTick = false;
    },
  };
}
