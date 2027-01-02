// kairos/net — Deterministic Co-op LAN & Online multiplayer (lockstep & seat-filtered view projection, host, clients, LAN WebSocket room, Durable Object room, room directory — 0 Three.js, 0 PixiJS).

export {
  NET_PROTOCOL_VERSION,
  type ClientNetMessage,
  type HostNetMessage,
  type HostViewNetMessage,
  type NetMessage,
} from "../protocol/net.ts";
export type { ProjectWorldView, ReadonlyActionsView } from "../sim/plugin.ts";
export {
  makeClient,
  type NetClient,
  type NetClientOptions,
  type NetClientStatus,
  type NetSession,
} from "../net/client.ts";
export {
  makeDurableRoom,
  type DurableRoom,
  type DurableRoomOptions,
  type DurableRoomSocket,
  type DurableRoomState,
  type DurableRoomStorage,
} from "../net/do.ts";
export {
  makeHost,
  NetProjectionError,
  type NetHost,
  type NetHostOptions,
  type NetHostViewOptions,
  type NetPeer,
} from "../net/host.ts";
export { serveRoom, type LanRoomOptions, type LanRoomServer } from "../net/lan.ts";
export {
  makeRoomDirectory,
  type Lobby,
  type LobbyOptions,
  type LobbyState,
  type RoomEntry,
} from "../net/lobby.ts";
export {
  makeViewClient,
  type NetViewClient,
  type NetViewClientOptions,
  type NetViewClientStatus,
} from "../net/view_client.ts";
