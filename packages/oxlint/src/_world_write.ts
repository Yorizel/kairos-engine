// Scope-aware `kairos/no-client-world-write` rule: tracks `World` & sub-facade bindings through imports (named + namespace),
// type annotations/aliases/generics, per-interface/class properties (including #private), `makeWorld`/`makeTestWorld`/same-file
// factories, logical/conditional expressions, and destructured parameters/patterns — with zero false positives on Canvas2D / Tilemap2d.

import {
  isAstNode,
  propName,
  staticString,
  unwrapExpr,
  type AstNode,
  type LintRule,
  type RuleContext,
  type RuleVisitor,
  type ScopeDefinition,
  type ScopeVariable,
} from "./_rules_extra.ts";

const WORLD_DIRECT_MUTATORS = new Set([
  "write", "attach", "detach", "emit", "spawn", "spawnPrefab", "despawn", "cue",
  "addTag", "setProfile", "applyEffects", "emitWindowContacts", "possess", "tryStart", "restore",
]);

const WORLD_UNIQUE_WRITES = new Set([
  "addTag", "removeTag", "despawn", "setProfile", "applyEffects", "emitWindowContacts",
  "setStatBase", "setModifiers", "addModifier", "removeModifiers", "setLayers",
  "spawnPrefab", "possess", "tryStart",
]);

const WORLD_SHARED_WRITES = new Set(["write", "attach", "detach", "emit", "spawn", "cue", "restore"]);
const WORLD_RECEIVER_RE = /(?:^|_)world$|^w$/iu;

const SUB_FACADE_MUTATORS: Readonly<Record<string, ReadonlySet<string>>> = {
  stats: new Set(["setBase", "setModifiers", "addModifier", "removeModifiers", "ensure", "remove"]),
  tags: new Set(["add", "remove", "clearBit", "set"]),
  spatial: new Set(["setLayers", "remove"]),
  actions: new Set(["start", "cancel", "setProfile"]),
  cues: new Set(["emit", "clear"]),
  clock: new Set(["advance"]),
  possession: new Set(["possess", "release"]),
};
const SUB_FACADE_KEYS = new Set(["commands", "stats", "tags", "spatial", "actions", "cues", "clock", "intents"]);
const WRAPPER_TYPE_REFS = new Set(["Readonly", "Pick", "Omit", "NonNullable", "Required", "Partial"]);

type ExprKind =
  | "world"
  | "sub:commands"
  | "sub:stats"
  | "sub:tags"
  | "sub:spatial"
  | "sub:actions"
  | "sub:cues"
  | "sub:clock"
  | "sub:intents"
  | "sub:possession"
  | "nonworld"
  | "unknown";

interface ProgramWorldInfo {
  readonly worldTypes: Set<string>;
  readonly factoryNames: Set<string>;
  readonly kairosNamespaces: Set<string>;
  readonly propsByOwner: Map<string, Set<string>>;
  importedKairosWorld: boolean;
}

interface TypeAliasEntry {
  readonly name: string;
  readonly ann: AstNode;
}

function walkAst(node: unknown, seen: WeakSet<object>, onNode: (n: AstNode) => void): void {
  if (!isAstNode(node) || seen.has(node)) return;
  seen.add(node);
  onNode(node);
  for (const [k, v] of Object.entries(node)) {
    if (k === "parent") continue;
    if (Array.isArray(v)) {
      for (const item of v) walkAst(item, seen, onNode);
    } else {
      walkAst(v, seen, onNode);
    }
  }
}

function identNameOf(node: AstNode | null | undefined): string | undefined {
  return node?.type === "Identifier" && typeof node.name === "string" ? node.name : undefined;
}

function memberKeyName(prop: AstNode | undefined, computed: boolean | undefined): string | undefined {
  if (prop?.type === "PrivateIdentifier" && typeof prop.name === "string") return `#${prop.name}`;
  return propName(prop, computed);
}

