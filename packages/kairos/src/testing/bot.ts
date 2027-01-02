// kairos/testing/bot — Ergonomic headless playtest Bot driver over World + IntentScheduler (destructure-safe, zero browser, zero mocks).

import { seqNo, type ControllerId, type EntityId, type SimTick } from "../protocol/ids.ts";
import type { Vec3 } from "../protocol/volume.ts";
import type { FieldHandle } from "../protocol/columns.ts";
import type { World } from "../sim/world.ts";

export interface BotCueRecord {
  readonly cueId: string;
  readonly source: EntityId | 0;
  readonly target: EntityId | 0;
  readonly tick: SimTick;
}

export interface BotPressOptions {
  readonly bufferTicks?: number;
  readonly point?: Vec3;
  readonly value?: number;
  readonly target?: EntityId;
}

export interface BotTapOptions extends BotPressOptions {
  readonly ticks?: number;
}

export interface BotUntilOptions {
  readonly maxTicks?: number;
  readonly label?: string;
}

export interface Bot {
  readonly controller: ControllerId;
  readonly entity: EntityId;
  readonly cues: ReadonlyArray<BotCueRecord>;
  readonly press: (actions: string | ReadonlyArray<string>, opts?: BotPressOptions) => void;
  readonly release: (actions: string | ReadonlyArray<string>) => void;
  readonly tap: (actions: string | ReadonlyArray<string>, opts?: BotTapOptions) => void;
  readonly hold: (actions: string | ReadonlyArray<string>, ticks: number, opts?: BotPressOptions) => void;
  readonly axis: (axisId: string, x: number, y?: number, magnitude?: number) => void;
  readonly step: (ticks?: number) => void;
  readonly until: (predicate: () => boolean, opts?: BotUntilOptions) => number;
  readonly get: <K extends string>(field: FieldHandle<K>, target?: EntityId) => number;
  readonly set: <K extends string>(field: FieldHandle<K>, value: number, target?: EntityId) => void;
}

const botCueBuffers = new WeakMap<Bot, BotCueRecord[]>();

function appendWorldCues(world: World, buf: BotCueRecord[]): void {
  for (let i = 0; i < world.cues.count; i += 1) {
    buf.push({
      cueId: world.cues.cueIdAt(i),
      source: world.cues.sourceAt(i),
      target: world.cues.targetAt(i),
      tick: world.clock.tick,
    });
  }
}

/** Steps `world` for `ticks` ticks in multi-bot Co-op / PvP scenarios while keeping every bot's `.cues` buffer populated! */
export function stepBots(
  world: World,
  bots: ReadonlyArray<Bot>,
  ticks: number,
  perTick?: (tickIndex: number) => void,
): void {
  if (!Number.isInteger(ticks) || ticks < 0) throw new RangeError(`stepBots requires non-negative integer ticks, got ${String(ticks)}`);
  for (const b of bots) {
    const buf = botCueBuffers.get(b);
    if (buf !== undefined) buf.length = 0;
  }
  for (let t = 0; t < ticks; t += 1) {
    perTick?.(t);
    world.step();
    for (const b of bots) {
      const buf = botCueBuffers.get(b);
      if (buf !== undefined) appendWorldCues(world, buf);
    }
  }
}

const toActionList = (actions: string | ReadonlyArray<string>): ReadonlyArray<string> =>
  typeof actions === "string" ? [actions] : actions;

export function makeBot(world: World, controller: ControllerId, entity?: EntityId): Bot {
  if (entity !== undefined) world.possess(controller, entity);
  const state = { seq: 0 };
  const recordedCues: BotCueRecord[] = [];
  const nextSeq = () => {
    const s = seqNo(state.seq);
    state.seq += 1;
    return s;
  };
  const activeEntity = (): EntityId => {
    const current = world.intents.possession.entityOf(controller);
    if (current === 0) throw new RangeError(`Bot controller ${String(controller)} possesses no live entity`);
    return current;
  };

  function stepOne(): void {
    world.step();
    const q = world.cues;
    for (let i = 0; i < q.count; i += 1) {
      recordedCues.push({ cueId: q.cueIdAt(i), source: q.sourceAt(i), target: q.targetAt(i), tick: world.clock.tick });
    }
  }

  function press(actions: string | ReadonlyArray<string>, opts?: BotPressOptions): void {
    world.intents.push({
      tick: world.clock.tick,
      controller,
      seq: nextSeq(),
      ...(opts?.bufferTicks === undefined ? {} : { bufferTicks: opts.bufferTicks }),
      intent: {
        kind: "discrete",
        actions: toActionList(actions),
        pressed: true,
        ...(opts?.point === undefined ? {} : { point: opts.point }),
        ...(opts?.value === undefined ? {} : { value: opts.value }),
        ...(opts?.target === undefined ? {} : { target: opts.target }),
      },
    });
  }

  function release(actions: string | ReadonlyArray<string>): void {
    world.intents.push({
      tick: world.clock.tick,
      controller,
      seq: nextSeq(),
      intent: { kind: "discrete", actions: toActionList(actions), pressed: false },
    });
  }

  function step(ticks = 1): void {
    if (!Number.isInteger(ticks) || ticks < 0) throw new RangeError(`Bot.step requires integer ticks >= 0, got ${String(ticks)}`);
    recordedCues.length = 0;
    for (let i = 0; i < ticks; i += 1) stepOne();
  }

  const bot: Bot = {
    controller,
    get entity(): EntityId { return activeEntity(); },
    get cues(): ReadonlyArray<BotCueRecord> { return recordedCues; },
    press,
    release,
    tap(actions, opts): void {
      const ticks = Math.max(1, Math.floor(opts?.ticks ?? 1));
      press(actions, opts);
      step(ticks);
      release(actions);
    },
    hold(actions, ticks, opts): void {
      if (!Number.isInteger(ticks) || ticks <= 0) throw new RangeError(`Bot.hold requires positive integer ticks, got ${String(ticks)}`);
      press(actions, opts);
      step(ticks);
      release(actions);
    },
    axis(axisId, x, y = 0, magnitude = Math.min(1, Math.hypot(x, y))): void {
      world.intents.push({
        tick: world.clock.tick,
        controller,
        seq: nextSeq(),
        intent: { kind: "analog", axisId, x, y, magnitude },
      });
    },
    step,
    until(predicate, opts): number {
      const maxTicks = opts?.maxTicks ?? 600;
      if (!Number.isInteger(maxTicks) || maxTicks <= 0) throw new RangeError(`Invalid Bot.until maxTicks: ${String(maxTicks)}`);
      if (predicate()) return 0;
      recordedCues.length = 0;
      for (let i = 1; i <= maxTicks; i += 1) {
        stepOne();
        if (predicate()) return i;
      }
      const label = opts?.label ?? "predicate";
      throw new RangeError(`Bot.until("${label}") timed out after ${String(maxTicks)} ticks (world tick=${String(world.clock.tick)})`);
    },
    get(field, target): number {
      return world.get(target ?? activeEntity(), field);
    },
    set(field, value, target): void {
      const ent = target ?? activeEntity();
      const slot = world.slotOf(ent);
      if (slot === undefined) throw new RangeError(`Cannot write "${field.key}" on dead entity ${String(ent)}`);
      world.write(field).set(slot, value);
    },
  };
  botCueBuffers.set(bot, recordedCues);
  return bot;
}
