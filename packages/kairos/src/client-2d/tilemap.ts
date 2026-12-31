// kairos/client-2d/tilemap — Single-quad GPU Tilemap Layer (Phaser 4 TilemapGPULayer style):
// 1 quad + rgba8unorm index BufferImageSource + tile atlas + lazy dual WGSL/GLSL shader (zero seams at any zoom, coalesced dirty uploads).

import {
  BufferImageSource,
  GlProgram,
  GpuProgram,
  Mesh,
  MeshGeometry,
  Shader,
  Texture,
  UniformGroup,
  type Renderer,
  type TextureSource,
} from "pixi.js";

export interface Tilemap2dOptions {
  readonly cols: number;
  readonly rows: number;
  readonly tileSize: number;
  readonly atlas: TextureSource;
  readonly tiles: Uint16Array;
  /** Optional flip flags per tile (bit 0 = flipX, bit 1 = flipY). */
  readonly flips?: Uint8Array;
}

export interface Tilemap2d {
  readonly view: Mesh<MeshGeometry, Shader>;
  readonly cols: number;
  readonly rows: number;
  readonly tileSize: number;
  readonly dirtySpan: readonly [start: number, end: number] | undefined;
  get(col: number, row: number): number;
  set(col: number, row: number, tileId: number, flip?: number): void;
  flush(): boolean;
  /** Binds the active backend shader (WGSL on WebGPU, GLSL on WebGL) lazily so headless/WebGPU never touches `document`. */
  attach(renderer: Pick<Renderer, "name">): void;
  dispose(): void;
}

const WGSL_TILEMAP = /* wgsl */ `
struct GlobalUniforms {
  uProjectionMatrix: mat3x3<f32>,
  uWorldTransformMatrix: mat3x3<f32>,
  uWorldColorAlpha: vec4<f32>,
  uResolution: vec2<f32>,
};
struct LocalUniforms {
  uTransformMatrix: mat3x3<f32>,
  uColor: vec4<f32>,
  uRound: f32,
};
struct TileUniforms {
  uMapSize: vec2<f32>,
  uAtlasGrid: vec2<f32>,
  uAtlasPx: vec2<f32>,
};
@group(0) @binding(0) var<uniform> globalUniforms: GlobalUniforms;
@group(1) @binding(0) var<uniform> localUniforms: LocalUniforms;
@group(2) @binding(0) var<uniform> tileUniforms: TileUniforms;
@group(2) @binding(1) var uIndexTex: texture_2d<f32>;
@group(2) @binding(2) var uAtlasTex: texture_2d<f32>;
@group(2) @binding(3) var uAtlasSampler: sampler;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn mainVert(@location(0) aPosition: vec2<f32>, @location(1) aUV: vec2<f32>) -> VSOut {
  let mvp = globalUniforms.uProjectionMatrix * globalUniforms.uWorldTransformMatrix * localUniforms.uTransformMatrix;
  var out: VSOut;
  out.pos = vec4<f32>((mvp * vec3<f32>(aPosition, 1.0)).xy, 0.0, 1.0);
  out.uv = aUV;
  return out;
}

@fragment
fn mainFrag(@location(0) vUV: vec2<f32>) -> @location(0) vec4<f32> {
  let mapCoord = vUV * tileUniforms.uMapSize;
  let cell = clamp(vec2<i32>(floor(mapCoord)), vec2<i32>(0), vec2<i32>(tileUniforms.uMapSize) - vec2<i32>(1));
  let packed = textureLoad(uIndexTex, cell, 0);
  let tileId = i32(round(packed.r * 255.0)) + i32(round(packed.g * 255.0)) * 256;
  let flipBits = i32(round(packed.b * 255.0));
  var localUV = fract(mapCoord);
  if ((flipBits & 1) != 0) { localUV.x = 1.0 - localUV.x; }
  if ((flipBits & 2) != 0) { localUV.y = 1.0 - localUV.y; }
  let cols = max(1.0, tileUniforms.uAtlasGrid.x);
  let idx = f32(max(0, tileId - 1));
  let tileCol = idx - floor(idx / cols) * cols;
  let tileRow = floor(idx / cols);
  let halfTexel = vec2<f32>(0.5) / max(tileUniforms.uAtlasPx, vec2<f32>(1.0));
  let tileMin = vec2<f32>(tileCol, tileRow) / tileUniforms.uAtlasGrid + halfTexel;
  let tileMax = vec2<f32>(tileCol + 1.0, tileRow + 1.0) / tileUniforms.uAtlasGrid - halfTexel;
  let sampleUV = mix(tileMin, tileMax, clamp(localUV, vec2<f32>(0.0), vec2<f32>(1.0)));
  let texel = textureSampleLevel(uAtlasTex, uAtlasSampler, sampleUV, 0.0);
  if (tileId <= 0 || texel.a <= 0.001) { discard; }
  return texel * localUniforms.uColor * globalUniforms.uWorldColorAlpha;
}
`;

