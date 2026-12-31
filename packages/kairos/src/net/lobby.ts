// kairos/net/lobby — Transport-agnostic directory of multiplayer sessions (runs in Bun.serve LAN or a Cloudflare Durable Object Lobby via Alchemy!).

import { Schema } from "effect";

const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_RE = /^[2-9A-HJ-NP-Z]{6}$/u;
const NAME_MAX = 32;

const EntrySchema = Schema.Struct({
  code: Schema.String.check(Schema.isPattern(CODE_RE)),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(NAME_MAX)),
  open: Schema.Boolean,
  players: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  touchedMs: Schema.Finite,
  touched: Schema.optional(Schema.Boolean),
});

const LobbyStateSchema = Schema.Struct({
  v: Schema.Literal(1),
  rooms: Schema.Array(EntrySchema),
});

const decodeLobby = Schema.decodeUnknownSync(LobbyStateSchema);

export type RoomEntry = Schema.Schema.Type<typeof EntrySchema>;
export type LobbyState = Schema.Schema.Type<typeof LobbyStateSchema>;

export interface LobbyOptions {
  readonly maxPlayers: number;
  readonly nowMs: () => number;
  /** Cryptographic random u32 source (e.g. `() => crypto.getRandomValues(new Uint32Array(1))[0] ?? 0`). */
  readonly randomU32: () => number;
  readonly saved?: unknown;
  readonly maxRooms?: number;
  /** How long an open entry stays in `listRooms()` / `quickJoin()` without a `touch` heartbeat (default 90s). */
  readonly liveMs?: number;
  /** How long any entry stays findable by code in `findRoom()` before expiry (default 30 min). */
  readonly ttlMs?: number;
}

export interface Lobby {
  createRoom(spec: { readonly name: string; readonly open?: boolean }): RoomEntry;
  listRooms(): ReadonlyArray<RoomEntry>;
  findRoom(code: string): RoomEntry | undefined;
  touch(code: string, players: number): void;
  quickJoin(): RoomEntry | undefined;
  pruneExpired(): number;
  save(): LobbyState;
}

function codeOf(bits: number): string {
  return Array.from({ length: 6 }, (_, i) => ALPHABET.charAt((bits >>> (i * 5)) & 31)).join("");
}

export function makeLobby(options: LobbyOptions): Lobby {
  if (!Number.isInteger(options.maxPlayers) || options.maxPlayers < 1) {
    throw new RangeError(`Invalid Lobby maxPlayers: ${String(options.maxPlayers)}`);
  }
  const liveMs = options.liveMs ?? 90_000;
  const ttlMs = options.ttlMs ?? 30 * 60_000;
  if (!Number.isFinite(liveMs) || liveMs <= 0 || !Number.isFinite(ttlMs) || ttlMs < liveMs) {
    throw new RangeError(`Invalid Lobby timing: liveMs=${String(liveMs)}, ttlMs=${String(ttlMs)}`);
  }
  const maxRooms = Math.max(1, Math.floor(options.maxRooms ?? 1000));
  const rooms = new Map<string, RoomEntry>();
  if (options.saved !== undefined) {
    for (const room of decodeLobby(options.saved).rooms) rooms.set(room.code, room);
  }

  const age = (room: RoomEntry): number => options.nowMs() - room.touchedMs;
  // Never-touched entries expire at liveMs (90s) so unauthenticated createRoom bursts cannot wedge the lobby for 30 min!
  const entryTtl = (room: RoomEntry): number => (room.touched === false ? liveMs : ttlMs);
  const listed = (): ReadonlyArray<RoomEntry> => Array.from(rooms.values()).filter((r) => r.open && age(r) < liveMs);
  const find = (raw: string): RoomEntry | undefined => {
    const room = rooms.get(raw.trim().toUpperCase());
    return room !== undefined && age(room) < entryTtl(room) ? room : undefined;
  };

  function pruneExpired(): number {
    const removed = { n: 0 };
    for (const room of Array.from(rooms.values())) {
      if (age(room) >= entryTtl(room)) {
        rooms.delete(room.code);
        removed.n += 1;
      }
    }
    return removed.n;
  }

  function freeCode(): string {
    for (let i = 0; i < 8; i += 1) {
      const code = codeOf(options.randomU32());
      if (!rooms.has(code)) return code;
    }
    throw new RangeError("No free room code: randomU32 repeats itself");
  }

  return {
    createRoom(spec): RoomEntry {
      pruneExpired();
      if (rooms.size >= maxRooms) throw new RangeError("Lobby is full");
      const name = spec.name.replaceAll(/\p{C}/gu, "").trim();
      if (name.length === 0 || name.length > NAME_MAX) {
        throw new RangeError(`Room name must have 1 to ${String(NAME_MAX)} characters`);
      }
      const room: RoomEntry = { code: freeCode(), name, open: spec.open ?? true, players: 0, touchedMs: options.nowMs(), touched: false };
      rooms.set(room.code, room);
      return room;
    },
    listRooms: listed,
    findRoom: find,
    touch(code, players): void {
      if (!Number.isInteger(players) || players < 0) return;
      const room = find(code);
      if (room !== undefined) rooms.set(room.code, { ...room, players, touchedMs: options.nowMs(), touched: true });
    },
    quickJoin(): RoomEntry | undefined {
      const best = listed()
        .filter((r) => r.players < options.maxPlayers)
        .toSorted((a, b) => b.players - a.players)[0];
      if (best === undefined) return undefined;
      // Reserve the seat until the next touch so a burst of quickJoin() calls spreads cleanly across rooms.
      const held: RoomEntry = { ...best, players: best.players + 1 };
      rooms.set(held.code, held);
      return held;
    },
    pruneExpired,
    save: (): LobbyState => ({ v: 1, rooms: Array.from(rooms.values()) }),
  };
}
