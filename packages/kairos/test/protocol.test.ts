import { describe, expect, test } from "bun:test";
import {
  ALL_LAYERS,
  compareIntentEnvelope,
  controllerId,
  detAtan2,
  detCos,
  detHypot2,
  detSin,
  entityId,
  isControllerId,
  isEntityId,
  layer,
  layersIntersect,
  lit,
  nextTick,
  seqNo,
  simTick,
  stateHash,
  type IntentEnvelope,
  type VolumeShape,
} from "kairos/sim";
import { hashSnapshotColumns, readonlyNumericView } from "../src/protocol/snapshot.ts";
import { isValidVolumeShape } from "../src/protocol/volume.ts";
import { shapeContainsPoint } from "./_volume_oracle.ts";

describe("protocol: IDs, LayerMask, VolumeShape, IntentEnvelope & Math", () => {
  test("creates and strictly validates branded IDs (EntityId & ControllerId >= 1, never 0)", () => {
    const e = entityId(42);
    const t0 = simTick(-0);
    const t1 = nextTick(t0);
    const c = controllerId(7);
    const s = seqNo(0);
    const h = stateHash(0xffff_ffff);

    expect(e).toBe(entityId(42));
    expect(Object.is(t0, 0)).toBe(true);
    expect(t1).toBe(simTick(1));
    expect(c).toBe(controllerId(7));
    expect(s).toBe(seqNo(0));
    expect(h).toBe(stateHash(0xffff_ffff));

    expect(isEntityId(0)).toBe(false);
    expect(isControllerId(0)).toBe(false);
    expect(() => entityId(0)).toThrow(RangeError);
    expect(() => controllerId(0)).toThrow(RangeError);
    expect(() => simTick(Number.NaN)).toThrow(RangeError);
    expect(() => seqNo(0x1_0000_0000)).toThrow(RangeError);
    expect(() => stateHash(-1)).toThrow(RangeError);
    expect(lit(["a", "b"])).toEqual(["a", "b"]);
  });

  test("LayerMask supports 32-bit zero-alloc bitmasks and validates bit range 0..31", () => {
    const l0 = layer(0);
    const l15 = layer(15);
    const l31 = layer(31);

    expect(layersIntersect(l0, ALL_LAYERS)).toBe(true);
    expect(layersIntersect(l0, 0)).toBe(false);
    expect(layersIntersect(l0, l31)).toBe(false);

    const combined = (l0 | l15 | l31) >>> 0;
    expect(layersIntersect(combined, l0)).toBe(true);
    expect(layersIntersect(combined, l15)).toBe(true);
    expect(layersIntersect(combined, l31)).toBe(true);

    expect(() => layer(-1)).toThrow(RangeError);
    expect(() => layer(32)).toThrow(RangeError);
  });

  test("VolumeShape contains points consistently across all 6 canonical shapes including non-orthogonal yaw", () => {
    const zero = { x: 0, y: 0, z: 0 };
    const shapes: ReadonlyArray<{
      readonly shape: VolumeShape;
      readonly yaw: number;
      readonly inside: readonly [number, number, number];
      readonly outside: readonly [number, number, number];
    }> = [
      { shape: { shape: "sphere", radius: 5 }, yaw: 0, inside: [3, 4, 0], outside: [4, 4, 0] },
      { shape: { shape: "cylinder", radius: 3, halfHeight: 2 }, yaw: 0, inside: [2, 1.5, 2], outside: [2, 2.5, 0] },
      { shape: { shape: "annulus", innerRadius: 2, outerRadius: 5, halfHeight: 1 }, yaw: 0, inside: [3, 0.5, 0], outside: [1, 0, 0] },
      { shape: { shape: "obb", halfX: 1, halfY: 1, halfZ: 5 }, yaw: Math.PI / 4, inside: [3, 0, 3], outside: [-3, 0, 3] },
      { shape: { shape: "corridor", length: 10, halfWidth: 1, halfHeight: 2 }, yaw: Math.PI / 4, inside: [3, 0, 3], outside: [-3, 0, 3] },
      { shape: { shape: "cone", radius: 10, halfAngleRad: Math.PI / 6, halfHeight: 2 }, yaw: Math.PI / 4, inside: [3, 0, 3], outside: [-3, 0, 3] },
    ];
    for (const entry of shapes) {
      const [ix, iy, iz] = entry.inside;
      const [ox, oy, oz] = entry.outside;
      expect(isValidVolumeShape(entry.shape)).toBe(true);
      expect(shapeContainsPoint(entry.shape, zero, entry.yaw, { x: ix, y: iy, z: iz })).toBe(true);
      expect(shapeContainsPoint(entry.shape, zero, entry.yaw, { x: ox, y: oy, z: oz })).toBe(false);
    }
    expect(shapeContainsPoint({ shape: "cone", radius: 5, halfAngleRad: Math.PI, halfHeight: 1 }, zero, 0, { x: 0, y: 0, z: -4 })).toBe(true);
    expect(shapeContainsPoint({ shape: "sphere", radius: -5 }, zero, 0, { x: 3, y: 4, z: 0 })).toBe(false);
  });

  test("sorts IntentEnvelopes deterministically by (tick, controller, seq)", () => {
    const a: IntentEnvelope = { tick: simTick(2), controller: controllerId(1), seq: seqNo(0), bufferTicks: 6, intent: { kind: "discrete", actions: ["dash"], pressed: true, point: { x: 3, y: 0, z: 4 } } };
    const b: IntentEnvelope = { tick: simTick(1), controller: controllerId(2), seq: seqNo(3), intent: { kind: "analog", axisId: "move", x: 1, y: 0, magnitude: 1 } };
    const c: IntentEnvelope = { tick: simTick(1), controller: controllerId(2), seq: seqNo(1), intent: { kind: "discrete", actions: ["act"], pressed: true } };
    expect([a, b, c].toSorted(compareIntentEnvelope)).toEqual([c, b, a]);
  });

  test("hashes snapshot columns deterministically with key-order & -0/+0 invariance", () => {
    const entities = new Uint32Array([1, 2]);
    const posX = new Float64Array([1.5, -0]);
    const posXZero = new Float64Array([1.5, 0]);
    const posY = new Float64Array([2.5, 3.5]);
    const xView = readonlyNumericView(posX);
    expect(xView.get(0)).toBe(1.5);
    expect(() => xView.get(2)).toThrow(RangeError);

    const h1 = hashSnapshotColumns(simTick(10), 2, entities, [{ name: "posX", data: posX, length: 2 }, { name: "posY", data: posY, length: 2 }]);
    const h2 = hashSnapshotColumns(simTick(10), 2, entities, [{ name: "posY", data: posY, length: 2 }, { name: "posX", data: posXZero, length: 2 }]);
    expect(h1).toBe(h2);
    expect(hashSnapshotColumns(simTick(0), 2, entities, [{ name: "posX", data: posX, length: 2 }])).not.toBe(
      hashSnapshotColumns(simTick(0x1_0000_0000), 2, entities, [{ name: "posX", data: posX, length: 2 }]),
    );
  });

  test("produces bit-identical trig, atan2, and hypot outputs across Bun (JSC) and Node (V8)", () => {
    const angles = [-7.3, -Math.PI, -Math.PI / 4, 0, 0.123456789, 1.23456789, Math.PI, 12.345];
    const pairs: ReadonlyArray<readonly [number, number]> = [
      [0, 0], [1, 0], [0, 1], [-1, 0], [0, -1], [3, 4], [-3, 4], [3, -4], [-3, -4], [0.2, 5.7], [-5.7, 0.2],
    ];
    const bunValues = [
      ...angles.map((a) => detSin(a)),
      ...angles.map((a) => detCos(a)),
      ...pairs.map(([y, x]) => detAtan2(y, x)),
      detHypot2(3.5, 2.25),
    ];
    expect(Number.isFinite(detSin(1e18)) && Math.abs(detSin(1e18)) <= 1.0001).toBe(true);
    expect(Number.isFinite(detCos(1e300)) && Math.abs(detCos(1e300)) <= 1.0001).toBe(true);

    const script = [
      `import { detSin, detCos, detAtan2, detHypot2 } from "${import.meta.dir}/../src/protocol/math.ts";`,
      `const angles = ${JSON.stringify(angles)};`,
      `const pairs = ${JSON.stringify(pairs)};`,
      "console.log(JSON.stringify([...angles.map(detSin), ...angles.map(detCos), ...pairs.map(([y, x]) => detAtan2(y, x)), detHypot2(3.5, 2.25)]));",
    ].join("\n");
    const proc = Bun.spawnSync(["node", "--input-type=module", "-e", script], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(0);
    expect(JSON.parse(new TextDecoder().decode(proc.stdout))).toEqual(bunValues);
  });
});