export const TILEMAP_GLSL_VERT = `#version 300 es
in vec2 aPosition;
in vec2 aUV;
out vec2 vUV;
uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;
void main() {
  mat3 mvp = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix;
  gl_Position = vec4((mvp * vec3(aPosition, 1.0)).xy, 0.0, 1.0);
  vUV = aUV;
}
`;

export const TILEMAP_GLSL_FRAG = `#version 300 es
precision highp float;
in vec2 vUV;
out vec4 finalColor;
uniform vec2 uMapSize;
uniform vec2 uAtlasGrid;
uniform vec2 uAtlasPx;
uniform vec4 uColor;
uniform vec4 uWorldColorAlpha;
uniform sampler2D uIndexTex;
uniform sampler2D uAtlasTex;
void main() {
  vec2 mapCoord = vUV * uMapSize;
  ivec2 cell = clamp(ivec2(floor(mapCoord)), ivec2(0), ivec2(uMapSize) - ivec2(1));
  vec4 packed = texelFetch(uIndexTex, cell, 0);
  int tileId = int(floor(packed.r * 255.0 + 0.5)) + int(floor(packed.g * 255.0 + 0.5)) * 256;
  int flipBits = int(floor(packed.b * 255.0 + 0.5));
  vec2 localUV = fract(mapCoord);
  if ((flipBits & 1) != 0) localUV.x = 1.0 - localUV.x;
  if ((flipBits & 2) != 0) localUV.y = 1.0 - localUV.y;
  float cols = max(1.0, uAtlasGrid.x);
  float idx = float(max(0, tileId - 1));
  float tileCol = mod(idx, cols);
  float tileRow = floor(idx / cols);
  vec2 halfTexel = vec2(0.5) / max(uAtlasPx, vec2(1.0));
  vec2 tileMin = vec2(tileCol, tileRow) / uAtlasGrid + halfTexel;
  vec2 tileMax = vec2(tileCol + 1.0, tileRow + 1.0) / uAtlasGrid - halfTexel;
  vec2 sampleUV = mix(tileMin, tileMax, clamp(localUV, vec2(0.0), vec2(1.0)));
  vec4 texel = textureLod(uAtlasTex, sampleUV, 0.0);
  if (tileId <= 0 || texel.a <= 0.001) discard;
  finalColor = texel * uColor * uWorldColorAlpha;
}
`;

function packTile(bytes: Uint8Array, cellIdx: number, tileId: number, flip: number): void {
  const o = cellIdx * 4;
  bytes[o] = tileId & 0xff;
  bytes[o + 1] = (tileId >>> 8) & 0xff;
  bytes[o + 2] = flip & 0xff;
  bytes[o + 3] = 255;
}

