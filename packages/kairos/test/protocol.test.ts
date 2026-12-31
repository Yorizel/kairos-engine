import { describe, expect, test } from "bun:test";
import { cueBinding, type ContactConfirmed, type CueEmission } from "kairos/protocol/cue";
import {
  controllerId,
  entityId,
  isControllerId,
  isEntityId,
  isSeqNo,
  isSimTick,
  isSocketId,
  isStateHash,
  lit,
  nextTick,
  seqNo,
  simTick,
  socketId,
  stateHash,
} from "kairos/protocol/ids";
import { compareIntentEnvelope, type IntentEnvelope } from "kairos/protocol/intent";
import { detAtan2, detCos, detHypot2, detHypot3, detSin } from "kairos/protocol/math";
import {
  MAX_PHASE_BIT,
  PHASE_ALL,
  PHASE_NONE,
  phaseMask,
  phaseMaskContains,
  phaseMaskIntersects,
  phaseMaskUnion,
} from "kairos/protocol/phase";
import { hashSnapshotViews, readonlyNumericView } from "kairos/protocol/snapshot";
import { isValidVolume, volumeBoundingRadius, volumeContainsPoint, type SpatialVolume } from "kairos/protocol/volume";

describe("kairos/protocol/ids", () => {
  test("creates and strictly validates branded IDs (EntityId & ControllerId >= 1, never 0)", () => {
    const e = entityId(42);
    const t0 = simTick(-0);
    const t1 = nextTick(t0);
    const c = controllerId(7);
    const s = seqNo(0);
    const sock = socketId("hand_r");
    const h = stateHash(0xffff_ffff);

    expect(e).toBe(entityId(42));
    expect(Object.is(t0, 0)).toBe(true);
    expect(t1).toBe(simTick(1));
    expect(c).toBe(controllerId(7));
    expect(s).toBe(seqNo(0));
    expect(sock).toBe(socketId("hand_r"));
    expect(h).toBe(stateHash(0xffff_ffff));

    expect(isEntityId(0)).toBe(false);
    expect(isControllerId(0)).toBe(false);
    expect(() => entityId(0)).toThrow(RangeError);
    expect(() => controllerId(0)).toThrow(RangeError);

    expect(isEntityId(-1)).toBe(false);
    expect(isEntityId(1.5)).toBe(false);
    expect(isSimTick(Number.NaN)).toBe(false);
    expect(isSeqNo(0x1_0000_0000)).toBe(false);
    expect(isSocketId("   ")).toBe(false);
    expect(isSocketId(" hand_r ")).toBe(false);
    expect(isStateHash(-1)).toBe(false);
    expect(isStateHash(Number.NaN)).toBe(false);

    expect(() => entityId(-1)).toThrow(RangeError);
    expect(() => simTick(-5)).toThrow(RangeError);
    expect(() => nextTick(t1, -1)).toThrow(RangeError);
    expect(() => socketId("")).toThrow(RangeError);
    expect(() => socketId(" padded")).toThrow(RangeError);
    expect(() => controllerId(1.2)).toThrow(RangeError);
    expect(() => seqNo(-1)).toThrow(RangeError);
    expect(() => stateHash(-1)).toThrow(RangeError);
    expect(() => stateHash(Number.NaN)).toThrow(RangeError);
    expect(() => stateHash(Number.POSITIVE_INFINITY)).toThrow(RangeError);

    const tuple = lit(["a", "b"]);
    expect(tuple).toEqual(["a", "b"]);
  });
});

describe("kairos/protocol/phase (pure u32)", () => {
  test("supports 32-bit zero-alloc masks and validates bit range 0..31", () => {
    const p0 = phaseMask(0);
    const p15 = phaseMask(15);
    const p31 = phaseMask(31);

    expect(phaseMaskContains(p0, 0)).toBe(true);
    expect(phaseMaskContains(p0, 1)).toBe(false);
    expect(phaseMaskContains(p15, 15)).toBe(true);
    expect(phaseMaskContains(p31, 31)).toBe(true);
    expect(phaseMaskContains(p31, 32)).toBe(false);

    expect(phaseMaskIntersects(p0, PHASE_ALL)).toBe(true);
    expect(phaseMaskIntersects(p0, PHASE_NONE)).toBe(false);
    expect(phaseMaskIntersects(p0, p31)).toBe(false);

    const combined = phaseMaskUnion(phaseMaskUnion(p0, p15), p31);
    expect(phaseMaskIntersects(combined, p0)).toBe(true);
    expect(phaseMaskIntersects(combined, p15)).toBe(true);
    expect(phaseMaskIntersects(combined, p31)).toBe(true);
    expect(combined).toBe(phaseMaskUnion(p31, phaseMaskUnion(p15, p0)));

    expect(() => phaseMask(-1)).toThrow(RangeError);
    expect(() => phaseMask(MAX_PHASE_BIT + 1)).toThrow(RangeError);
  });
});

