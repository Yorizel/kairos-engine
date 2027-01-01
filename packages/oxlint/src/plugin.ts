// @kairos/oxlint — 15 hardened, path-agnostic ESTree rules for Kairos Engine & consumer games.
// Scope every rule via `oxlint.config.ts` `overrides[].files`!

import {
  GLOBAL_ROOTS,
  isAstNode,
  isInlineRoutineCallback,
  isInlineSystemRun,
  memberPath,
  noAllocInSystem,
  noContentIdInSystem,
  noDiscardedLease,
  noStringColumn,
  noTrivialWrapper,
  propName,
  staticString,
  systemTopLevel,
  templateText,
  unwrapExpr,
  unwrapGlobal,
  unwrapParent,
  type AstNode,
  type LintRule,
  type RuleContext,
  type RuleVisitor,
} from "./_rules_extra.ts";
import { dataIsDeclarative, noClientWorldWrite, noCueBranch, noWindowIndex } from "./_rules_opt.ts";

// Strict IEEE-754 deterministic Math allowlist (everything else on Math is libm-dependent or nondeterministic!)
const SAFE_MATH_PROPS = new Set([
  "abs", "ceil", "floor", "fround", "imul", "max", "min", "round", "sign", "sqrt", "trunc", "clz32",
  "PI", "SQRT2", "SQRT1_2", "LN2", "LN10", "LOG2E", "LOG10E", "E",
]);

const ALL_NONDET_OBJECTS = new Set(["Intl", "performance", "crypto"]);

const NONDET_PROPS: Readonly<Record<string, ReadonlySet<string>>> = {
  Date: new Set(["now"]),
  Bun: new Set(["nanoseconds"]),
  process: new Set(["hrtime"]),
};

const FORBIDDEN_ALIAS_GLOBALS = new Set(["Math", "Date", "performance", "crypto", "Temporal", "Intl", "Bun", "process", "Reflect"]);

function isLocaleMethod(name: string): boolean {
  if (name === "localeCompare" || name === "toLocaleString" || name === "toLocaleDateString" || name === "toLocaleTimeString") {
    return true;
  }
  return name.startsWith("toLocale") && name.endsWith("Case");
}

function forbiddenDestructureMessage(src: string, name: string | undefined): string | undefined {
  const label = name ?? "...";
  if (src === "Math") {
    return name !== undefined && SAFE_MATH_PROPS.has(name)
      ? undefined
      : `Destructuring non-allowlisted 'Math.${label}' is forbidden in protocol/sim.`;
  }
  if (FORBIDDEN_ALIAS_GLOBALS.has(src) || (GLOBAL_ROOTS.has(src) && name !== undefined && FORBIDDEN_ALIAS_GLOBALS.has(name))) {
    return `Destructuring nondeterministic '${src}.${label}' is forbidden in protocol/sim.`;
  }
  return undefined;
}

function checkNondetPatternProp(context: RuleContext, src: string | undefined, prop: AstNode): void {
  if (prop.type === "RestElement") {
    if (src !== undefined && FORBIDDEN_ALIAS_GLOBALS.has(src)) {
      context.report({ node: prop, message: `Rest-destructuring global '${src}' is forbidden in protocol/sim.` });
    }
    return;
  }
  const name = propName(prop.key, prop.computed);
  if (name !== undefined && isLocaleMethod(name)) {
    context.report({ node: prop, message: `Locale-dependent method '${name}' is forbidden in protocol/sim.` });
    return;
  }
  const msg = src === undefined ? undefined : forbiddenDestructureMessage(src, name);
  if (msg !== undefined) context.report({ node: prop, message: msg });
}

function checkNondetPattern(context: RuleContext, src: string | undefined, props: ReadonlyArray<AstNode>): void {
  for (const prop of props) checkNondetPatternProp(context, src, prop);
}

function checkNondetBinding(
  context: RuleContext,
  node: AstNode,
  target: AstNode | null | undefined,
  init: AstNode | null | undefined,
): void {
  const src = unwrapGlobal(init);
  if (target?.type === "ObjectPattern") {
    checkNondetPattern(context, src, target.properties ?? []);
  } else if (src !== undefined && FORBIDDEN_ALIAS_GLOBALS.has(src)) {
    context.report({ node, message: `Aliasing global '${src}' is forbidden in protocol/sim.` });
  }
}

function isForbiddenReflectTarget(node: AstNode | undefined): string | undefined {
  const g = unwrapGlobal(node);
  if (g !== undefined && (FORBIDDEN_ALIAS_GLOBALS.has(g) || GLOBAL_ROOTS.has(g))) return g;
  if (memberPath(node) === "Temporal.Now") return "Temporal.Now";
  return undefined;
}

function checkReflectCall(context: RuleContext, node: AstNode): void {
  const callee = unwrapExpr(node.callee);
  if (callee?.type !== "MemberExpression" || unwrapGlobal(callee.object) !== "Reflect") return;
  const method = propName(callee.property, callee.computed);
  const args = node.arguments ?? [];
  const target = isForbiddenReflectTarget(args[0]) ?? (method === "apply" ? isForbiddenReflectTarget(args[1]) : undefined);
  if (target !== undefined) {
    context.report({ node, message: `Nondeterministic 'Reflect.${method ?? "[...]"}(${target}, ...)' is forbidden in protocol/sim.` });
  }
}

