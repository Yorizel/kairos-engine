// kairos/net/lan — Minimal Bun.serve WebSocket adapter for zero-config Co-op LAN sessions (same NetHost runs in memory or Cloudflare Durable Objects!).

import type { NetHost, NetPeer } from "./host.ts";

export interface LanRoomOptions {
  readonly host: NetHost;
  readonly port?: number;
  readonly hostname?: string;
  readonly fixedDtSec?: number;
  /** Maximum inbound WebSocket frame payload size in bytes (default 1 MB). */
  readonly maxPayloadLength?: number;
}

export interface LanRoomServer {
  readonly url: string;
  readonly port: number;
  stop(): void;
}

const DEFAULT_MAX_LAN_PAYLOAD = 1_048_576;
const MAX_CATCHUP_STEPS = 5;

function resolveMaxPayload(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_MAX_LAN_PAYLOAD;
  if (!Number.isFinite(raw) || raw < 1024) throw new RangeError(`Invalid maxPayloadLength: ${String(raw)}`);
  return Math.floor(raw);
}

export function serveLanRoom(options: LanRoomOptions): LanRoomServer {
  const fixedDtMs = Math.max(1, (options.fixedDtSec ?? options.host.fixedDt) * 1000);
  const maxPayloadLength = resolveMaxPayload(options.maxPayloadLength);
  const peers = new WeakMap<object, NetPeer>();

  const peerFor = (ws: { send(data: string): unknown; close(code?: number, reason?: string): void }): NetPeer => {
    const existing = peers.get(ws);
    if (existing !== undefined) return existing;
    const wrapped: NetPeer = {
      send: (data: string): void => { ws.send(data); },
      close: (code?: number, reason?: string): void => { ws.close(code, reason); },
    };
    peers.set(ws, wrapped);
    return wrapped;
  };

  const server = Bun.serve({
    hostname: options.hostname ?? "0.0.0.0",
    port: options.port ?? 0,
    fetch(req, srv) {
      if (srv.upgrade(req)) return undefined;
      return new Response("Kairos LAN WebSocket endpoint", { status: 200 });
    },
    websocket: {
      maxPayloadLength,
      closeOnBackpressureLimit: true,
      sendPings: true,
      message(ws, message): void {
        if (typeof message !== "string") {
          ws.close(4000, "text_frames_only");
          return;
        }
        options.host.receive(peerFor(ws), message);
      },
      close(ws): void {
        options.host.disconnect(peerFor(ws));
      },
    },
  });

  const clock = { lastMs: performance.now(), accMs: 0 };
  const timer = setInterval(() => {
    const now = performance.now();
    clock.accMs = Math.min(clock.accMs + Math.max(0, now - clock.lastMs), fixedDtMs * MAX_CATCHUP_STEPS);
    clock.lastMs = now;
    const steps = { n: 0 };
    while (clock.accMs >= fixedDtMs && steps.n < MAX_CATCHUP_STEPS) {
      options.host.step();
      clock.accMs -= fixedDtMs;
      steps.n += 1;
    }
  }, Math.max(4, Math.floor(fixedDtMs * 0.5)));

  const port = server.port ?? options.port ?? 0;
  const hostDisplay = options.hostname === undefined || options.hostname === "0.0.0.0" ? "127.0.0.1" : options.hostname;
  return {
    url: `ws://${hostDisplay}:${String(port)}`,
    port,
    stop(): void {
      clearInterval(timer);
      options.host.closeAll(1000, "lan_stopped");
      void server.stop(true);
    },
  };
}
