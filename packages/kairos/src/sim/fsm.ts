// kairos/sim/fsm — Tiny declarative SoA StateMachine (Col.u8 state + Col.u16 ticks) with tag-gated transitions & onEnter EffectOps.

import { lit } from "../protocol/ids.ts";
import { Col, Component, Transform, type ColKindSpec, type ComponentDef, type FieldHandle } from "./columns.ts";
import type { EffectOp } from "./effects.ts";
import type { SystemDef } from "./system.ts";
import type { TagQuery } from "./tags.ts";

export interface FsmTransition<S extends string = string> {
  readonly from: S | "*";
  readonly to: S;
  readonly minTicks?: number;
  readonly when?: TagQuery;
  readonly onEnter?: ReadonlyArray<EffectOp>;
}
export interface FsmSpec<Id extends string, States extends readonly [string, ...string[]]> {
  readonly id: Id;
  readonly states: States;
  readonly phase: number;
  readonly transitions: ReadonlyArray<FsmTransition<States[number]>>;
}
export type FsmComponentShape = { readonly state: ColKindSpec<"u8">; readonly ticks: ColKindSpec<"u16"> };
export interface StateMachineDef<Id extends string = string, States extends readonly [string, ...string[]] = readonly [string, ...string[]]> {
  readonly id: Id;
  readonly states: States;
  readonly state: { readonly [K in States[number]]: number };
  readonly component: ComponentDef<`${Id}_fsm`, FsmComponentShape>;
  readonly transitions: ReadonlyArray<FsmTransition<States[number]>>;
  readonly system: SystemDef;
}
interface CompiledTransition { readonly fromIdx: number; readonly toIdx: number; readonly minTicks: number; readonly when?: TagQuery; readonly onEnter?: ReadonlyArray<EffectOp> }

function buildStateMap<States extends readonly [string, ...string[]]>(id: string, states: States) {
  if (states.length === 0 || states.length > 256) throw new RangeError(`FSM "${id}" must declare 1..256 states`);
  const indexByName = new Map<string, number>();
  const raw: Record<string, number> = {};
  for (let i = 0; i < states.length; i += 1) {
    const name = states[i] ?? "";
    if (name.trim().length === 0 || name === "*" || indexByName.has(name)) throw new RangeError(`Invalid or duplicate FSM state "${name}" on "${id}"`);
    indexByName.set(name, i);
    raw[name] = i;
  }
  const isStateObj = (o: Record<string, number>): o is { readonly [K in States[number]]: number } => states.every((s) => typeof o[s] === "number");
  if (!isStateObj(raw)) throw new RangeError(`Failed to compile state map for FSM "${id}"`);
  return { indexByName, stateObj: raw };
}

function collectAccess(transitions: ReadonlyArray<FsmTransition>, baseOwns: FieldHandle[]) {
  const owns = [...baseOwns];
  const seen = new Set(owns.map((f) => f.key));
  const reads: FieldHandle[] = [];
  const needTx = { yes: false };
  for (const tr of transitions) {
    for (const ef of tr.onEnter ?? []) {
      if ((ef.op === "add" || ef.op === "max") && !seen.has(ef.field.key)) { seen.add(ef.field.key); owns.push(ef.field); }
      if (ef.op === "spawn" || ef.op === "cue") needTx.yes = true;
    }
  }
  if (needTx.yes) for (const f of Transform.fieldList) if (!seen.has(f.key)) reads.push(f);
  return { owns, reads };
}

export const StateMachine = {
  define<const Id extends string, const States extends readonly [string, ...string[]]>(spec: FsmSpec<Id, States>): StateMachineDef<Id, States> {
    if (spec.id.trim().length === 0 || spec.id !== spec.id.trim()) throw new RangeError(`Invalid FSM id: "${spec.id}"`);
    if (!Number.isInteger(spec.phase) || spec.phase < -0x8000_0000 || spec.phase > 0x7fff_ffff) throw new RangeError(`Invalid FSM phase: ${String(spec.phase)}`);
    const { indexByName, stateObj } = buildStateMap(spec.id, spec.states);
    const compiled: CompiledTransition[] = spec.transitions.map((tr) => {
      const fromIdx = tr.from === "*" ? -1 : indexByName.get(tr.from);
      const toIdx = indexByName.get(tr.to);
      if (fromIdx === undefined || toIdx === undefined) throw new RangeError(`Unknown FSM state "${tr.from}" -> "${tr.to}" on "${spec.id}"`);
      const minTicks = tr.minTicks ?? 0;
      if (!Number.isInteger(minTicks) || minTicks < 0 || minTicks > 0xffff) throw new RangeError(`Invalid FSM minTicks: ${String(minTicks)}`);
      return { fromIdx, toIdx, minTicks, ...(tr.when === undefined ? {} : { when: tr.when }), ...(tr.onEnter === undefined ? {} : { onEnter: tr.onEnter }) };
    });
    const component = Component.define(`${spec.id}_fsm`, { state: Col.u8, ticks: Col.u16 });
    const querySpec = lit({ all: [component] });
    const access = collectAccess(spec.transitions, [component.fields.state, component.fields.ticks]);
    const system: SystemDef = {
      id: `fsm.${spec.id}`, phase: spec.phase, owns: access.owns, reads: access.reads, ownsEvents: [], readsEvents: [],
      run(w): void {
        const stateCol = w.write(component.fields.state);
        const ticksCol = w.write(component.fields.ticks);
        const q = w.query(querySpec);
        for (let i = 0; i < q.count; i += 1) {
          const slot = q.slotAt(i);
          const ent = q.entityAt(i);
          const cur = stateCol.get(slot);
          const nextTicks = Math.min(0xffff, ticksCol.get(slot) + 1);
          ticksCol.set(slot, nextTicks);
          for (const tr of compiled) {
            if ((tr.fromIdx === -1 ? tr.toIdx === cur : tr.fromIdx !== cur) || nextTicks < tr.minTicks || (tr.when !== undefined && !w.tags.matches(ent, tr.when))) continue;
            stateCol.set(slot, tr.toIdx);
            ticksCol.set(slot, 0);
            if (tr.onEnter !== undefined && tr.onEnter.length > 0) w.applyEffects(ent, ent, tr.onEnter);
            break;
          }
        }
      },
    };
    return { id: spec.id, states: spec.states, state: stateObj, component, transitions: spec.transitions, system };
  },
};
