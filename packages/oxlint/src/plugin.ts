// @kairos/oxlint — 5 lean ESTree rules for Kairos Engine.
// Zero TypeChecker dependency. Rust built-ins enforce zero `as`, `!`, `any`, and `import/no-cycle`.

interface AstNode {
  readonly type: string;
  readonly name?: string;
  readonly value?: unknown;
  readonly kind?: string;
  readonly computed?: boolean;
  readonly static?: boolean;
  readonly readonly?: boolean;
  readonly object?: AstNode;
  readonly property?: AstNode;
  readonly callee?: AstNode;
  readonly key?: AstNode;
  readonly id?: AstNode | null;
  readonly init?: AstNode | null;
  readonly left?: AstNode;
  readonly source?: AstNode;
  readonly properties?: ReadonlyArray<AstNode>;
  readonly parent?: AstNode | null;
}

interface RuleContext {
  readonly filename: string;
  report(descriptor: { readonly node: AstNode; readonly message: string }): void;
}

type RuleVisitor = Record<string, (node: AstNode) => void>;

interface LintRule {
  readonly meta: { readonly type: "problem"; readonly docs: { readonly description: string } };
  create(context: RuleContext): RuleVisitor;
}

const SIM_PATH_RE = /(^|\/)src\/sim\//u;
const ENGINE_CORE_PATH_RE = /(^|\/)packages\/kairos\/src\/(sim|protocol)\//u;
const GLOBAL_ROOTS = new Set<string>(["globalThis", "self", "window"]);

const isSimSource = (f: string): boolean => SIM_PATH_RE.test(f.replaceAll("\\", "/"));
const isEngineCore = (f: string): boolean => ENGINE_CORE_PATH_RE.test(f.replaceAll("\\", "/"));

function propName(node: AstNode | undefined, computed: boolean | undefined): string | undefined {
  if (!node) return undefined;
  if (computed !== true && node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (computed === true && node.type === "Literal" && typeof node.value === "string") return node.value;
  return undefined;
}

function unwrapGlobal(node: AstNode | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (node.type === "MemberExpression") {
    const obj = unwrapGlobal(node.object);
    const prop = propName(node.property, node.computed);
    if (obj !== undefined && GLOBAL_ROOTS.has(obj) && prop !== undefined) return prop;
  }
  return undefined;
}

function memberPath(node: AstNode | undefined): string | undefined {
  if (!node || node.type !== "MemberExpression") return undefined;
  const obj = unwrapGlobal(node.object);
  const prop = propName(node.property, node.computed);
  return obj !== undefined && prop !== undefined ? `${obj}.${prop}` : undefined;
}

const NONDET_MEMBERS = new Set([
  "Math.random",
  "Date.now",
  "performance.now",
  "crypto.randomUUID",
  "crypto.getRandomValues",
  "Bun.nanoseconds",
  "process.hrtime",
]);

const NONDET_PROPS: Readonly<Record<string, ReadonlySet<string>>> = {
  Math: new Set(["random"]),
  Date: new Set(["now"]),
  performance: new Set(["now"]),
  crypto: new Set(["randomUUID", "getRandomValues"]),
  Bun: new Set(["nanoseconds"]),
  process: new Set(["hrtime"]),
};

export const noNondeterministicSim: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow nondeterministic APIs inside sim/." } },
  create(context): RuleVisitor {
    if (!isSimSource(context.filename)) return {};
    return {
      MemberExpression(node): void {
        const path = memberPath(node);
        if (path !== undefined && NONDET_MEMBERS.has(path)) {
          context.report({ node, message: `Nondeterministic API '${path}' is forbidden in sim/.` });
        }
      },
      NewExpression(node): void {
        if (unwrapGlobal(node.callee) === "Date") {
          context.report({ node, message: "Nondeterministic 'new Date()' is forbidden in sim/." });
        }
      },
      CallExpression(node): void {
        if (unwrapGlobal(node.callee) === "Date") {
          context.report({ node, message: "Nondeterministic 'Date()' is forbidden in sim/." });
        }
      },
      VariableDeclarator(node): void {
        if (node.id?.type !== "ObjectPattern" || !node.init) return;
        const src = unwrapGlobal(node.init);
        const banned = src === undefined ? undefined : NONDET_PROPS[src];
        if (!banned) return;
        for (const prop of node.id.properties ?? []) {
          const name = propName(prop.key, prop.computed);
          if (name !== undefined && banned.has(name)) {
            context.report({ node: prop, message: `Destructuring nondeterministic '${src}.${name}' is forbidden in sim/.` });
          }
        }
      },
      ImportDeclaration(node): void {
        if (node.source?.type === "Literal" && (node.source.value === "node:crypto" || node.source.value === "crypto")) {
          context.report({ node, message: "Importing crypto in sim/ is forbidden. Use RngStream." });
        }
      },
    };
  },
};