function isBannedNondetProp(obj: string, prop: string | undefined): boolean {
  if (ALL_NONDET_OBJECTS.has(obj)) return true;
  if (obj === "Temporal") return prop === "Now" || prop === undefined;
  const banned = NONDET_PROPS[obj];
  return banned !== undefined && (prop === undefined || banned.has(prop));
}

function checkNondetMember(context: RuleContext, node: AstNode): void {
  const prop = propName(node.property, node.computed);
  if (prop !== undefined && isLocaleMethod(prop)) {
    context.report({ node, message: `Locale-dependent method '${prop}' is forbidden in protocol/sim.` });
    return;
  }
  const obj = unwrapGlobal(node.object);
  if (obj === undefined) return;
  if (obj === "Math") {
    if (prop === undefined || !SAFE_MATH_PROPS.has(prop)) {
      context.report({ node, message: `Non-deterministic or libm 'Math.${prop ?? "[...]"}' is forbidden in protocol/sim. Use kairos/sim det* math.` });
    }
  } else if (isBannedNondetProp(obj, prop)) {
    context.report({ node, message: `Nondeterministic API '${obj}.${prop ?? "[...]"}' is forbidden in protocol/sim.` });
  }
}

export const noNondeterministicSim: LintRule = {
  meta: {
    type: "problem",
    docs: { description: "Disallow nondeterministic APIs, Reflect/aliasing bypasses, locale methods, Intl, Temporal.Now, and ** in protocol/sim." },
  },
  create(context): RuleVisitor {
    return {
      MemberExpression(node): void { checkNondetMember(context, node); },
      BinaryExpression(node): void {
        if (node.operator === "**") {
          context.report({ node, message: "Exponentiation operator '**' uses libm pow() and is forbidden in protocol/sim." });
        }
      },
      AssignmentExpression(node): void {
        if (node.operator === "**=") {
          context.report({ node, message: "Exponentiation assignment '**=' uses libm pow() and is forbidden in protocol/sim." });
        } else if (node.operator === "=") {
          checkNondetBinding(context, node, node.left, node.right);
        }
      },
      AssignmentPattern(node): void {
        checkNondetBinding(context, node, node.left, node.right);
      },
      NewExpression(node): void {
        if (unwrapGlobal(node.callee) === "Date") {
          context.report({ node, message: "Nondeterministic 'new Date()' is forbidden in protocol/sim." });
        }
      },
      CallExpression(node): void {
        if (unwrapGlobal(node.callee) === "Date") {
          context.report({ node, message: "Nondeterministic 'Date()' is forbidden in protocol/sim." });
          return;
        }
        checkReflectCall(context, node);
      },
      VariableDeclarator(node): void {
        checkNondetBinding(context, node, node.id, node.init);
      },
      ImportDeclaration(node): void {
        const src = staticString(node.source);
        if (src === "node:crypto" || src === "crypto") {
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

function isPureNamespaceProp(rawVal: AstNode): boolean {
  const val = unwrapExpr(rawVal);
  if (!val) return false;
  if (val.type === "FunctionExpression" || val.type === "ArrowFunctionExpression") return true;
  const callee = unwrapExpr(val.callee);
  return val.type === "CallExpression" && callee?.type === "Identifier" && callee.name === "lit";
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

function mutableContainer(value: AstNode | undefined): string | undefined {
  if (value?.type === "ArrayExpression") return "array literal";
  if (value?.type === "ObjectExpression") return isPureNamespaceObject(value) ? undefined : "object literal";
  if (value?.type !== "NewExpression" && value?.type !== "CallExpression") return undefined;
  const ctor = unwrapGlobal(value.callee);
  return ctor !== undefined && MUTABLE_CTORS.has(ctor) ? `container '${ctor}'` : undefined;
}

export const noModuleStateInSim: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow mutable module-level state or containers in simulation code." } },
  create(context): RuleVisitor {
    const reportContainer = (node: AstNode, value: AstNode | null | undefined): void => {
      const label = mutableContainer(unwrapExpr(value));
      if (label !== undefined) context.report({ node, message: `Module-level mutable ${label} is forbidden in simulation code.` });
    };
    return {
      VariableDeclarator(node): void {
        const decl = node.parent;
        if (!decl || decl.type !== "VariableDeclaration" || decl.kind !== "const" || !isTopLevelDecl(decl)) return;
        reportContainer(node, node.init);
      },
      ExportDefaultDeclaration(node): void {
        reportContainer(node, node.declaration);
      },
      PropertyDefinition(node): void {
        if (node.static !== true) return;
        if (node.readonly !== true) context.report({ node, message: "Mutable static class field is forbidden in simulation code." });
        else if (isAstNode(node.value)) reportContainer(node, node.value);
      },
    };
  },
};

const NONFINITE_IDS = new Set(["NaN", "Infinity"]);
const NONFINITE_NUMBER_PROPS = new Set(["NaN", "POSITIVE_INFINITY", "NEGATIVE_INFINITY"]);

export const noNonfiniteInSim: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow NaN, Infinity, and overflow numeric literals in simulation code." } },
  create(context): RuleVisitor {
    const checkBinding = (target: AstNode | null | undefined, init: AstNode | null | undefined): void => {
      const src = unwrapGlobal(init);
      if (target?.type !== "ObjectPattern" || src === undefined || (src !== "Number" && !GLOBAL_ROOTS.has(src))) return;
      for (const prop of target.properties ?? []) {
        const name = propName(prop.key, prop.computed);
        if (name !== undefined && (NONFINITE_NUMBER_PROPS.has(name) || NONFINITE_IDS.has(name))) {
          context.report({ node: prop, message: `Destructuring non-finite '${src}.${name}' is forbidden in simulation code.` });
        }
      }
    };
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
        const obj = unwrapGlobal(node.object);
        const prop = propName(node.property, node.computed);
        if (obj === undefined || prop === undefined) return;
        if ((obj === "Number" && NONFINITE_NUMBER_PROPS.has(prop)) || (GLOBAL_ROOTS.has(obj) && NONFINITE_IDS.has(prop))) {
          context.report({ node, message: `Non-finite constant '${obj}.${prop}' is forbidden in simulation code.` });
        }
      },
      VariableDeclarator(node): void {
        checkBinding(node.id, node.init);
      },
      AssignmentPattern(node): void {
        checkBinding(node.left, node.right);
      },
      AssignmentExpression(node): void {
        checkBinding(node.left, node.right);
      },
    };
  },
};

const HOT_LOOP_NAMES = new Set(["tick", "step", "onFrame", "run", "advance"]);

function assignedName(rawLeft: AstNode | undefined): string | undefined {
  const left = unwrapExpr(rawLeft);
  if (!left) return undefined;
  if (left.type === "Identifier" && typeof left.name === "string") return left.name;
  if (left.type === "MemberExpression") return propName(left.property, left.computed);
  return undefined;
}

function fnName(node: AstNode): string | undefined {
  if (node.id?.type === "Identifier" && typeof node.id.name === "string") return node.id.name;
  const p = unwrapParent(node).parent;
  if (!p) return undefined;
  if (p.type === "MethodDefinition" || p.type === "Property" || p.type === "PropertyDefinition") return propName(p.key, p.computed);
  if (p.type === "VariableDeclarator") return p.id?.type === "Identifier" && typeof p.id.name === "string" ? p.id.name : undefined;
  return p.type === "AssignmentExpression" ? assignedName(p.left) : undefined;
}

export const noEffectInHotLoop: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow Effect/Fiber/Schema.decode inside tick/step/onFrame/run/advance and defineSystem/defineRoutine callbacks." } },
  create(context): RuleVisitor {
    const hotFns: AstNode[] = [];
    const enter = (node: AstNode): void => {
      const name = fnName(node);
      if ((name !== undefined && HOT_LOOP_NAMES.has(name)) || isInlineSystemRun(node) || isInlineRoutineCallback(node)) {
        hotFns.push(node);
      }
    };
    const exit = (node: AstNode): void => {
      if (hotFns.at(-1) === node) hotFns.pop();
    };
    return {
      FunctionDeclaration: enter, "FunctionDeclaration:exit": exit,
      FunctionExpression: enter, "FunctionExpression:exit": exit,
      ArrowFunctionExpression: enter, "ArrowFunctionExpression:exit": exit,
      CallExpression(node): void {
        if (hotFns.length === 0) return;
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
  "health", "attack", "enemy", "weapon",
]);
const PLATFORM_NAMES = new Set(["powerPreference", "Proxy"]);
const GENRE_EXACT = new Set(["on_hit", "on_cast", "onhit", "oncast"]);

function matchGenreToken(t: string): string | undefined {
  if (GENRE_TOKENS.has(t)) return t;
  if (t.endsWith("ies") && t.length > 3 && GENRE_TOKENS.has(`${t.slice(0, -3)}y`)) return `${t.slice(0, -3)}y`;
  if (t.endsWith("es") && t.length > 3 && GENRE_TOKENS.has(t.slice(0, -2))) return t.slice(0, -2);
  if (t.endsWith("s") && t.length > 2 && GENRE_TOKENS.has(t.slice(0, -1))) return t.slice(0, -1);
  return undefined;
}

function findJargon(raw: string): string | undefined {
  if (PLATFORM_NAMES.has(raw)) return undefined;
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
        const text = templateText(node);
        if (text === undefined) return;
        const j = findJargon(text);
        if (j !== undefined) context.report({ node, message: `Genre jargon '${j}' in template literal is forbidden in kairos core.` });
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
    "no-window-index": noWindowIndex,
    "no-cue-branch": noCueBranch,
    "no-client-world-write": noClientWorldWrite,
    "data-is-declarative": dataIsDeclarative,
    "no-trivial-wrapper": noTrivialWrapper,
    "system-top-level": systemTopLevel,
    "no-alloc-in-system": noAllocInSystem,
    "no-content-id-in-system": noContentIdInSystem,
  },
};
