// @kairos/oxlint — 5 lean ESTree rules for Kairos Engine POC v0.1.
// Zero TypeChecker dependency. Built-in Rust rules cover zero `as`, `!`, `any`, and `import/no-cycle`.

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
  readonly meta: {
    readonly type: "problem";
    readonly docs: { readonly description: string };
  };
  create(context: RuleContext): RuleVisitor;
}

const SIM_PATH_RE = /(^|\/)src\/sim\//;
const CORE_PATH_RE = /(^|\/)src\/(sim|protocol)\//;

function normalizePath(filename: string): string {
  return filename.replaceAll("\\", "/");
}

function isSimSource(filename: string): boolean {
  return SIM_PATH_RE.test(normalizePath(filename));
}

function isCoreSource(filename: string): boolean {
  return CORE_PATH_RE.test(normalizePath(filename));
}

const GLOBAL_ROOTS = new Set<string>(["globalThis", "self", "window"]);

function staticPropName(node: AstNode | undefined, computed: boolean | undefined): string | undefined {
  if (!node) {
    return undefined;
  }
  if (!computed && node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  if (computed && node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  return undefined;
}

function unwrapGlobalIdentifier(node: AstNode | undefined): string | undefined {
  if (!node) {
    return undefined;
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  if (node.type === "MemberExpression") {
    const obj = unwrapGlobalIdentifier(node.object);
    const prop = staticPropName(node.property, node.computed);
    if (obj !== undefined && GLOBAL_ROOTS.has(obj) && prop !== undefined) {
      return prop;
    }
  }
  return undefined;
}

function memberPath(node: AstNode | undefined): string | undefined {
  if (!node || node.type !== "MemberExpression") {
    return undefined;
  }
  const obj = unwrapGlobalIdentifier(node.object);
  const prop = staticPropName(node.property, node.computed);
  if (obj === undefined || prop === undefined) {
    return undefined;
  }
  return `${obj}.${prop}`;
}

const NONDETERMINISTIC_MEMBERS = new Set<string>([
  "Math.random",
  "Date.now",
  "performance.now",
  "crypto.randomUUID",
  "crypto.getRandomValues",
  "Bun.nanoseconds",
  "process.hrtime",
]);

const NONDETERMINISTIC_DESTRUCTURE: Readonly<Record<string, ReadonlySet<string>>> = {
  Math: new Set(["random"]),
  Date: new Set(["now"]),
  performance: new Set(["now"]),
  crypto: new Set(["randomUUID", "getRandomValues"]),
  Bun: new Set(["nanoseconds"]),
  process: new Set(["hrtime"]),
};

export const noNondeterministicSim: LintRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow nondeterministic clock or random APIs inside kairos/sim.",
    },
  },
  create(context: RuleContext): RuleVisitor {
    if (!isSimSource(context.filename)) {
      return {};
    }
    return {
      MemberExpression(node: AstNode): void {
        const path = memberPath(node);
        if (path !== undefined && NONDETERMINISTIC_MEMBERS.has(path)) {
          context.report({
            node,
            message: `Nondeterministic API '${path}' is forbidden in sim/. Use SimClock or RngStream.`,
          });
        }
      },
      NewExpression(node: AstNode): void {
        if (unwrapGlobalIdentifier(node.callee) === "Date") {
          context.report({
            node,
            message: "Nondeterministic 'new Date()' is forbidden in sim/. Use SimClock.",
          });
        }
      },
      CallExpression(node: AstNode): void {
        if (unwrapGlobalIdentifier(node.callee) === "Date") {
          context.report({
            node,
            message: "Nondeterministic 'Date()' is forbidden in sim/. Use SimClock.",
          });
        }
      },
      VariableDeclarator(node: AstNode): void {
        if (node.id?.type !== "ObjectPattern" || !node.init) {
          return;
        }
        const source = unwrapGlobalIdentifier(node.init);
        if (source === undefined) {
          return;
        }
        const bannedProps = NONDETERMINISTIC_DESTRUCTURE[source];
        if (!bannedProps || !node.id.properties) {
          return;
        }
        for (const prop of node.id.properties) {
          const propName = staticPropName(prop.key, prop.computed);
          if (propName !== undefined && bannedProps.has(propName)) {
            context.report({
              node: prop,
              message: `Destructuring nondeterministic '${source}.${propName}' is forbidden in sim/.`,
            });
          }
        }
      },
      ImportDeclaration(node: AstNode): void {
        if (node.source?.type === "Literal" && (node.source.value === "node:crypto" || node.source.value === "crypto")) {
          context.report({
            node,
            message: "Importing crypto in sim/ is forbidden. Use deterministic RngStream.",
          });
        }
      },
    };
  },
};

const MUTABLE_CONTAINER_CTORS = new Set<string>([
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Float32Array",
  "Float64Array",
  "Int32Array",
  "Uint32Array",
  "Uint16Array",
  "Uint8Array",
  "ArrayBuffer",
  "SharedArrayBuffer",
]);

