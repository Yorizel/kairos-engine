import { describe, expect, test } from "bun:test";
import { cueBinding, emitCue, type ContactConfirmed } from "kairos/protocol/cue";
import {
  controllerId,
  entityId,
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
import {
  MAX_PHASE_BIT,
  PHASE_ALL_64,
  PHASE_NONE,
  phaseMask,
  phaseMaskContains,
  phaseMaskEquals,
  phaseMaskIntersects,
  phaseMaskUnion,
} from "kairos/protocol/phase";
import { hashSnapshotViews, readonlyNumericView } from "kairos/protocol/snapshot";
import { isValidVolume, volumeBoundingRadius, volumeContainsPoint, type SpatialVolume } from "kairos/protocol/volume";

describe("kairos/protocol/ids", () => {
  test("creates, normalizes -0, and strictly validates branded IDs without casts", () => {
    const e = entityId(42);
    const t0 = simTick(-0);
    const t1 = nextTick(t0);
    const c = controllerId(7);
    const s = seqNo(1);
    const sock = socketId("hand_r");
    const h = stateHash(0xffff_ffff);

    expect(e).toBe(entityId(42));
    expect(Object.is(t0, 0)).toBe(true);
    expect(t1).toBe(simTick(1));
    expect(c).toBe(controllerId(7));
    expect(s).toBe(seqNo(1));
    expect(sock).toBe(socketId("hand_r"));
    expect(h).toBe(stateHash(0xffff_ffff));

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

describe("kairos/protocol/phase", () => {
  test("supports 64-bit fast path, bounded overflow bits, and trims trailing zeros on union", () => {
    const p0 = phaseMask(0);
    const p31 = phaseMask(31);
    const p32 = phaseMask(32);
    const p63 = phaseMask(63);
    const p70 = phaseMask(70);
    const p130 = phaseMask(130);

    expect(phaseMaskContains(p0, 0)).toBe(true);
    expect(phaseMaskContains(p0, 1)).toBe(false);
    expect(phaseMaskContains(p31, 31)).toBe(true);
    expect(phaseMaskContains(p32, 32)).toBe(true);
    expect(phaseMaskContains(p63, 63)).toBe(true);
    expect(phaseMaskContains(p70, 70)).toBe(true);
    expect(phaseMaskContains(p70, 69)).toBe(false);
    expect(phaseMaskContains(p130, 130)).toBe(true);

    expect(phaseMaskIntersects(p0, PHASE_ALL_64)).toBe(true);
    expect(phaseMaskIntersects(p0, PHASE_NONE)).toBe(false);
    expect(phaseMaskIntersects(p0, p32)).toBe(false);
    expect(phaseMaskIntersects(p70, p130)).toBe(false);

    const combined = phaseMaskUnion(phaseMaskUnion(p0, p63), p70);
    expect(phaseMaskIntersects(combined, p0)).toBe(true);
    expect(phaseMaskIntersects(combined, p63)).toBe(true);
    expect(phaseMaskIntersects(combined, p70)).toBe(true);
    expect(phaseMaskIntersects(combined, p130)).toBe(false);
    expect(phaseMaskEquals(combined, phaseMaskUnion(p70, phaseMaskUnion(p63, p0)))).toBe(true);
    expect(phaseMaskEquals(combined, p0)).toBe(false);

    const trimmed = phaseMaskUnion({ lo: 1, hi: 0, overflow: [0, 0] }, { lo: 2, hi: 0 });
    expect(trimmed.overflow).toBeUndefined();
    expect(trimmed).toEqual({ lo: 3, hi: 0 });

    expect(() => phaseMask(-1)).toThrow(RangeError);
    expect(() => phaseMask(MAX_PHASE_BIT + 1)).toThrow(RangeError);
  });
});

describe("kairos/protocol/volume", () => {
  test("contains points consistently across all 7 canonical shapes including non-orthogonal yaw", () => {
    const worldOrigin = lit({ kind: "world", x: 0, y: 0, z: 0 });
    const shapes: ReadonlyArray<{
      readonly volume: SpatialVolume;
      readonly inside: readonly [number, number, number];
      readonly outside: readonly [number, number, number];
    }> = [
      {
        volume: { shape: "sphere", anchor: worldOrigin, radius: 5 },
        inside: [3, 4, 0],
        outside: [4, 4, 0],
      },
      {
        volume: { shape: "cylinder", anchor: worldOrigin, radius: 3, halfHeight: 2 },
        inside: [2, 1.5, 2],
        outside: [2, 2.5, 0],
      },
      {
        volume: { shape: "annulus", anchor: worldOrigin, innerRadius: 2, outerRadius: 5, halfHeight: 1 },
        inside: [3, 0.5, 0],
        outside: [1, 0, 0],
      },
      {
        // Non-orthogonal yaw = +pi/4: local +Z points to (+sin, +cos) = (+0.707, +0.707)
        volume: { shape: "obb", anchor: worldOrigin, halfX: 1, halfY: 1, halfZ: 5, yaw: Math.PI / 4 },
        inside: [3, 0, 3],
        outside: [-3, 0, 3],
      },
      {
        volume: { shape: "corridor", anchor: worldOrigin, length: 10, halfWidth: 1, halfHeight: 2, yaw: Math.PI / 4 },
        inside: [3, 0, 3],
        outside: [-3, 0, 3],
      },
      {
        volume: { shape: "cone", anchor: worldOrigin, radius: 10, halfAngleRad: Math.PI / 6, yaw: Math.PI / 4, halfHeight: 2 },
        inside: [3, 0, 3],
        outside: [-3, 0, 3],
      },
      {
        volume: { shape: "capsule", anchor: worldOrigin, halfHeight: 3, radius: 1, yaw: 0, pitch: 0 },
        inside: [0, 3.5, 0],
        outside: [2, 0, 0],
      },
    ];

    for (const entry of shapes) {
      const [ix, iy, iz] = entry.inside;
      const [ox, oy, oz] = entry.outside;
      expect(isValidVolume(entry.volume)).toBe(true);
      expect(volumeContainsPoint(entry.volume, 0, 0, 0, ix, iy, iz)).toBe(true);
      expect(volumeContainsPoint(entry.volume, 0, 0, 0, ox, oy, oz)).toBe(false);
      expect(volumeBoundingRadius(entry.volume)).toBeGreaterThan(0);
    }

    // Full-circle cone (halfAngleRad === Math.PI) accepts opposite direction
    const fullCone: SpatialVolume = {
      shape: "cone",
      anchor: worldOrigin,
      radius: 5,
      halfAngleRad: Math.PI,
      yaw: 0,
      halfHeight: 1,
    };
    expect(volumeContainsPoint(fullCone, 0, 0, 0, 0, 0, -4)).toBe(true);

    // Invalid/negative dimensions rejected cleanly
    const badSphere: SpatialVolume = { shape: "sphere", anchor: worldOrigin, radius: -5 };
    const badCapsule: SpatialVolume = { shape: "capsule", anchor: worldOrigin, halfHeight: -3, radius: 1, yaw: 0, pitch: 0 };
    const badCone: SpatialVolume = { shape: "cone", anchor: worldOrigin, radius: 5, halfAngleRad: -0.5, yaw: 0, halfHeight: 1 };
    const badAnnulus: SpatialVolume = { shape: "annulus", anchor: worldOrigin, innerRadius: 5, outerRadius: 2, halfHeight: 1 };
    expect(volumeContainsPoint(badSphere, 0, 0, 0, 3, 4, 0)).toBe(false);
    expect(volumeContainsPoint(badCapsule, 0, 0, 0, 0, 3, 0)).toBe(false);
    expect(volumeContainsPoint(badCone, 0, 0, 0, 0, 0, 3)).toBe(false);
    expect(volumeContainsPoint(badAnnulus, 0, 0, 0, 3, 0, 0)).toBe(false);
    expect(() => volumeBoundingRadius(badSphere)).toThrow(RangeError);
  });
});

describe("kairos/protocol/intent and cue", () => {
  test("sorts IntentEnvelopes deterministically by (tick, controller, seq)", () => {
    const a: IntentEnvelope = {
      tick: simTick(2),
      controller: controllerId(1),
      seq: seqNo(0),
      intent: { kind: "discrete", actionId: "dash", pressed: true },
    };
    const b: IntentEnvelope = {
      tick: simTick(1),
      controller: controllerId(2),
      seq: seqNo(3),
      intent: { kind: "analog", axisId: "move", x: 1, y: 0, magnitude: 1 },
    };
    const c: IntentEnvelope = {
      tick: simTick(1),
      controller: controllerId(2),
      seq: seqNo(1),
      intent: {
        kind: "lineDrag",
        dragId: "aim",
        start: { x: 0, y: 0, z: 0 },
        end: { x: 1, y: 0, z: 1 },
        phase: "move",
      },
    };

    const sorted = [a, b, c].sort(compareIntentEnvelope);
    expect(sorted).toEqual([c, b, a]);
  });

  test("constructs and validates genre-agnostic CueBindings", () => {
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
    const emission = emitCue(withSocket, contact);
    expect(emission.cueId).toBe("sfx.impact");
    expect(emission.socket).toBe(socketId("tip"));
    expect(emission.payload.source).toBe(entityId(1));
    expect(emission.payload.target).toBe(entityId(2));
    expect(emission.payload.targets).toEqual([entityId(2), entityId(3)]);
    expect(emission.payload.normal?.x).toBeCloseTo(0.6, 6);
    expect(() => emitCue(noSocket, { ...contact, key: "  " })).toThrow(RangeError);
    expect(() => emitCue({ trigger: "on_event", key: "k", cueId: " " }, contact)).toThrow(RangeError);
    expect(() => emitCue(noSocket, { ...contact, point: { x: Number.NaN, y: 0, z: 0 } })).toThrow(RangeError);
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
    expect(() => readonlyNumericView(entities, Number.NaN)).toThrow(RangeError);
    expect(() => readonlyNumericView(entities, 5)).toThrow(RangeError);

    // -0 canonicalization and column key-order invariance
    const h1 = hashSnapshotViews(simTick(10), 2, entView, { posX: xView, posY: yView });
    const h2 = hashSnapshotViews(simTick(10), 2, entView, { posY: yView, posX: xZeroView });
    expect(h1).toBe(h2);

    // Full >32-bit SimTick sensitivity
    const hLow = hashSnapshotViews(simTick(0), 2, entView, { posX: xView });
    const hHigh = hashSnapshotViews(simTick(0x1_0000_0000), 2, entView, { posX: xView });
    expect(hLow).not.toBe(hHigh);

    // Full UTF-16 column key sensitivity
    const hKeyA = hashSnapshotViews(simTick(1), 2, entView, { "\u0000": xView });
    const hKeyB = hashSnapshotViews(simTick(1), 2, entView, { "\u0100": xView });
    expect(hKeyA).not.toBe(hKeyB);

    // Invalid entityCount rejected
    expect(() => hashSnapshotViews(simTick(1), -1, entView, { posX: xView })).toThrow(RangeError);
    expect(() => hashSnapshotViews(simTick(1), 3, entView, { posX: xView })).toThrow(RangeError);
  });
});