const MUTABLE_CTORS = new Set([
  "Map", "Set", "WeakMap", "WeakSet",
  "Float32Array", "Float64Array", "Int32Array", "Uint32Array", "Uint16Array", "Uint8Array",
  "ArrayBuffer", "SharedArrayBuffer",
]);

function isTopLevelDecl(decl: AstNode | null | undefined): boolean {
  const p = decl?.parent;
  return p?.type === "Program" || (p?.type === "ExportNamedDeclaration" && p.parent?.type === "Program");
}

function isInsideFn(node: AstNode): boolean {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (cur.type === "FunctionDeclaration" || cur.type === "FunctionExpression" || cur.type === "ArrowFunctionExpression") {
      return true;
    }
  }
  return false;
}

function isPureNamespaceObject(node: AstNode): boolean {
  const props = node.properties;
  if (!props || props.length === 0) return false;
  for (const prop of props) {
    if (prop.type !== "Property" || prop.kind !== "init") return false;
    const val = prop.value;
    if (typeof val !== "object" || val === null || !("type" in val)) return false;
    const t = val.type;
    if (t !== "FunctionExpression" && t !== "ArrowFunctionExpression") return false;
  }
  return true;
}

export const noModuleStateInSim: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow mutable module-level state or containers in sim/." } },
  create(context): RuleVisitor {
    if (!isSimSource(context.filename)) return {};
    return {
      VariableDeclaration(node): void {
        if (node.kind === "var" && !isInsideFn(node)) {
          context.report({ node, message: "Module-scoped 'var' is forbidden in sim/. Store state in World." });
        } else if (node.kind === "let" && isTopLevelDecl(node)) {
          context.report({ node, message: "Mutable module-level 'let' is forbidden in sim/. Store state in World." });
        }
      },
      VariableDeclarator(node): void {
        const decl = node.parent;
        if (!decl || decl.type !== "VariableDeclaration" || decl.kind !== "const" || !isTopLevelDecl(decl)) return;
        const init = node.init;
        if (!init) return;
        if (init.type === "NewExpression") {
          const ctor = unwrapGlobal(init.callee);
          if (ctor !== undefined && MUTABLE_CTORS.has(ctor)) {
            context.report({ node, message: `Module-level mutable container 'new ${ctor}()' is forbidden in sim/.` });
          }
        } else if (init.type === "ArrayExpression") {
          context.report({ node, message: "Module-level mutable array literal is forbidden in sim/. Use lit() or store in World." });
        } else if (init.type === "ObjectExpression" && !isPureNamespaceObject(init)) {
          context.report({ node, message: "Module-level mutable object literal is forbidden in sim/. Store state in World." });
        }
      },
      PropertyDefinition(node): void {
        if (node.static === true && node.readonly !== true) {
          context.report({ node, message: "Mutable static class field is forbidden in sim/." });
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
  meta: { type: "problem", docs: { description: "Disallow NaN, Infinity, and overflow numeric literals in sim/." } },
  create(context): RuleVisitor {
    if (!isSimSource(context.filename)) return {};
    return {
      Identifier(node): void {
        if (typeof node.name !== "string" || !NONFINITE_IDS.has(node.name)) return;
        const p = node.parent;
        if (p && p.computed !== true && ((p.type === "MemberExpression" && p.property === node) || (p.type === "Property" && p.key === node))) {
          return;
        }
        context.report({ node, message: `Non-finite value '${node.name}' is forbidden in sim/.` });
      },
      Literal(node): void {
        if (typeof node.value === "number" && !Number.isFinite(node.value)) {
          context.report({ node, message: "Non-finite numeric literal is forbidden in sim/." });
        }
      },
      MemberExpression(node): void {
        const obj = node.object?.type === "Identifier" ? node.object.name : unwrapGlobal(node.object);
        const prop = propName(node.property, node.computed);
        if (obj !== undefined && prop !== undefined && NONFINITE_PROPS.has(`${obj}.${prop}`)) {
          context.report({ node, message: `Non-finite constant '${obj}.${prop}' is forbidden in sim/.` });
        }
      },
      VariableDeclarator(node): void {
        if (node.id?.type !== "ObjectPattern" || !node.init) return;
        const src = unwrapGlobal(node.init);
        if (src !== "Number" && src !== "globalThis") return;
        for (const prop of node.id.properties ?? []) {
          const name = propName(prop.key, prop.computed);
          if (name === "NaN" || name === "Infinity" || name === "POSITIVE_INFINITY" || name === "NEGATIVE_INFINITY") {
            context.report({ node: prop, message: `Destructuring non-finite '${src}.${name}' is forbidden in sim/.` });
          }
        }
      },
    };
  },
};

const HOT_LOOP_NAMES = new Set(["tick", "step", "onFrame", "run"]);

function fnNameFromParent(p: AstNode): string | undefined {
  if (p.type === "MethodDefinition" || p.type === "Property" || p.type === "PropertyDefinition") {
    return propName(p.key, p.computed);
  }
  if (p.type === "VariableDeclarator") {
    return p.id?.type === "Identifier" && typeof p.id.name === "string" ? p.id.name : undefined;
  }
  if (p.type === "AssignmentExpression") {
    if (p.left?.type === "Identifier" && typeof p.left.name === "string") return p.left.name;
    if (p.left?.type === "MemberExpression") return propName(p.left.property, p.left.computed);
  }
  return undefined;
}

function fnName(node: AstNode): string | undefined {
  if (node.id?.type === "Identifier" && typeof node.id.name === "string") return node.id.name;
  return node.parent ? fnNameFromParent(node.parent) : undefined;
}

export const noEffectInHotLoop: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow Effect/Fiber/Schema.decode inside tick/step/onFrame/run." } },
  create(context): RuleVisitor {
    if (!isSimSource(context.filename)) return {};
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
      FunctionDeclaration: enter,
      "FunctionDeclaration:exit": exit,
      FunctionExpression: enter,
      "FunctionExpression:exit": exit,
      ArrowFunctionExpression: enter,
      "ArrowFunctionExpression:exit": exit,
      CallExpression(node): void {
        if (depth <= 0) return;
        const path = memberPath(node.callee);
        if (path !== undefined && (path.startsWith("Effect.") || path.startsWith("Fiber.") || path.startsWith("Schema.decode"))) {
          context.report({ node, message: `'${path}' is forbidden inside hot loop functions (tick/step/onFrame/run).` });
        }
      },
    };
  },
};

const GENRE_TOKENS = new Set(["skill", "boss", "hp", "mana", "qi", "raid", "hitstop", "limb", "sect", "morale", "crater"]);
const GENRE_EXACT = new Set(["on_hit", "on_cast", "onhit", "oncast"]);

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
    if (GENRE_TOKENS.has(t)) return t;
    if (t === "on" && (tokens[i + 1] === "hit" || tokens[i + 1] === "cast")) return `${t}_${tokens[i + 1]}`;
  }
  return undefined;
}

export const noDomainJargon: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow game-genre jargon inside kairos engine core (protocol/sim)." } },
  create(context): RuleVisitor {
    if (!isEngineCore(context.filename)) return {};
    return {
      Identifier(node): void {
        if (typeof node.name !== "string") return;
        const j = findJargon(node.name);
        if (j !== undefined) context.report({ node, message: `Genre jargon '${j}' in '${node.name}' is forbidden in kairos core.` });
      },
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
  },
};
