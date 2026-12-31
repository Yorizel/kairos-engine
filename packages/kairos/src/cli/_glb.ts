// Internal 3D-only headless GLB loader with Bun DataTexture decoding (PNG/JPG/WebP + EXT_texture_webp) + MeshoptDecoder (0 DOM!).

import { readFileSync } from "node:fs";
import { Predicate } from "effect";
import {
  ClampToEdgeWrapping,
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  LinearMipmapNearestFilter,
  MirroredRepeatWrapping,
  NearestFilter,
  NearestMipmapLinearFilter,
  NearestMipmapNearestFilter,
  RepeatWrapping,
  RGBAFormat,
  UnsignedByteType,
  type AnimationClip,
  type Group,
  type MagnificationTextureFilter,
  type MinificationTextureFilter,
  type Wrapping,
} from "three/webgpu";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { decodeImageToRgba } from "./_dawn.ts";

/** Decodes PNG/JPG/WebP bytes to a DataTexture (leaving colorSpace untouched so GLTFLoader assigns sRGB vs linear accurately!). */
export async function decodeImageToDataTexture(bytes: Uint8Array): Promise<DataTexture> {
  const decoded = await decodeImageToRgba(bytes);
  const tex = new DataTexture(decoded.data, decoded.width, decoded.height, RGBAFormat, UnsignedByteType);
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

const mapWrap = (w: number | undefined): Wrapping =>
  w === 33071 ? ClampToEdgeWrapping : w === 33648 ? MirroredRepeatWrapping : RepeatWrapping;

const mapMag = (f: number | undefined): MagnificationTextureFilter => (f === 9728 ? NearestFilter : LinearFilter);

function mapMin(f: number | undefined): MinificationTextureFilter {
  switch (f ?? 0) {
    case 9728: return NearestFilter;
    case 9729: return LinearFilter;
    case 9984: return NearestMipmapNearestFilter;
    case 9985: return LinearMipmapNearestFilter;
    case 9986: return NearestMipmapLinearFilter;
    default: return LinearMipmapLinearFilter;
  }
}

function applyGltfSampler(tex: DataTexture, sampler: unknown): void {
  if (!Predicate.isObject(sampler)) {
    tex.wrapS = RepeatWrapping; tex.wrapT = RepeatWrapping;
    tex.magFilter = LinearFilter; tex.minFilter = LinearMipmapLinearFilter;
    tex.generateMipmaps = true;
    return;
  }
  tex.wrapS = mapWrap(typeof sampler.wrapS === "number" ? sampler.wrapS : undefined);
  tex.wrapT = mapWrap(typeof sampler.wrapT === "number" ? sampler.wrapT : undefined);
  tex.magFilter = mapMag(typeof sampler.magFilter === "number" ? sampler.magFilter : undefined);
  tex.minFilter = mapMin(typeof sampler.minFilter === "number" ? sampler.minFilter : undefined);
  tex.generateMipmaps = tex.minFilter !== NearestFilter && tex.minFilter !== LinearFilter;
}

function resolveGltfImageIndex(texDef: unknown): number | undefined {
  if (!Predicate.isObject(texDef)) return undefined;
  if (Predicate.isObject(texDef.extensions) && Predicate.isObject(texDef.extensions.EXT_texture_webp) && typeof texDef.extensions.EXT_texture_webp.source === "number") {
    return texDef.extensions.EXT_texture_webp.source;
  }
  return typeof texDef.source === "number" ? texDef.source : undefined;
}

export async function loadGlbHeadless(glbPath: string): Promise<{ readonly scene: Group; readonly animations: ReadonlyArray<AnimationClip> }> {
  const raw = readFileSync(glbPath);
  const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  loader.register((parser) => ({
    name: "EXT_texture_webp",
    loadTexture: (textureIndex: number) => {
      const json: unknown = parser.json;
      if (!Predicate.isObject(json) || !Array.isArray(json.textures) || !Array.isArray(json.images)) return null;
      const texDef: unknown = json.textures[textureIndex];
      const imgIdx = resolveGltfImageIndex(texDef);
      if (imgIdx === undefined) return null;
      const imgDef: unknown = json.images[imgIdx];
      if (!Predicate.isObject(imgDef) || typeof imgDef.bufferView !== "number") return null;
      const bvIndex = imgDef.bufferView;
      const samplerIdx = Predicate.isObject(texDef) && typeof texDef.sampler === "number" ? texDef.sampler : undefined;
      const sampler: unknown = samplerIdx !== undefined && Array.isArray(json.samplers) ? json.samplers[samplerIdx] : undefined;
      return (async () => {
        const bv: unknown = await parser.getDependency("bufferView", bvIndex);
        if (!(bv instanceof ArrayBuffer)) throw new RangeError(`Failed to read GLB texture bufferView ${String(bvIndex)}`);
        const tex = await decodeImageToDataTexture(new Uint8Array(bv));
        applyGltfSampler(tex, sampler);
        tex.needsUpdate = true;
        return tex;
      })();
    },
  }));
  return new Promise<{ readonly scene: Group; readonly animations: ReadonlyArray<AnimationClip> }>((ok, fail) => {
    loader.parse(ab, "", (gltf) => { ok({ scene: gltf.scene, animations: gltf.animations }); }, fail);
  });
}
