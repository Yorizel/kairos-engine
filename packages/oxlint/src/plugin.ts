// @kairos/oxlint — 11 hardened, path-agnostic ESTree rules for Kairos Engine & consumer games.
// Scope every rule via `.oxlintrc.json` `overrides[].files` (zero hardcoded paths inside plugin!).

import {
  noAllocInSystem,
  noContentIdInSystem,
  noDiscardedLease,
  noStringColumn,
  noTrivialWrapper,
  systemTopLevel,
  type AstNode,
  type LintRule,
  type RuleVisitor,
} from "./_rules_extra.ts";

const GLOBAL_ROOTS = new Set<string>(["globalThis", "self", "window"]);

function propName(node: AstNode | undefined, computed: boolean | undefined): string | undefined {
  if (!node) return undefined;
  if (computed !== true && node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (computed === true && node.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
}

function unwrapExpr(node: AstNode | null | undefined): AstNode | undefined {
  let cur = node ?? undefined;
  while (cur && (cur.type === "TSAsExpression" || cur.type === "TSSatisfiesExpression" || cur.type === "TSNonNullExpression")) {
    cur = cur.expression;
  }
  return cur;
}

function unwrapGlobal(node: AstNode | undefined): string | undefined {
  const n = unwrapExpr(node);
  if (!n) return undefined;
  if (n.type === "Identifier" && typeof n.name === "string") return n.name;
  if (n.type === "MemberExpression") {
    const obj = unwrapGlobal(n.object);
    const prop = propName(n.property, n.computed);
    if (obj !== undefined && GLOBAL_ROOTS.has(obj) && prop !== undefined) return prop;
  }
  return undefined;
}

function memberPath(node: AstNode | undefined): string | undefined {
  const n = unwrapExpr(node);
  if (!n || n.type !== "MemberExpression") return undefined;
  const obj = unwrapGlobal(n.object);
  const prop = propName(n.property, n.computed);
  return obj !== undefined && prop !== undefined ? `${obj}.${prop}` : undefined;
}

// Strict IEEE-754 deterministic Math allowlist (everything else on Math is libm-dependent or nondeterministic!)
const SAFE_MATH_PROPS = new Set([
  "abs", "ceil", "floor", "fround", "imul", "max", "min", "round", "sign", "sqrt", "trunc", "clz32",
  "PI", "SQRT2", "SQRT1_2", "LN2", "LN10", "LOG2E", "LOG10E", "E",
]);

const NONDET_MEMBERS = new Set([
  "Date.now", "performance.now", "crypto.randomUUID", "crypto.getRandomValues", "Bun.nanoseconds", "process.hrtime",
]);

const NONDET_PROPS: Readonly<Record<string, ReadonlySet<string>>> = {
  Date: new Set(["now"]),
  performance: new Set(["now"]),
  crypto: new Set(["randomUUID", "getRandomValues"]),
  Bun: new Set(["nanoseconds"]),
  process: new Set(["hrtime"]),
};

function checkNondetPattern(context: { report(d: { readonly node: AstNode; readonly message: string }): void }, src: string, props: ReadonlyArray<AstNode>): void {
  for (const prop of props) {
    const name = propName(prop.key, prop.computed);
    if (src === "Math" && (name === undefined || !SAFE_MATH_PROPS.has(name))) {
      context.report({ node: prop, message: `Destructuring non-allowlisted 'Math.${name ?? "..."}' is forbidden in protocol/sim.` });
    } else if (name !== undefined && NONDET_PROPS[src]?.has(name)) {
      context.report({ node: prop, message: `Destructuring nondeterministic '${src}.${name}' is forbidden in protocol/sim.` });
    }
  }
}

export const noNondeterministicSim: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow nondeterministic APIs, non-allowlisted Math.*, Math aliasing, and ** in protocol/sim." } },
  create(context): RuleVisitor {
    return {
      MemberExpression(node): void {
        const obj = unwrapGlobal(node.object);
        const prop = propName(node.property, node.computed);
        if (obj === "Math") {
          if (prop === undefined || !SAFE_MATH_PROPS.has(prop)) {
            context.report({ node, message: `Non-deterministic or libm 'Math.${prop ?? "[...]"}' is forbidden in protocol/sim. Use kairos/protocol/math.` });
          }
          return;
        }
        const path = obj !== undefined && prop !== undefined ? `${obj}.${prop}` : undefined;
        if (path !== undefined && NONDET_MEMBERS.has(path)) {
          context.report({ node, message: `Nondeterministic API '${path}' is forbidden in protocol/sim.` });
        }
      },
      BinaryExpression(node): void {
        if (node.operator === "**") {
          context.report({ node, message: "Exponentiation operator '**' uses libm pow() and is forbidden in protocol/sim." });
        }
      },
      AssignmentExpression(node): void {
        if (node.operator === "**=") {
          context.report({ node, message: "Exponentiation assignment '**=' uses libm pow() and is forbidden in protocol/sim." });
        }
      },
      NewExpression(node): void {
        if (unwrapGlobal(node.callee) === "Date") context.report({ node, message: "Nondeterministic 'new Date()' is forbidden in protocol/sim." });
      },
      CallExpression(node): void {
        if (unwrapGlobal(node.callee) === "Date") context.report({ node, message: "Nondeterministic 'Date()' is forbidden in protocol/sim." });
      },
      VariableDeclarator(node): void {
        const src = unwrapGlobal(unwrapExpr(node.init));
        if (src === undefined) return;
        if (src === "Math" && node.id?.type === "Identifier") {
          context.report({ node, message: "Aliasing global 'Math' is forbidden in protocol/sim." });
        } else if (node.id?.type === "ObjectPattern") {
          checkNondetPattern(context, src, node.id.properties ?? []);
        }
      },
      ImportDeclaration(node): void {
        if (node.source?.type === "Literal" && (node.source.value === "node:crypto" || node.source.value === "crypto")) {
          context.report({ node, message: "Importing crypto in protocol/sim is forbidden. Use RngStream." });
        }
      },
    };
  },
};

const MUTABLE_CTORS = new Set([
  "Map", "Set", "WeakMap", "WeakSet", "Array", "DataView",
  "Float32Array", "Float64Array", "Int8Array", "Int16Array", "Int32Array",
  "Uint8Array", "Uint8ClampedArray", "Uint16Array", "Uint32Array", "BigInt64Array", "BigUint64Array",
  "ArrayBuffer", "SharedArrayBuffer",
]);

function isTopLevelDecl(decl: AstNode | null | undefined): boolean {
  const p = decl?.parent;
  return p?.type === "Program" || (p?.type === "ExportNamedDeclaration" && p.parent?.type === "Program");
}

function isInsideFn(node: AstNode): boolean {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (cur.type === "FunctionDeclaration" || cur.type === "FunctionExpression" || cur.type === "ArrowFunctionExpression") return true;
  }
  return false;
}

