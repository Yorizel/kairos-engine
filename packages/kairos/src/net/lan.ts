// kairos/net/lan — Minimal WebSocket LAN room adapter (`serveRoom`, browser/Workers type-safe via module-local `declare const Bun`).

import { makeTickPump } from "./_pump.ts";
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

interface BunWsLike {
  send(data: string): unknown;
  close(code?: number, reason?: string): void;
}

interface BunServerLike {
  readonly port?: number;
  upgrade(req: unknown): boolean;
  stop(closeActiveConnections?: boolean): unknown;
}

declare const Bun: {
  serve(options: {
    readonly hostname?: string;
    readonly port?: number;
    fetch(req: unknown, srv: BunServerLike): unknown;
    readonly websocket: {
      readonly maxPayloadLength?: number;
      readonly closeOnBackpressureLimit?: boolean;
      readonly sendPings?: boolean;
      message(ws: BunWsLike, message: unknown): void;
      close(ws: BunWsLike): void;
    };
  }): BunServerLike;
};

declare const Response: new (body: string, init: { readonly status: number }) => unknown;
declare const performance: { now(): number };
declare function setInterval(run: () => void, ms: number): unknown;
declare function clearInterval(timer: unknown): void;

const DEFAULT_MAX_LAN_PAYLOAD = 1_048_576;

function resolveMaxPayload(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_MAX_LAN_PAYLOAD;
  if (!Number.isFinite(raw) || raw < 1024) throw new RangeError(`Invalid maxPayloadLength: ${String(raw)}`);
  return Math.floor(raw);
}

export function serveRoom(options: LanRoomOptions): LanRoomServer {
  const fixedDtSec = options.fixedDtSec ?? options.host.fixedDt;
  const fixedDtMs = Math.max(1, fixedDtSec * 1000);
  const maxPayloadLength = resolveMaxPayload(options.maxPayloadLength);
  const peers = new WeakMap<object, NetPeer>();

  const peerFor = (ws: BunWsLike): NetPeer => {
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

  const pump = makeTickPump(options.host, performance.now(), fixedDtSec);
  const timer = setInterval(() => { pump(performance.now()); }, Math.max(4, Math.floor(fixedDtMs * 0.5)));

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