describe("kairos/protocol/volume (unified { shape, anchor, yaw })", () => {
  test("contains points consistently across all 7 canonical shapes including non-orthogonal yaw", () => {
    const worldOrigin = lit({ kind: "world", x: 0, y: 0, z: 0 });
    const zero = { x: 0, y: 0, z: 0 };
    const shapes: ReadonlyArray<{
      readonly volume: SpatialVolume;
      readonly inside: readonly [number, number, number];
      readonly outside: readonly [number, number, number];
    }> = [
      { volume: { shape: { shape: "sphere", radius: 5 }, anchor: worldOrigin, yaw: 0 }, inside: [3, 4, 0], outside: [4, 4, 0] },
      { volume: { shape: { shape: "cylinder", radius: 3, halfHeight: 2 }, anchor: worldOrigin, yaw: 0 }, inside: [2, 1.5, 2], outside: [2, 2.5, 0] },
      { volume: { shape: { shape: "annulus", innerRadius: 2, outerRadius: 5, halfHeight: 1 }, anchor: worldOrigin, yaw: 0 }, inside: [3, 0.5, 0], outside: [1, 0, 0] },
      { volume: { shape: { shape: "obb", halfX: 1, halfY: 1, halfZ: 5 }, anchor: worldOrigin, yaw: Math.PI / 4 }, inside: [3, 0, 3], outside: [-3, 0, 3] },
      { volume: { shape: { shape: "corridor", length: 10, halfWidth: 1, halfHeight: 2 }, anchor: worldOrigin, yaw: Math.PI / 4 }, inside: [3, 0, 3], outside: [-3, 0, 3] },
      { volume: { shape: { shape: "cone", radius: 10, halfAngleRad: Math.PI / 6, halfHeight: 2 }, anchor: worldOrigin, yaw: Math.PI / 4 }, inside: [3, 0, 3], outside: [-3, 0, 3] },
      { volume: { shape: { shape: "capsule", halfHeight: 3, radius: 1, pitch: 0 }, anchor: worldOrigin, yaw: 0 }, inside: [0, 3.5, 0], outside: [2, 0, 0] },
    ];

    for (const entry of shapes) {
      const [ix, iy, iz] = entry.inside;
      const [ox, oy, oz] = entry.outside;
      expect(isValidVolume(entry.volume)).toBe(true);
      expect(volumeContainsPoint(entry.volume, zero, { x: ix, y: iy, z: iz })).toBe(true);
      expect(volumeContainsPoint(entry.volume, zero, { x: ox, y: oy, z: oz })).toBe(false);
      expect(volumeBoundingRadius(entry.volume.shape)).toBeGreaterThan(0);
    }

    const fullCone: SpatialVolume = {
      shape: { shape: "cone", radius: 5, halfAngleRad: Math.PI, halfHeight: 1 },
      anchor: worldOrigin,
      yaw: 0,
    };
    expect(volumeContainsPoint(fullCone, zero, { x: 0, y: 0, z: -4 })).toBe(true);

    const badSphere: SpatialVolume = { shape: { shape: "sphere", radius: -5 }, anchor: worldOrigin, yaw: 0 };
    expect(volumeContainsPoint(badSphere, zero, { x: 3, y: 4, z: 0 })).toBe(false);
    expect(() => volumeBoundingRadius(badSphere.shape)).toThrow(RangeError);
  });
});

describe("kairos/protocol/intent and cue", () => {
  test("sorts IntentEnvelopes deterministically by (tick, controller, seq) with optional 3D point and bufferTicks", () => {
    const a: IntentEnvelope = {
      tick: simTick(2),
      controller: controllerId(1),
      seq: seqNo(0),
      bufferTicks: 6,
      intent: { kind: "discrete", actionId: "dash", pressed: true, point: { x: 3, y: 0, z: 4 } },
    };
    const b: IntentEnvelope = {
      tick: simTick(1),
      controller: controllerId(2),
      seq: seqNo(3),
      intent: { kind: "analog", axisId: "move", x: 1, y: 0, magnitude: 1, point: { x: 1, y: 0, z: 2 } },
    };
    const c: IntentEnvelope = {
      tick: simTick(1),
      controller: controllerId(2),
      seq: seqNo(1),
      intent: { kind: "discrete", actionId: "act", pressed: true },
    };
    expect([a, b, c].toSorted(compareIntentEnvelope)).toEqual([c, b, a]);
  });

  test("constructs CueBindings and declarative CueEmission payloads directly", () => {
    const noSocket = cueBinding("on_window", "swing_active", "vfx.arc");
    expect(noSocket).toEqual({ trigger: "on_window", key: "swing_active", cueId: "vfx.arc" });
    expect("socket" in noSocket).toBe(false);

    const withSocket = cueBinding("on_event", "contact", "sfx.impact", socketId("tip"));
    expect(withSocket.socket).toBe(socketId("tip"));
    expect(() => cueBinding("on_event", "  ", "sfx.impact")).toThrow(RangeError);
    expect(() => cueBinding("on_event", "contact", "")).toThrow(RangeError);

    const contact: ContactConfirmed = {
      source: entityId(1),
      target: entityId(2),
      targets: [entityId(2), entityId(3)],
      point: { x: 3, y: 0, z: 4 },
      normal: { x: 0.6, y: 0, z: 0.8 },
      key: "contact",
      tick: simTick(9),
    };
    const emission: CueEmission = {
      cueId: withSocket.cueId,
      trigger: withSocket.trigger,
      ...(withSocket.socket === undefined ? {} : { socket: withSocket.socket }),
      payload: contact,
    };
    expect(emission.payload.targets).toEqual([entityId(2), entityId(3)]);
  });
});