function typeRefName(node: AstNode | undefined): string | undefined {
  if (node?.type !== "TSTypeReference") return undefined;
  const tn = node.typeName;
  return tn?.type === "Identifier" ? tn.name : tn?.type === "TSQualifiedName" ? tn.right?.name : undefined;
}

function isWorldTypeNode(node: AstNode | undefined, worldTypes: ReadonlySet<string>): boolean {
  if (!node) return false;
  if (node.type === "TSParenthesizedType") return isWorldTypeNode(node.typeAnnotation, worldTypes);
  if (node.type === "TSUnionType" || node.type === "TSIntersectionType") {
    return (node.types ?? []).some((t) => isWorldTypeNode(t, worldTypes));
  }
  const name = typeRefName(node);
  if (name === undefined) return false;
  if (worldTypes.has(name)) return true;
  if (!WRAPPER_TYPE_REFS.has(name)) return false;
  const firstArg = node.typeArguments?.params?.[0] ?? node.typeParameters?.params?.[0];
  return isWorldTypeNode(isAstNode(firstArg) ? firstArg : undefined, worldTypes);
}

function isKairosSimSource(src: string): boolean {
  return src === "kairos/sim" || src === "kairos/testing" || src.endsWith("/sim/world.ts") || src.endsWith("/entries/sim.ts");
}

function processImportSpecifier(sp: AstNode, isKairos: boolean, info: ProgramWorldInfo): void {
  if (sp.type === "ImportNamespaceSpecifier") {
    const loc = identNameOf(sp.local);
    if (isKairos && loc !== undefined) info.kairosNamespaces.add(loc);
    return;
  }
  if (sp.type !== "ImportSpecifier") return;
  const imp = identNameOf(sp.imported);
  const loc = identNameOf(sp.local);
  if (imp === undefined || loc === undefined) return;
  if (isKairos && imp === "World") { info.worldTypes.add(loc); info.importedKairosWorld = true; }
  if (isKairos && (imp === "makeWorld" || imp === "makeTestWorld")) info.factoryNames.add(loc);
  if (!isKairos && loc === "World") info.worldTypes.delete("World");
}

function scanImports(program: AstNode, info: ProgramWorldInfo): void {
  const body = Array.isArray(program.body) ? program.body : [];
  for (const stmt of body) {
    if (stmt.type !== "ImportDeclaration") continue;
    const isKairos = isKairosSimSource(staticString(stmt.source) ?? "");
    for (const sp of stmt.specifiers ?? []) processImportSpecifier(sp, isKairos, info);
  }
}

function collectInterfaceDecls(name: string, extendsList: ReadonlyArray<AstNode> | undefined, decls: TypeAliasEntry[]): void {
  for (const h of extendsList ?? []) {
    if (isAstNode(h.expression)) {
      decls.push({
        name,
        ann: { type: "TSTypeReference", typeName: h.expression, ...(h.typeArguments === undefined ? {} : { typeArguments: h.typeArguments }) },
      });
    }
  }
}

function collectDeclEntry(node: AstNode, decls: TypeAliasEntry[], info: ProgramWorldInfo): void {
  if (node.type === "TSTypeParameter" && typeof node.name === "string" && isAstNode(node.constraint)) {
    decls.push({ name: node.name, ann: node.constraint });
    return;
  }
  const name = identNameOf(node.id);
  if (name === undefined) return;
  if (name === "World" && !info.importedKairosWorld && (node.type === "TSInterfaceDeclaration" || node.type === "TSTypeAliasDeclaration" || node.type === "ClassDeclaration")) {
    info.worldTypes.delete("World");
  }
  if (node.type === "TSTypeAliasDeclaration" && isAstNode(node.typeAnnotation)) {
    decls.push({ name, ann: node.typeAnnotation });
  } else if (node.type === "TSInterfaceDeclaration") {
    collectInterfaceDecls(name, node.extends, decls);
  }
}