export function makeTilemap2d(options: Tilemap2dOptions): Tilemap2d {
  if (!Number.isInteger(options.cols) || options.cols <= 0 || !Number.isInteger(options.rows) || options.rows <= 0) {
    throw new RangeError(`Invalid tilemap grid: ${String(options.cols)}x${String(options.rows)}`);
  }
  if (!Number.isFinite(options.tileSize) || options.tileSize <= 0) {
    throw new RangeError(`Invalid tileSize: ${String(options.tileSize)}`);
  }
  const total = options.cols * options.rows;
  if (options.tiles.length < total) {
    throw new RangeError(`Tile array length ${String(options.tiles.length)} < cols*rows (${String(total)})`);
  }

  const indexBytes = new Uint8Array(total * 4);
  for (let i = 0; i < total; i += 1) packTile(indexBytes, i, options.tiles[i] ?? 0, options.flips?.[i] ?? 0);

  // Explicit rgba8unorm + no-premultiply-alpha prevents silent bgra8unorm/premultiply corruption on WebGPU!
  const indexSource = new BufferImageSource({
    resource: indexBytes,
    width: options.cols,
    height: options.rows,
    format: "rgba8unorm",
    alphaMode: "no-premultiply-alpha",
    scaleMode: "nearest",
    autoGenerateMipmaps: false,
  });

  const worldW = options.cols * options.tileSize;
  const worldH = options.rows * options.tileSize;
  const geometry = new MeshGeometry({
    positions: new Float32Array([0, 0, worldW, 0, worldW, worldH, 0, worldH]),
    uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
  });

  const atlasW = Math.max(options.tileSize, options.atlas.pixelWidth || options.tileSize);
  const atlasH = Math.max(options.tileSize, options.atlas.pixelHeight || options.tileSize);
  const uniforms = new UniformGroup({
    uMapSize: { value: new Float32Array([options.cols, options.rows]), type: "vec2<f32>" },
    uAtlasGrid: { value: new Float32Array([Math.max(1, Math.floor(atlasW / options.tileSize)), Math.max(1, Math.floor(atlasH / options.tileSize))]), type: "vec2<f32>" },
    uAtlasPx: { value: new Float32Array([atlasW, atlasH]), type: "vec2<f32>" },
  });

  // Start with a lightweight placeholder Texture mesh until attach(renderer) binds the active GPU/GL program (0 document calls in headless/WebGPU!).
  const view = new Mesh<MeshGeometry, Shader>({ geometry, texture: Texture.EMPTY });
  const dirty = { min: Infinity, max: -1 };
  const shaderState: { attached: Shader | undefined } = { attached: undefined };

  function detachShader(): void {
    const sh = shaderState.attached;
    if (sh === undefined) return;
    shaderState.attached = undefined;
    if (!view.destroyed) view.shader = null;
    sh.destroy();
  }

  const onSourceChange = (src: { readonly destroyed?: boolean }): void => {
    if (src.destroyed === true) detachShader();
  };

  const onViewDestroyed = (): void => {
    options.atlas.off("change", onSourceChange);
    indexSource.off("change", onSourceChange);
    detachShader();
  };

  // Register BEFORE attach() so our "change" listener fires BEFORE BindGroup.onResourceChange during TextureSource.destroy() -> unload(), setting bindGroup.resources = null (0 warnings in ANY teardown order!).
  options.atlas.on("change", onSourceChange);
  indexSource.on("change", onSourceChange);
  view.on("destroyed", onViewDestroyed);

  return {
    view,
    cols: options.cols,
    rows: options.rows,
    tileSize: options.tileSize,
    get dirtySpan(): readonly [number, number] | undefined {
      return dirty.max >= dirty.min ? [dirty.min, dirty.max] : undefined;
    },
    get(col, row): number {
      if (col < 0 || col >= options.cols || row < 0 || row >= options.rows) return 0;
      const o = (row * options.cols + col) * 4;
      return (indexBytes[o] ?? 0) | ((indexBytes[o + 1] ?? 0) << 8);
    },
    set(col, row, tileId, flip = 0): void {
      if (col < 0 || col >= options.cols || row < 0 || row >= options.rows) return;
      const idx = row * options.cols + col;
      packTile(indexBytes, idx, tileId, flip);
      if (idx < dirty.min) dirty.min = idx;
      if (idx > dirty.max) dirty.max = idx;
    },
    flush(): boolean {
      if (dirty.max < dirty.min) return false;
      indexSource.update(dirty.min, dirty.max + 1);
      dirty.min = Infinity;
      dirty.max = -1;
      return true;
    },
    attach(renderer: Pick<Renderer, "name">): void {
      detachShader();
      const resources = {
        tileUniforms: uniforms,
        uIndexTex: indexSource,
        uAtlasTex: options.atlas,
        uAtlasSampler: options.atlas.style,
      };
      const shader =
        renderer.name === "webgpu"
          ? new Shader({
              gpuProgram: GpuProgram.from({
                vertex: { source: WGSL_TILEMAP, entryPoint: "mainVert" },
                fragment: { source: WGSL_TILEMAP, entryPoint: "mainFrag" },
              }),
              resources,
            })
          : new Shader({
              glProgram: GlProgram.from({ vertex: TILEMAP_GLSL_VERT, fragment: TILEMAP_GLSL_FRAG }),
              resources,
            });
      shaderState.attached = shader;
      view.shader = shader;
    },
    dispose(): void {
      options.atlas.off("change", onSourceChange);
      indexSource.off("change", onSourceChange);
      view.off("destroyed", onViewDestroyed);
      detachShader();
      if (!view.destroyed) {
        view.removeFromParent();
        view.destroy();
      }
      geometry.destroy();
      indexSource.destroy();
    },
  };
}
