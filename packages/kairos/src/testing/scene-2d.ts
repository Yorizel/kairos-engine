// kairos/testing/scene-2d — GPU-free PixiJS v8 2D scene auditor (finite transforms, draw estimate, texture size budget, zero Three.js!).

import { Predicate } from "effect";
import { Mesh, ParticleContainer, Sprite, type Container, type Texture } from "pixi.js";

export type Scene2dAuditCode = "non_finite_transform" | "budget_draws" | "budget_texture";

export interface Scene2dAuditIssue {
  readonly code: Scene2dAuditCode;
  readonly object: string;
  readonly message: string;
}

export interface Scene2dAuditBudget {
  readonly maxDraws?: number;
  readonly maxTextureSize?: number;
}

export interface Scene2dAuditMetrics {
  readonly nodes: number;
  readonly drawEstimate: number;
  readonly maxTextureDim: number;
}

export interface Scene2dAuditReport {
  readonly ok: boolean;
  readonly issues: ReadonlyArray<Scene2dAuditIssue>;
  readonly metrics: Scene2dAuditMetrics;
}

function inspectTextureDim(tex: Texture | undefined, acc: { maxTex: number; maxTexObj: string }, label: string): void {
  if (tex === undefined) return;
  const src = tex.source;
  const dim = Math.max(src.pixelWidth, src.pixelHeight);
  if (dim > acc.maxTex) { acc.maxTex = dim; acc.maxTexObj = label; }
}

function isFiniteNode2d(node: Container): boolean {
  return (
    Number.isFinite(node.position.x) && Number.isFinite(node.position.y) &&
    Number.isFinite(node.scale.x) && Number.isFinite(node.scale.y) &&
    Number.isFinite(node.rotation) && Number.isFinite(node.alpha)
  );
}

function accountNode2dDraw(
  node: Container,
  label: string,
  acc: { nodes: number; draws: number; maxTex: number; maxTexObj: string; lastTexUid: number },
): void {
  if (node instanceof Sprite) {
    inspectTextureDim(node.texture, acc, label);
    const uid = node.texture.source.uid;
    if (uid !== acc.lastTexUid) { acc.draws += 1; acc.lastTexUid = uid; }
  } else if (node instanceof ParticleContainer) {
    if (node.particleChildren.length > 0) acc.draws += 1;
    if (Predicate.isObject(node.texture)) inspectTextureDim(node.texture, acc, label);
    acc.lastTexUid = -1;
  } else if (node instanceof Mesh) {
    acc.draws += 1;
    acc.lastTexUid = -1;
  }
}

function visitNode2d(
  node: Container,
  issues: Scene2dAuditIssue[],
  acc: { nodes: number; draws: number; maxTex: number; maxTexObj: string; lastTexUid: number },
): void {
  if (!node.visible) return;
  acc.nodes += 1;
  const label = typeof node.label === "string" && node.label.length > 0 ? node.label : node.constructor.name;
  if (!isFiniteNode2d(node)) {
    issues.push({ code: "non_finite_transform", object: label, message: "2D node has non-finite transform or alpha" });
  }
  accountNode2dDraw(node, label, acc);
  for (const child of node.children) {
    if (Predicate.isObject(child) && "children" in child && Array.isArray(child.children)) {
      visitNode2d(child, issues, acc);
    }
  }
}

export function auditScene2d(root: Container, budget: Scene2dAuditBudget = {}): Scene2dAuditReport {
  const issues: Scene2dAuditIssue[] = [];
  const acc = { nodes: 0, draws: 0, maxTex: 0, maxTexObj: "<scene2d>", lastTexUid: -1 };
  visitNode2d(root, issues, acc);
  const maxDraws = budget.maxDraws ?? 150;
  const maxTex = budget.maxTextureSize ?? 2048;
  if (acc.draws > maxDraws) {
    issues.push({ code: "budget_draws", object: "<scene2d>", message: `2D draw estimate ${String(acc.draws)} exceeds budget maxDraws=${String(maxDraws)}` });
  }
  if (acc.maxTex > maxTex) {
    issues.push({ code: "budget_texture", object: acc.maxTexObj, message: `2D texture size ${String(acc.maxTex)}px exceeds budget maxTextureSize=${String(maxTex)}px` });
  }
  return {
    ok: issues.length === 0,
    issues,
    metrics: { nodes: acc.nodes, drawEstimate: acc.draws, maxTextureDim: acc.maxTex },
  };
}
