// Internal fixed-capacity InstancedMesh pool (re-exported via kairos/client/scene) — O(1) free-list slots, zero-scale release,
// bounded GPU addUpdateRange uploads (never calls clearUpdateRanges so multiple flushes before one render never lose data!).

import {
  Color,
  InstancedMesh,
  Matrix4,
  StaticDrawUsage,
  type BufferGeometry,
  type Material,
  type Object3D,
} from "three/webgpu";

export interface InstancePoolOptions {
  readonly parent: Object3D;
  readonly geometry: BufferGeometry;
  readonly material: Material;
  readonly capacity: number;
  readonly colors?: boolean;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
}

export interface InstancePool {
  readonly mesh: InstancedMesh;
  readonly capacity: number;
  readonly live: number;
  /** Acquires a stable slot index in `0..capacity-1`, or `-1` when full. */
  acquire(): number;
  set(slot: number, matrix: Matrix4, color?: number | Color): void;
  release(slot: number): void;
  /** Uploads dirty matrix/color spans to GPU without discarding pending spans from earlier flushes. */
  flush(): void;
  dispose(): void;
}

const ZERO_MAT = new Matrix4().makeScale(0, 0, 0);
const WHITE = new Color(0xffffff);

export function makeInstancePool(options: InstancePoolOptions): InstancePool {
  if (!Number.isInteger(options.capacity) || options.capacity <= 0) {
    throw new RangeError(`Invalid InstancePool capacity: ${String(options.capacity)}`);
  }
  const cap = options.capacity;
  const useColors = options.colors !== false;
  const mesh = new InstancedMesh(options.geometry, options.material, cap);
  // Explicitly force StaticDrawUsage so WebGPURenderer uploads ONLY dirty ranges marked by `flush()` (never every idle frame on T480!).
  mesh.instanceMatrix.setUsage(StaticDrawUsage);
  mesh.frustumCulled = false;
  mesh.castShadow = options.castShadow === true;
  mesh.receiveShadow = options.receiveShadow === true;
  if (useColors) {
    for (let i = 0; i < cap; i += 1) mesh.setColorAt(i, WHITE);
    mesh.instanceColor?.setUsage(StaticDrawUsage);
  }
  mesh.count = 0;
  options.parent.add(mesh);

  const free: number[] = Array.from({ length: cap }, (_, i) => cap - 1 - i);
  const occupied = new Uint8Array(cap);
  const scratchColor = new Color();
  const st = { live: 0, highWater: 0, matMin: cap, matMax: -1, colMin: cap, colMax: -1 };

  function markMat(slot: number): void {
    if (slot < st.matMin) st.matMin = slot;
    if (slot > st.matMax) st.matMax = slot;
  }

  function markCol(slot: number): void {
    if (slot < st.colMin) st.colMin = slot;
    if (slot > st.colMax) st.colMax = slot;
  }

  return {
    mesh,
    capacity: cap,
    get live(): number { return st.live; },
    acquire(): number {
      const slot = free.pop();
      if (slot === undefined) return -1;
      occupied[slot] = 1;
      st.live += 1;
      // Reset recycled slot color to white so previous occupant's tint never leaks!
      if (useColors) {
        mesh.setColorAt(slot, WHITE);
        markCol(slot);
      }
      if (slot + 1 > st.highWater) {
        st.highWater = slot + 1;
        mesh.count = st.highWater;
      }
      return slot;
    },
    set(slot, matrix, color): void {
      if (slot < 0 || slot >= cap || occupied[slot] !== 1) return;
      mesh.setMatrixAt(slot, matrix);
      markMat(slot);
      if (useColors && color !== undefined) {
        mesh.setColorAt(slot, typeof color === "number" ? scratchColor.setHex(color) : color);
        markCol(slot);
      }
    },
    release(slot): void {
      if (slot < 0 || slot >= cap || occupied[slot] !== 1) return;
      occupied[slot] = 0;
      st.live -= 1;
      mesh.setMatrixAt(slot, ZERO_MAT);
      markMat(slot);
      free.push(slot);
      while (st.highWater > 0 && occupied[st.highWater - 1] === 0) st.highWater -= 1;
      mesh.count = st.highWater;
    },
    flush(): void {
      if (st.matMax >= st.matMin) {
        mesh.instanceMatrix.addUpdateRange(st.matMin * 16, (st.matMax - st.matMin + 1) * 16);
        mesh.instanceMatrix.needsUpdate = true;
        st.matMin = cap;
        st.matMax = -1;
      }
      if (useColors && st.colMax >= st.colMin && mesh.instanceColor !== null) {
        mesh.instanceColor.addUpdateRange(st.colMin * 3, (st.colMax - st.colMin + 1) * 3);
        mesh.instanceColor.needsUpdate = true;
        st.colMin = cap;
        st.colMax = -1;
      }
    },
    dispose(): void {
      options.parent.remove(mesh);
      mesh.dispose();
    },
  };
}