function recordOwnerWorldProp(info: ProgramWorldInfo, owner: string, prop: string): void {
  const existing = info.propsByOwner.get(owner);
  if (existing !== undefined) existing.add(prop);
  else info.propsByOwner.set(owner, new Set<string>([prop]));
}

function findEnclosingOwnerName(node: AstNode): string | undefined {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (cur.type === "TSInterfaceDeclaration" || cur.type === "TSTypeAliasDeclaration" || cur.type === "ClassDeclaration" || cur.type === "ClassExpression") {
      return identNameOf(cur.id) ?? (cur.type === "ClassExpression" ? "__anon_class__" : undefined);
    }
  }
  return undefined;
}

function isWorldReturnFn(node: AstNode | undefined, worldTypes: ReadonlySet<string>): boolean {
  if (!node) return false;
  if (node.type !== "ArrowFunctionExpression" && node.type !== "FunctionExpression" && node.type !== "FunctionDeclaration") return false;
  return isWorldTypeNode(node.returnType?.typeAnnotation, worldTypes);
}

function collectPropOrFactory(node: AstNode, info: ProgramWorldInfo): void {
  if (node.type === "TSPropertySignature" || node.type === "PropertyDefinition") {
    if (!isWorldTypeNode(node.typeAnnotation?.typeAnnotation, info.worldTypes)) return;
    const k = memberKeyName(node.key, node.computed);
    const owner = findEnclosingOwnerName(node);
    if (k !== undefined && owner !== undefined) recordOwnerWorldProp(info, owner, k);
    return;
  }
  const name = identNameOf(node.id);
  if (name === undefined) return;
  if (node.type === "FunctionDeclaration" && isWorldReturnFn(node, info.worldTypes)) {
    info.factoryNames.add(name);
  } else if (node.type === "VariableDeclarator" && isWorldReturnFn(unwrapExpr(node.init), info.worldTypes)) {
    info.factoryNames.add(name);
  }
}

function collectTypeAliasesAndProps(program: AstNode, info: ProgramWorldInfo): void {
  const decls: TypeAliasEntry[] = [];
  walkAst(program, new WeakSet<object>(), (node) => { collectDeclEntry(node, decls, info); });
  for (let pass = 0; pass < 4; pass += 1) {
    for (const d of decls) {
      if (isWorldTypeNode(d.ann, info.worldTypes)) info.worldTypes.add(d.name);
    }
  }
  walkAst(program, new WeakSet<object>(), (node) => { collectPropOrFactory(node, info); });
}

function resolveScopeVar(context: RuleContext, node: AstNode, name: string): ScopeVariable | undefined {
  let scope = context.sourceCode?.getScope?.(node);
  while (scope) {
    const found = scope.set.get(name);
    if (found !== undefined) return found;
    scope = scope.upper ?? undefined;
  }
  return undefined;
}

function isFieldsHandleArg(raw: AstNode | undefined): boolean {
  const n = unwrapExpr(raw);
  if (n?.type !== "MemberExpression") return false;
  const obj = unwrapExpr(n.object);
  return obj?.type === "MemberExpression" && propName(obj.property, obj.computed) === "fields";
}

function hasWorldNameHeuristic(raw: AstNode | undefined): boolean {
  const n = unwrapExpr(raw);
  if (!n) return false;
  if (n.type === "Identifier" && typeof n.name === "string") return WORLD_RECEIVER_RE.test(n.name);
  if (n.type === "MemberExpression") {
    const p = propName(n.property, n.computed);
    return p !== undefined && WORLD_RECEIVER_RE.test(p);
  }
  return false;
}

function defInitializer(def: ScopeDefinition): AstNode | null | undefined {
  if (def.node.type === "VariableDeclarator") return def.node.init;
  return def.node.type === "AssignmentPattern" ? def.node.right : undefined;
}

function subKindForWorldProp(prop: string): ExprKind | undefined {
  switch (prop) {
    case "commands": return "sub:commands";
    case "stats": return "sub:stats";
    case "tags": return "sub:tags";
    case "spatial": return "sub:spatial";
    case "actions": return "sub:actions";
    case "cues": return "sub:cues";
    case "clock": return "sub:clock";
    case "intents": return "sub:intents";
    default: return undefined;
  }
}

