// Internal Full-ECS declarative SoundStage (`World -> SoundSink`): drives BOTH live `SoundBank` AND offline `SoundRecorder` without polluting `World`!

import type { EntityId } from "../protocol/ids.ts";
import { Transform } from "../protocol/columns.ts";
import type { World } from "../sim/world.ts";
import type { SoundLoopHandle, SoundLoopRule, SoundSink, SoundStage, SoundStageSpec } from "./_sound_types.ts";

interface LiveRuleVoice {
  readonly handle: SoundLoopHandle;
}

function pickNearestEntity(
  world: World,
  rule: SoundLoopRule,
  listenerPos: { readonly x: number; readonly y: number; readonly z: number },
): { readonly entity: EntityId; readonly x: number; readonly y: number; readonly z: number } | undefined {
  if (rule.query === undefined) return undefined;
  const q = world.query(rule.query);
  if (q.count === 0) return undefined;
  const hasTx = world.isRegistered(Transform);
  const cx = hasTx ? world.read(Transform.fields.x) : undefined;
  const cy = hasTx ? world.read(Transform.fields.y) : undefined;
  const cz = hasTx ? world.read(Transform.fields.z) : undefined;
  const best: { ent: EntityId | undefined; distSq: number; x: number; y: number; z: number } = { ent: undefined, distSq: Infinity, x: 0, y: 0, z: 0 };
  for (let i = 0; i < q.count; i += 1) {
    const ent = q.entityAt(i);
    const sl = q.slotAt(i);
    const px = cx !== undefined && world.has(ent, Transform) ? cx.get(sl) : 0;
    const py = cy !== undefined && world.has(ent, Transform) ? cy.get(sl) : 0;
    const pz = cz !== undefined && world.has(ent, Transform) ? cz.get(sl) : 0;
    const d2 = (px - listenerPos.x) ** 2 + (py - listenerPos.y) ** 2 + (pz - listenerPos.z) ** 2;
    if (d2 < best.distSq) { best.ent = ent; best.distSq = d2; best.x = px; best.y = py; best.z = pz; }
  }
  return best.ent === undefined ? undefined : { entity: best.ent, x: best.x, y: best.y, z: best.z };
}

export function makeSoundStage(sink: SoundSink, spec: SoundStageSpec): SoundStage {
  const voices = new Map<string, LiveRuleVoice>();
  const listenerPos = { x: 0, y: 0, z: 0 };

  function syncVoice(
    key: string,
    rule: SoundLoopRule,
    gain: number,
    rate: number,
    pos?: { readonly x: number; readonly y: number; readonly z: number },
  ): void {
    const minG = rule.minGain ?? 0.01;
    const existing = voices.get(key);
    if (!Number.isFinite(gain) || gain < minG) {
      if (existing !== undefined) { existing.handle.stop(0.05); voices.delete(key); }
      return;
    }
    const opts = {
      gain,
      rate,
      ...(rule.bus === undefined ? {} : { bus: rule.bus }),
      ...(pos === undefined ? {} : { x: pos.x, y: pos.y, z: pos.z }),
    };
    if (existing !== undefined && existing.handle.active) {
      existing.handle.set(opts);
      return;
    }
    if (existing !== undefined) voices.delete(key);
    const handle = sink.loop(rule.soundId, opts);
    voices.set(key, { handle });
  }

  function stepQueryEntities(world: World, rule: SoundLoopRule, activeKeys: Set<string>): void {
    if (rule.query === undefined) return;
    const q = world.query(rule.query);
    const cols = world.isRegistered(Transform)
      ? { x: world.read(Transform.fields.x), y: world.read(Transform.fields.y), z: world.read(Transform.fields.z) }
      : undefined;
    for (let i = 0; i < q.count; i += 1) {
      const ent = q.entityAt(i);
      const sl = q.slotAt(i);
      const key = `${rule.id}:${String(ent)}`;
      activeKeys.add(key);
      const pos = cols !== undefined && world.has(ent, Transform) ? { x: cols.x.get(sl), y: cols.y.get(sl), z: cols.z.get(sl) } : undefined;
      syncVoice(key, rule, rule.gain(world, ent), rule.rate?.(world, ent) ?? 1, pos);
    }
  }

  function stepRule(world: World, rule: SoundLoopRule, activeKeys: Set<string>): void {
    if (rule.query === undefined) {
      activeKeys.add(rule.id);
      syncVoice(rule.id, rule, rule.gain(world), rule.rate?.(world) ?? 1);
      return;
    }
    if (rule.nearest === true) {
      const picked = pickNearestEntity(world, rule, listenerPos);
      if (picked === undefined) return;
      activeKeys.add(rule.id);
      syncVoice(rule.id, rule, rule.gain(world, picked.entity), rule.rate?.(world, picked.entity) ?? 1, picked);
      return;
    }
    stepQueryEntities(world, rule, activeKeys);
  }

  return {
    step(world: World): void {
      if (spec.listener !== undefined) {
        const l = spec.listener(world);
        listenerPos.x = l.pos.x; listenerPos.y = l.pos.y; listenerPos.z = l.pos.z;
        sink.setListener(l.pos, l.forward);
      }
      const activeKeys = new Set<string>();
      for (const rule of spec.loops) stepRule(world, rule, activeKeys);
      for (const [k, v] of Array.from(voices)) {
        if (!activeKeys.has(k)) { v.handle.stop(0.05); voices.delete(k); }
      }
    },
    dispose(): void {
      for (const v of voices.values()) v.handle.stop(0);
      voices.clear();
    },
  };
}
