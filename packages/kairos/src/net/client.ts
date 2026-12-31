// kairos/net/client — Transport-agnostic deterministic NetClient (applies Host tick bundles, verifies StateHash, recovers cleanly from step throws & tab sleep!).

import { type ControllerId } from "../protocol/ids.ts";
import type { Intent, IntentEnvelope } from "../protocol/intent.ts";
import { NET_PROTOCOL_VERSION, type ClientNetMessage, type HostNetMessage } from "../protocol/net.ts";
import type { World } from "../sim/world.ts";
import { applyTickBundle, type NetSession } from "./_apply.ts";
import { decodeHostMessage, encodeNetMessage } from "./_codec.ts";

export type { NetSession };

export type NetClientStatus = "idle" | "handshaking" | "ready" | "resyncing" | "closed";

export interface NetClientOptions {
  readonly world: World;
  readonly session: NetSession;
  readonly build: string;
  readonly send: (data: string) => void;
  /** Maximum catch-up bundles applied in a single `advance()` call (default 8). */
  readonly maxCatchUp?: number;
}

export interface NetClient {
  readonly status: NetClientStatus;
  readonly controller: ControllerId | 0;
  readonly queuedBundles: number;
  readonly desyncs: number;
  readonly resyncs: number;
  readonly lastError: unknown;
  open(): void;
  receive(data: string): void;
  submit(input: Intent | IntentEnvelope, bufferTicks?: number): void;
  advance(afterStep?: (world: World) => void): number;
  close(): void;
}

const MAX_CLIENT_QUEUE = 600;
const MAX_WIRE_BUFFER_TICKS = 60;

export function makeNetClient(options: NetClientOptions): NetClient {
  const maxCatchUp = Math.max(1, Math.floor(options.maxCatchUp ?? 8));
  const queue: Array<Extract<HostNetMessage, { readonly t: "bundle" }>> = [];
  const st: {
    status: NetClientStatus;
    controller: ControllerId | 0;
    desyncs: number;
    resyncs: number;
    lastError: unknown;
  } = { status: "idle", controller: 0, desyncs: 0, resyncs: 0, lastError: undefined };

  function sendMsg(msg: ClientNetMessage): void {
    options.send(encodeNetMessage(msg));
  }

  function requestResync(): void {
    queue.length = 0;
    if (st.status === "resyncing") return;
    st.status = "resyncing";
    st.resyncs += 1;
    sendMsg({ t: "resync" });
  }

  return {
    get status(): NetClientStatus { return st.status; },
    get controller(): ControllerId | 0 { return st.controller; },
    get queuedBundles(): number { return queue.length; },
    get desyncs(): number { return st.desyncs; },
    get resyncs(): number { return st.resyncs; },
    get lastError(): unknown { return st.lastError; },
    open(): void {
      st.status = "handshaking";
      queue.length = 0;
      sendMsg({
        t: "hello",
        v: NET_PROTOCOL_VERSION,
        build: options.build,
        fingerprint: options.world.fingerprint,
        fixedDt: options.world.clock.fixedDt,
      });
    },
    receive(data): void {
      if (st.status === "closed") return;
      const msg = decodeHostMessage(data);
      if (msg.t === "welcome") {
        // Leave "ready" BEFORE restoring so a failed restore never leaves the client falsely reporting "ready"!
        st.status = "resyncing";
        queue.length = 0;
        options.world.restore(msg.state);
        st.controller = msg.controller;
        st.lastError = undefined;
        st.status = "ready";
        return;
      }
      if (st.status !== "ready") return;
      if (msg.tick < options.world.clock.tick) return;
      if (queue.length >= MAX_CLIENT_QUEUE) {
        requestResync();
        return;
      }
      queue.push(msg);
    },
    submit(input, bufferTicks): void {
      if (st.status !== "ready") return;
      const isEnv = "intent" in input;
      const intent = isEnv ? input.intent : input;
      const rawBuf = isEnv ? (input.bufferTicks ?? bufferTicks) : bufferTicks;
      const clampedBuf = rawBuf === undefined ? undefined : Math.max(0, Math.min(MAX_WIRE_BUFFER_TICKS, Math.floor(rawBuf)));
      sendMsg({ t: "intent", intent, ...(clampedBuf === undefined ? {} : { bufferTicks: clampedBuf }) });
    },
    advance(afterStep): number {
      if (st.status !== "ready" || queue.length === 0) return 0;
      const stepsToRun = queue.length > 2 ? Math.min(maxCatchUp, queue.length) : 1;
      const ran = { count: 0 };
      for (let i = 0; i < stepsToRun; i += 1) {
        const bundle = queue.shift();
        if (bundle === undefined) break;
        if (bundle.tick !== options.world.clock.tick) {
          requestResync();
          break;
        }
        try {
          applyTickBundle(options.world, options.session, bundle);
        } catch (err: unknown) {
          // A desynced client that threw inside step() poisons its local World -> surface lastError & trigger resync so restore() heals it cleanly!
          st.lastError = err;
          st.desyncs += 1;
          requestResync();
          break;
        }
        afterStep?.(options.world);
        ran.count += 1;
        if (bundle.hash !== undefined && options.world.snapshot().stateHash !== bundle.hash) {
          st.desyncs += 1;
          requestResync();
          break;
        }
      }
      return ran.count;
    },
    close(): void {
      st.status = "closed";
      queue.length = 0;
    },
  };
}