describe("kairos/protocol/snapshot", () => {
  test("validates view bounds strictly and hashes full 53-bit ticks, UTF-16 keys, and key-order invariance", () => {
    const entities = new Uint32Array([1, 2]);
    const posX = new Float64Array([1.5, -0]);
    const posXZero = new Float64Array([1.5, 0]);
    const posY = new Float64Array([2.5, 3.5]);

    const entView = readonlyNumericView(entities);
    const xView = readonlyNumericView(posX);
    const xZeroView = readonlyNumericView(posXZero);
    const yView = readonlyNumericView(posY);

    expect("buffer" in xView).toBe(false);
    expect(xView.length).toBe(2);
    expect(xView.byteLength).toBe(16);
    expect(xView.get(0)).toBe(1.5);
    expect(() => xView.get(2)).toThrow(RangeError);
    expect(() => xView.get(0.5)).toThrow(RangeError);
    expect(() => xView.get(Number.NaN)).toThrow(RangeError);

    const h1 = hashSnapshotViews(simTick(10), 2, entView, { posX: xView, posY: yView });
    const h2 = hashSnapshotViews(simTick(10), 2, entView, { posY: yView, posX: xZeroView });
    expect(h1).toBe(h2);

    const hLow = hashSnapshotViews(simTick(0), 2, entView, { posX: xView });
    const hHigh = hashSnapshotViews(simTick(0x1_0000_0000), 2, entView, { posX: xView });
    expect(hLow).not.toBe(hHigh);

    const hKeyA = hashSnapshotViews(simTick(1), 2, entView, { "\u0000": xView });
    const hKeyB = hashSnapshotViews(simTick(1), 2, entView, { "\u0100": xView });
    expect(hKeyA).not.toBe(hKeyB);

    expect(() => hashSnapshotViews(simTick(1), -1, entView, { posX: xView })).toThrow(RangeError);
  });
});

describe("kairos/protocol/math (cross-engine Bun JSC === Node V8 determinism)", () => {
  test("produces bit-identical trig, atan2, and hypot outputs in Bun and Node", () => {
    const angles = [-7.3, -Math.PI, -Math.PI / 4, 0, 0.123456789, 1.23456789, Math.PI, 12.345];
    const pairs: ReadonlyArray<readonly [number, number]> = [
      [0, 0], [1, 0], [0, 1], [-1, 0], [0, -1], [3, 4], [-3, 4], [3, -4], [-3, -4], [0.2, 5.7], [-5.7, 0.2],
    ];
    const bunValues = [
      ...angles.map((a) => detSin(a)),
      ...angles.map((a) => detCos(a)),
      ...pairs.map(([y, x]) => detAtan2(y, x)),
      detHypot2(3.5, 2.25),
      detHypot3(1e100, 2e100, 3e100),
    ];
    for (const a of angles) {
      expect(Math.abs(detSin(a) - Math.sin(a))).toBeLessThan(1e-12);
      expect(Math.abs(detCos(a) - Math.cos(a))).toBeLessThan(1e-12);
    }
    for (const [y, x] of pairs) {
      expect(Math.abs(detAtan2(y, x) - Math.atan2(y, x))).toBeLessThan(1e-10);
    }
    // Huge angle reduction stays bounded in [-1, 1] and finite!
    expect(Number.isFinite(detSin(1e18)) && Math.abs(detSin(1e18)) <= 1.0001).toBe(true);
    expect(Number.isFinite(detCos(1e300)) && Math.abs(detCos(1e300)) <= 1.0001).toBe(true);

    const script = [
      `import { detSin, detCos, detAtan2, detHypot2, detHypot3 } from "${import.meta.dir}/../src/protocol/math.ts";`,
      `const angles = ${JSON.stringify(angles)};`,
      `const pairs = ${JSON.stringify(pairs)};`,
      "const out = [...angles.map(detSin), ...angles.map(detCos), ...pairs.map(([y, x]) => detAtan2(y, x)), detHypot2(3.5, 2.25), detHypot3(1e100, 2e100, 3e100)];",
      "console.log(JSON.stringify(out));",
    ].join("\n");
    const proc = Bun.spawnSync(["node", "--input-type=module", "-e", script], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(0);
    const nodeValues: unknown = JSON.parse(new TextDecoder().decode(proc.stdout));
    expect(nodeValues).toEqual(bunValues);
  });
});