function subFacadeName(kind: ExprKind): string | undefined {
  return kind.startsWith("sub:") ? kind.slice(4) : undefined;
}

function varTypeName(v: ScopeVariable): string | undefined {
  for (const def of v.defs) {
    const ann = def.name.typeAnnotation?.typeAnnotation ?? def.node.id?.typeAnnotation?.typeAnnotation;
    const tn = typeRefName(ann);
    if (tn !== undefined) return tn;
  }
  return undefined;
}

/** Forbids direct World state mutation from client/screen code (client reads World and sends Intents; sim/plugins own all mutations!). */
export const noClientWorldWrite: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow mutating World state directly from client/screen modules; send Intents instead." } },
  create(context): RuleVisitor {
    const info: ProgramWorldInfo = {
      worldTypes: new Set<string>(["World"]),
      factoryNames: new Set<string>(["makeWorld", "makeTestWorld"]),
      kairosNamespaces: new Set<string>(),
      propsByOwner: new Map<string, Set<string>>(),
      importedKairosWorld: false,
    };
    const varMemo = new Map<ScopeVariable, ExprKind>();
    const visiting = new Set<ScopeVariable>();

    function patternSourceKind(pat: AstNode, fallback: AstNode): ExprKind {
      const pp = pat.parent;
      if (pp?.type === "VariableDeclarator") return classifyExpr(pp.init);
      if (pp?.type === "Property" && pp.parent?.type === "ObjectPattern") {
        return classifyDestructuredDef(isAstNode(pp.value) ? pp.value : fallback);
      }
      return isWorldTypeNode(pat.typeAnnotation?.typeAnnotation, info.worldTypes) ? "world" : "unknown";
    }

    function classifyDestructuredDef(nameNode: AstNode): ExprKind {
      const p = nameNode.parent;
      if (p?.type !== "Property" || p.parent?.type !== "ObjectPattern") return "unknown";
      const key = propName(p.key, p.computed);
      if (key === undefined) return "unknown";
      const pat = p.parent;
      const owner = typeRefName(pat.typeAnnotation?.typeAnnotation);
      if (owner !== undefined && info.propsByOwner.get(owner)?.has(key) === true) return "world";
      const parentKind = patternSourceKind(pat, nameNode);
      if (parentKind === "world") return subKindForWorldProp(key) ?? "unknown";
      return parentKind === "sub:intents" && key === "possession" ? "sub:possession" : "unknown";
    }

    function classifyDef(def: ScopeDefinition): ExprKind {
      const ann = def.name.typeAnnotation?.typeAnnotation ?? def.node.id?.typeAnnotation?.typeAnnotation;
      if (ann !== undefined) {
        if (isWorldTypeNode(ann, info.worldTypes)) return "world";
        return ann.type === "TSTypeLiteral" ? "unknown" : "nonworld";
      }
      if (def.name.parent?.type === "Property" && def.name.parent.parent?.type === "ObjectPattern") {
        return classifyDestructuredDef(def.name);
      }
      const init = defInitializer(def);
      return init !== undefined && init !== null ? classifyExpr(init) : "unknown";
    }

    function classifyVariable(v: ScopeVariable): ExprKind {
      const cached = varMemo.get(v);
      if (cached !== undefined) return cached;
      if (visiting.has(v)) return "unknown";
      visiting.add(v);
      let res: ExprKind = "unknown";
      for (const def of v.defs) {
        const hit = classifyDef(def);
        if (hit !== "unknown") { res = hit; break; }
      }
      visiting.delete(v);
      varMemo.set(v, res);
      return res;
    }

    function ownerNameOfExpr(obj: AstNode | undefined): string | undefined {
      if (!obj) return undefined;
      if (obj.type === "ThisExpression") return findEnclosingOwnerName(obj);
      if (obj.type === "Identifier" && typeof obj.name === "string") {
        const v = resolveScopeVar(context, obj, obj.name);
        return v === undefined ? undefined : varTypeName(v);
      }
      return undefined;
    }

    function classifyCallExpr(node: AstNode): ExprKind {
      const c = unwrapExpr(node.callee);
      if (c?.type === "Identifier" && typeof c.name === "string" && info.factoryNames.has(c.name)) return "world";
      if (c?.type === "MemberExpression") {
        const ns = identNameOf(unwrapExpr(c.object));
        const fn = propName(c.property, c.computed);
        if (ns !== undefined && info.kairosNamespaces.has(ns) && (fn === "makeWorld" || fn === "makeTestWorld")) return "world";
      }
      return "unknown";
    }

    function classifyMemberExpr(node: AstNode): ExprKind {
      const prop = memberKeyName(node.property, node.computed);
      if (prop === undefined) return "unknown";
      const obj = unwrapExpr(node.object);
      const objKind = classifyExpr(obj);
      if (objKind === "world") return subKindForWorldProp(prop) ?? "unknown";
      if (objKind === "sub:intents" && prop === "possession") return "sub:possession";
      const owner = ownerNameOfExpr(obj);
      if (owner !== undefined && info.propsByOwner.get(owner)?.has(prop) === true) return "world";
      return "unknown";
    }

    function classifyExpr(raw: AstNode | null | undefined): ExprKind {
      const n = unwrapExpr(raw);
      if (!n) return "unknown";
      if (n.type === "Identifier" && typeof n.name === "string") {
        const v = resolveScopeVar(context, n, n.name);
        return v === undefined ? "unknown" : classifyVariable(v);
      }
      if (n.type === "CallExpression") return classifyCallExpr(n);
      if (n.type === "MemberExpression") return classifyMemberExpr(n);
      if (n.type === "LogicalExpression") {
        const l = classifyExpr(n.left);
        return l !== "unknown" && l !== "nonworld" ? l : classifyExpr(n.right);
      }
      if (n.type === "ConditionalExpression") {
        const c1 = classifyExpr(n.consequent);
        return c1 !== "unknown" && c1 !== "nonworld" ? c1 : classifyExpr(n.alternate);
      }
      return "unknown";
    }

    function checkWorldPatternProp(prop: AstNode, k: string, nestedPat: AstNode | undefined): void {
      if (k === "commands" || WORLD_DIRECT_MUTATORS.has(k)) {
        context.report({ node: prop, message: `Destructuring World mutator '${k}' is forbidden in client code. Send an Intent instead.` });
      } else if (SUB_FACADE_KEYS.has(k) && nestedPat !== undefined) {
        checkPatternAgainstKind(nestedPat, subKindForWorldProp(k) ?? "unknown");
      }
    }

    function checkPatternProperty(prop: AstNode, kind: ExprKind): void {
      if (prop.type !== "Property") return;
      const k = propName(prop.key, prop.computed);
      if (k === undefined) return;
      const nestedPat = isAstNode(prop.value) && prop.value.type === "ObjectPattern" ? prop.value : undefined;
      if (kind === "world") { checkWorldPatternProp(prop, k, nestedPat); return; }
      const sub = subFacadeName(kind);
      if (sub === "commands" || (sub !== undefined && SUB_FACADE_MUTATORS[sub]?.has(k) === true)) {
        context.report({ node: prop, message: `Destructuring World sub-facade mutator '${k}' is forbidden in client code. Send an Intent instead.` });
      } else if (kind === "sub:intents" && k === "possession" && nestedPat !== undefined) {
        checkPatternAgainstKind(nestedPat, "sub:possession");
      }
    }

    function checkPatternAgainstKind(pattern: AstNode | null | undefined, kind: ExprKind): void {
      if (pattern?.type !== "ObjectPattern") return;
      for (const prop of pattern.properties ?? []) checkPatternProperty(prop, kind);
    }

    function checkFnParams(node: AstNode): void {
      for (const p of node.params ?? []) {
        const pat = p.type === "AssignmentPattern" ? p.left : p;
        if (pat?.type === "ObjectPattern" && isWorldTypeNode(pat.typeAnnotation?.typeAnnotation, info.worldTypes)) {
          checkPatternAgainstKind(pat, "world");
        }
      }
    }

    function checkMemberAccess(node: AstNode, obj: AstNode | undefined, prop: string): void {
      const objKind = classifyExpr(obj);
      if (objKind === "world") {
        if (prop === "commands" && node.parent?.type === "MemberExpression" && node.parent.object === node) return;
        if (prop === "commands" || WORLD_DIRECT_MUTATORS.has(prop)) {
          context.report({ node, message: `Direct World mutation '.${prop}' is forbidden in client code. Send an Intent instead.` });
        }
        return;
      }
      const sub = subFacadeName(objKind);
      if (sub === "commands") {
        context.report({ node, message: `Direct 'world.commands.${prop}' mutation is forbidden in client code. Send an Intent instead.` });
      } else if (sub !== undefined && SUB_FACADE_MUTATORS[sub]?.has(prop) === true) {
        context.report({ node, message: `Direct World sub-facade mutation '.${sub}.${prop}' is forbidden in client code. Send an Intent instead.` });
      }
    }

    function checkFallbackCall(node: AstNode, obj: AstNode | undefined, method: string): void {
      const objKind = classifyExpr(obj);
      if (objKind === "world" || objKind.startsWith("sub:")) return;
      if (obj?.type === "MemberExpression" && propName(obj.property, obj.computed) === "commands") {
        const root = unwrapExpr(obj.object);
        if (classifyExpr(root) !== "nonworld" && hasWorldNameHeuristic(root)) {
          context.report({ node, message: `Direct 'world.commands.${method}()' mutation is forbidden in client code. Send an Intent instead.` });
        }
        return;
      }
      if (objKind === "nonworld") return;
      if (WORLD_UNIQUE_WRITES.has(method)) {
        context.report({ node, message: `Direct World mutation '.${method}()' is forbidden in client code. Send an Intent instead.` });
        return;
      }
      if (method === "write" && isFieldsHandleArg(node.arguments?.[0])) {
        context.report({ node, message: "Direct World mutation '.write(Component.fields.*)' is forbidden in client code. Send an Intent instead." });
        return;
      }
      if (WORLD_SHARED_WRITES.has(method) && hasWorldNameHeuristic(obj)) {
        context.report({ node, message: `Direct World mutation '.${method}()' is forbidden in client code. Send an Intent instead.` });
      }
    }

    return {
      Program(node): void {
        info.worldTypes.clear(); info.worldTypes.add("World");
        info.factoryNames.clear(); info.factoryNames.add("makeWorld"); info.factoryNames.add("makeTestWorld");
        info.kairosNamespaces.clear();
        info.propsByOwner.clear();
        info.importedKairosWorld = false;
        varMemo.clear();
        scanImports(node, info);
        collectTypeAliasesAndProps(node, info);
      },
      FunctionDeclaration: checkFnParams,
      FunctionExpression: checkFnParams,
      ArrowFunctionExpression: checkFnParams,
      MemberExpression(node): void {
        const prop = memberKeyName(node.property, node.computed);
        if (prop !== undefined) checkMemberAccess(node, unwrapExpr(node.object), prop);
      },
      VariableDeclarator(node): void { checkPatternAgainstKind(node.id, classifyExpr(node.init)); },
      AssignmentExpression(node): void { if (node.operator === "=") checkPatternAgainstKind(node.left, classifyExpr(node.right)); },
      CallExpression(node): void {
        const callee = unwrapExpr(node.callee);
        if (callee?.type !== "MemberExpression") return;
        const method = propName(callee.property, callee.computed);
        if (method !== undefined) checkFallbackCall(node, unwrapExpr(callee.object), method);
      },
    };
  },
};