function isInsideFunction(node: AstNode): boolean {
  let cur = node.parent;
  while (cur) {
    if (
      cur.type === "FunctionDeclaration" ||
      cur.type === "FunctionExpression" ||
      cur.type === "ArrowFunctionExpression"
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

export const noModuleStateInSim: LintRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow mutable module-level bindings, static fields, or module containers inside kairos/sim.",
    },
  },
  create(context: RuleContext): RuleVisitor {
    if (!isSimSource(context.filename)) {
      return {};
    }
    return {
      VariableDeclaration(node: AstNode): void {
        const parent = node.parent;
        const isTopLevel =
          parent?.type === "Program" ||
          (parent?.type === "ExportNamedDeclaration" && parent.parent?.type === "Program");
        if (node.kind === "var" && !isInsideFunction(node)) {
          context.report({
            node,
            message: "Module-scoped 'var' state is forbidden in sim/. Store state inside World.",
          });
          return;
        }
        if (node.kind === "let" && isTopLevel) {
          context.report({
            node,
            message: "Mutable module-level 'let' state is forbidden in sim/. Store state inside World.",
          });
        }
      },
      VariableDeclarator(node: AstNode): void {
        const decl = node.parent;
        if (!decl || decl.type !== "VariableDeclaration" || decl.kind !== "const") {
          return;
        }
        const declParent = decl.parent;
        const isTopLevel =
          declParent?.type === "Program" ||
          (declParent?.type === "ExportNamedDeclaration" && declParent.parent?.type === "Program");
        if (!isTopLevel || node.init?.type !== "NewExpression") {
          return;
        }
        const ctor = unwrapGlobalIdentifier(node.init.callee);
        if (ctor !== undefined && MUTABLE_CONTAINER_CTORS.has(ctor)) {
          context.report({
            node,
            message: `Module-level mutable container 'new ${ctor}()' is forbidden in sim/. Store state inside World.`,
          });
        }
      },
      PropertyDefinition(node: AstNode): void {
        if (node.static && !node.readonly) {
          context.report({
            node,
            message: "Mutable static class field is forbidden in sim/. Store state inside World.",
          });
        }
      },
    };
  },
};

const NONFINITE_IDENTIFIERS = new Set<string>(["NaN", "Infinity"]);
const NONFINITE_NUMBER_PROPS = new Set<string>([
  "Number.NaN",
  "Number.POSITIVE_INFINITY",
  "Number.NEGATIVE_INFINITY",
  "globalThis.NaN",
  "globalThis.Infinity",
  "self.NaN",
  "self.Infinity",
  "window.NaN",
  "window.Infinity",
]);

function isPropertyKeyPosition(node: AstNode): boolean {
  const parent = node.parent;
  if (!parent) {
    return false;
  }
  if (parent.type === "MemberExpression" && !parent.computed && parent.property === node) {
    return true;
  }
  if (parent.type === "Property" && !parent.computed && parent.key === node) {
    return true;
  }
  return false;
}

export const noNonfiniteInSim: LintRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow NaN, Infinity, non-finite Number constants, and overflow literals inside kairos/sim.",
    },
  },
  create(context: RuleContext): RuleVisitor {
    if (!isSimSource(context.filename)) {
      return {};
    }
    return {
      Identifier(node: AstNode): void {
        if (typeof node.name !== "string" || !NONFINITE_IDENTIFIERS.has(node.name)) {
          return;
        }
        if (isPropertyKeyPosition(node)) {
          return;
        }
        context.report({
          node,
          message: `Non-finite value '${node.name}' is forbidden in sim/. Keep all simulation columns finite.`,
        });
      },
      Literal(node: AstNode): void {
        if (typeof node.value === "number" && !Number.isFinite(node.value)) {
          context.report({
            node,
            message: "Non-finite numeric literal is forbidden in sim/. Keep all simulation columns finite.",
          });
        }
      },
      MemberExpression(node: AstNode): void {
        const obj = node.object?.type === "Identifier" ? node.object.name : unwrapGlobalIdentifier(node.object);
        const prop = staticPropName(node.property, node.computed);
        if (obj === undefined || prop === undefined) {
          return;
        }
        const path = `${obj}.${prop}`;
        if (NONFINITE_NUMBER_PROPS.has(path)) {
          context.report({
            node,
            message: `Non-finite constant '${path}' is forbidden in sim/. Keep all simulation columns finite.`,
          });
        }
      },
      VariableDeclarator(node: AstNode): void {
        if (node.id?.type !== "ObjectPattern" || !node.init) {
          return;
        }
        const source = unwrapGlobalIdentifier(node.init);
        if (source !== "Number" && source !== "globalThis") {
          return;
        }
        for (const prop of node.id.properties ?? []) {
          const propName = staticPropName(prop.key, prop.computed);
          if (
            propName === "NaN" ||
            propName === "Infinity" ||
            propName === "POSITIVE_INFINITY" ||
            propName === "NEGATIVE_INFINITY"
          ) {
            context.report({
              node: prop,
              message: `Destructuring non-finite '${source}.${propName}' is forbidden in sim/.`,
            });
          }
        }
      },
    };
  },
};

const HOT_LOOP_NAMES = new Set<string>(["tick", "step", "onFrame"]);