function isPureNamespaceProp(val: AstNode): boolean {
  if (val.type === "FunctionExpression" || val.type === "ArrowFunctionExpression") return true;
  if (val.type === "CallExpression" && val.callee?.type === "Identifier" && val.callee.name === "lit") return true;
  return false;
}

function isAstNode(v: unknown): v is AstNode {
  return typeof v === "object" && v !== null && "type" in v;
}

function isPureNamespaceObject(node: AstNode): boolean {
  const props = node.properties;
  if (!props || props.length === 0) return false;
  for (const prop of props) {
    if (prop.type !== "Property" || prop.kind !== "init") return false;
    if (!isAstNode(prop.value) || !isPureNamespaceProp(prop.value)) return false;
  }
  return true;
}

export const noModuleStateInSim: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow mutable module-level state or containers in simulation code." } },
  create(context): RuleVisitor {
    return {
      VariableDeclaration(node): void {
        if (node.kind === "var" && !isInsideFn(node)) {
          context.report({ node, message: "Module-scoped 'var' is forbidden in simulation code." });
        } else if (node.kind === "let" && isTopLevelDecl(node)) {
          context.report({ node, message: "Mutable module-level 'let' is forbidden in simulation code." });
        }
      },
      VariableDeclarator(node): void {
        const decl = node.parent;
        if (!decl || decl.type !== "VariableDeclaration" || decl.kind !== "const" || !isTopLevelDecl(decl)) return;
        const init = unwrapExpr(node.init);
        if (!init) return;
        if (init.type === "NewExpression") {
          const ctor = unwrapGlobal(init.callee);
          if (ctor !== undefined && MUTABLE_CTORS.has(ctor)) {
            context.report({ node, message: `Module-level mutable container 'new ${ctor}()' is forbidden in simulation code.` });
          }
        } else if (init.type === "ArrayExpression") {
          context.report({ node, message: "Module-level mutable array literal is forbidden in simulation code." });
        } else if (init.type === "ObjectExpression" && !isPureNamespaceObject(init)) {
          context.report({ node, message: "Module-level mutable object literal is forbidden in simulation code." });
        }
      },
      PropertyDefinition(node): void {
        if (node.static === true && node.readonly !== true) {
          context.report({ node, message: "Mutable static class field is forbidden in simulation code." });
        }
      },
    };
  },
};