function getFunctionName(node: AstNode): string | undefined {
  if (node.id?.type === "Identifier" && typeof node.id.name === "string") {
    return node.id.name;
  }
  const parent = node.parent;
  if (!parent) {
    return undefined;
  }
  if (parent.type === "MethodDefinition" || parent.type === "Property" || parent.type === "PropertyDefinition") {
    return staticPropName(parent.key, parent.computed);
  }
  if (
    parent.type === "VariableDeclarator" &&
    parent.id?.type === "Identifier" &&
    typeof parent.id.name === "string"
  ) {
    return parent.id.name;
  }
  if (parent.type === "AssignmentExpression") {
    if (parent.left?.type === "Identifier" && typeof parent.left.name === "string") {
      return parent.left.name;
    }
    if (parent.left?.type === "MemberExpression") {
      return staticPropName(parent.left.property, parent.left.computed);
    }
  }
  return undefined;
}

export const noEffectInHotLoop: LintRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow Effect, Fiber, and Schema.decode calls inside hot loop functions (tick/step/onFrame).",
    },
  },
  create(context: RuleContext): RuleVisitor {
    if (!isSimSource(context.filename)) {
      return {};
    }
    let hotDepth = 0;

    function enterFn(node: AstNode): void {
      const name = getFunctionName(node);
      if (name !== undefined && HOT_LOOP_NAMES.has(name)) {
        hotDepth += 1;
      }
    }

    function exitFn(node: AstNode): void {
      const name = getFunctionName(node);
      if (name !== undefined && HOT_LOOP_NAMES.has(name) && hotDepth > 0) {
        hotDepth -= 1;
      }
    }

    return {
      FunctionDeclaration: enterFn,
      "FunctionDeclaration:exit": exitFn,
      FunctionExpression: enterFn,
      "FunctionExpression:exit": exitFn,
      ArrowFunctionExpression: enterFn,
      "ArrowFunctionExpression:exit": exitFn,
      CallExpression(node: AstNode): void {
        if (hotDepth <= 0) {
          return;
        }
        const path = memberPath(node.callee);
        if (path === undefined) {
          return;
        }
        if (
          path.startsWith("Effect.") ||
          path.startsWith("Fiber.") ||
          path.startsWith("Schema.decode")
        ) {
          context.report({
            node,
            message: `'${path}' is forbidden inside hot loop functions (tick/step/onFrame).`,
          });
        }
      },
    };
  },
};

const FORBIDDEN_GENRE_TOKENS = new Set<string>([
  "skill",
  "boss",
  "hp",
  "mana",
  "qi",
  "raid",
  "hitstop",
  "limb",
  "sect",
  "morale",
  "crater",
]);

const FORBIDDEN_GENRE_EXACT = new Set<string>(["on_hit", "on_cast", "onhit", "oncast"]);

function findGenreJargon(raw: string): string | undefined {
  const lower = raw.toLowerCase();
  if (FORBIDDEN_GENRE_EXACT.has(lower)) {
    return raw;
  }
  const tokens = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) {
      continue;
    }
    if (FORBIDDEN_GENRE_TOKENS.has(token)) {
      return token;
    }
    const next = tokens[i + 1];
    if (token === "on" && (next === "hit" || next === "cast")) {
      return `${token}_${next}`;
    }
  }
  return undefined;
}

export const noDomainJargon: LintRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow game-genre vocabulary inside genre-agnostic kairos core (protocol/sim).",
    },
  },
  create(context: RuleContext): RuleVisitor {
    if (!isCoreSource(context.filename)) {
      return {};
    }
    return {
      Identifier(node: AstNode): void {
        if (typeof node.name !== "string") {
          return;
        }
        const jargon = findGenreJargon(node.name);
        if (jargon !== undefined) {
          context.report({
            node,
            message: `Genre-specific jargon '${jargon}' in '${node.name}' is forbidden in kairos core.`,
          });
        }
      },
      Literal(node: AstNode): void {
        if (typeof node.value !== "string") {
          return;
        }
        const jargon = findGenreJargon(node.value);
        if (jargon !== undefined) {
          context.report({
            node,
            message: `Genre-specific jargon '${jargon}' in literal '${node.value}' is forbidden in kairos core.`,
          });
        }
      },
      TemplateElement(node: AstNode): void {
        const val = node.value;
        if (typeof val === "object" && val !== null && "raw" in val && typeof val.raw === "string") {
          const jargon = findGenreJargon(val.raw);
          if (jargon !== undefined) {
            context.report({
              node,
              message: `Genre-specific jargon '${jargon}' in template literal is forbidden in kairos core.`,
            });
          }
        }
      },
    };
  },
};

const plugin = {
  meta: {
    name: "kairos",
  },
  rules: {
    "no-nondeterministic-sim": noNondeterministicSim,
    "no-module-state-in-sim": noModuleStateInSim,
    "no-nonfinite-in-sim": noNonfiniteInSim,
    "no-effect-in-hot-loop": noEffectInHotLoop,
    "no-domain-jargon": noDomainJargon,
  },
};

export default plugin;