const NONFINITE_IDS = new Set(["NaN", "Infinity"]);
const NONFINITE_PROPS = new Set([
  "Number.NaN", "Number.POSITIVE_INFINITY", "Number.NEGATIVE_INFINITY",
  "globalThis.NaN", "globalThis.Infinity", "self.NaN", "self.Infinity", "window.NaN", "window.Infinity",
]);

export const noNonfiniteInSim: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow NaN, Infinity, and overflow numeric literals in simulation code." } },
  create(context): RuleVisitor {
    return {
      Identifier(node): void {
        if (typeof node.name !== "string" || !NONFINITE_IDS.has(node.name)) return;
        const p = node.parent;
        if (p && p.computed !== true && ((p.type === "MemberExpression" && p.property === node) || (p.type === "Property" && p.key === node))) return;
        context.report({ node, message: `Non-finite value '${node.name}' is forbidden in simulation code.` });
      },
      Literal(node): void {
        if (typeof node.value === "number" && !Number.isFinite(node.value)) {
          context.report({ node, message: "Non-finite numeric literal is forbidden in simulation code." });
        }
      },
      MemberExpression(node): void {
        const obj = node.object?.type === "Identifier" ? node.object.name : unwrapGlobal(node.object);
        const prop = propName(node.property, node.computed);
        if (obj !== undefined && prop !== undefined && NONFINITE_PROPS.has(`${obj}.${prop}`)) {
          context.report({ node, message: `Non-finite constant '${obj}.${prop}' is forbidden in simulation code.` });
        }
      },
      VariableDeclarator(node): void {
        if (node.id?.type !== "ObjectPattern" || !node.init) return;
        const src = unwrapGlobal(node.init);
        if (src !== "Number" && src !== "globalThis") return;
        for (const prop of node.id.properties ?? []) {
          const name = propName(prop.key, prop.computed);
          if (name === "NaN" || name === "Infinity" || name === "POSITIVE_INFINITY" || name === "NEGATIVE_INFINITY") {
            context.report({ node: prop, message: `Destructuring non-finite '${src}.${name}' is forbidden in simulation code.` });
          }
        }
      },
    };
  },
};

const HOT_LOOP_NAMES = new Set(["tick", "step", "onFrame", "run", "advance"]);

function assignedName(left: AstNode | undefined): string | undefined {
  if (!left) return undefined;
  if (left.type === "Identifier" && typeof left.name === "string") return left.name;
  if (left.type === "MemberExpression") return propName(left.property, left.computed);
  return undefined;
}

function fnName(node: AstNode): string | undefined {
  if (node.id?.type === "Identifier" && typeof node.id.name === "string") return node.id.name;
  const p = node.parent;
  if (!p) return undefined;
  if (p.type === "MethodDefinition" || p.type === "Property" || p.type === "PropertyDefinition") return propName(p.key, p.computed);
  if (p.type === "VariableDeclarator") return p.id?.type === "Identifier" && typeof p.id.name === "string" ? p.id.name : undefined;
  return p.type === "AssignmentExpression" ? assignedName(p.left) : undefined;
}

export const noEffectInHotLoop: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow Effect/Fiber/Schema.decode inside tick/step/onFrame/run/advance." } },
  create(context): RuleVisitor {
    let depth = 0;
    const enter = (node: AstNode): void => {
      const name = fnName(node);
      if (name !== undefined && HOT_LOOP_NAMES.has(name)) depth += 1;
    };
    const exit = (node: AstNode): void => {
      const name = fnName(node);
      if (name !== undefined && HOT_LOOP_NAMES.has(name) && depth > 0) depth -= 1;
    };
    return {
      FunctionDeclaration: enter, "FunctionDeclaration:exit": exit,
      FunctionExpression: enter, "FunctionExpression:exit": exit,
      ArrowFunctionExpression: enter, "ArrowFunctionExpression:exit": exit,
      CallExpression(node): void {
        if (depth <= 0) return;
        const path = memberPath(node.callee);
        if (path !== undefined && (path.startsWith("Effect.") || path.startsWith("Fiber.") || path.startsWith("Schema.decode"))) {
          context.report({ node, message: `'${path}' is forbidden inside hot loop functions.` });
        }
      },
    };
  },
};

const GENRE_TOKENS = new Set([
  "skill", "boss", "hp", "mana", "qi", "raid", "hitstop", "limb", "sect", "morale", "crater",
  "hit", "cooldown", "proxy", "loadout", "combo", "damage", "parry", "stagger", "power", "cost",
]);
const GENRE_EXACT = new Set(["on_hit", "on_cast", "onhit", "oncast"]);

function matchGenreToken(t: string): string | undefined {
  if (GENRE_TOKENS.has(t)) return t;
  if (t.endsWith("ies") && t.length > 3 && GENRE_TOKENS.has(`${t.slice(0, -3)}y`)) return `${t.slice(0, -3)}y`;
  if (t.endsWith("es") && t.length > 3 && GENRE_TOKENS.has(t.slice(0, -2))) return t.slice(0, -2);
  if (t.endsWith("s") && t.length > 2 && GENRE_TOKENS.has(t.slice(0, -1))) return t.slice(0, -1);
  return undefined;
}

function findJargon(raw: string): string | undefined {
  if (GENRE_EXACT.has(raw.toLowerCase())) return raw;
  const tokens = raw
    .replaceAll(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replaceAll(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u);
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === undefined || t.length === 0) continue;
    const matched = matchGenreToken(t);
    if (matched !== undefined) return matched;
    if (t === "on" && (tokens[i + 1] === "hit" || tokens[i + 1] === "cast")) return `${t}_${tokens[i + 1]}`;
  }
  return undefined;
}

export const noDomainJargon: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow game-genre jargon (including plurals & #private fields) inside kairos core." } },
  create(context): RuleVisitor {
    const checkIdent = (node: AstNode): void => {
      if (typeof node.name !== "string") return;
      const j = findJargon(node.name);
      if (j !== undefined) context.report({ node, message: `Genre jargon '${j}' in '${node.name}' is forbidden in kairos core.` });
    };
    return {
      Identifier: checkIdent,
      PrivateIdentifier: checkIdent,
      Literal(node): void {
        if (typeof node.value !== "string") return;
        const j = findJargon(node.value);
        if (j !== undefined) context.report({ node, message: `Genre jargon '${j}' in literal '${node.value}' is forbidden in kairos core.` });
      },
      TemplateElement(node): void {
        const val = node.value;
        if (typeof val === "object" && val !== null && "raw" in val && typeof val.raw === "string") {
          const j = findJargon(val.raw);
          if (j !== undefined) context.report({ node, message: `Genre jargon '${j}' in template literal is forbidden in kairos core.` });
        }
      },
    };
  },
};

export default {
  meta: { name: "kairos" },
  rules: {
    "no-nondeterministic-sim": noNondeterministicSim,
    "no-module-state-in-sim": noModuleStateInSim,
    "no-nonfinite-in-sim": noNonfiniteInSim,
    "no-effect-in-hot-loop": noEffectInHotLoop,
    "no-domain-jargon": noDomainJargon,
    "no-string-column": noStringColumn,
    "no-discarded-lease": noDiscardedLease,
    "no-trivial-wrapper": noTrivialWrapper,
    "system-top-level": systemTopLevel,
    "no-alloc-in-system": noAllocInSystem,
    "no-content-id-in-system": noContentIdInSystem,
  },
};
