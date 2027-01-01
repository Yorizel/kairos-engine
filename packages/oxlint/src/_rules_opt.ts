// Optional & architectural @kairos/oxlint rules (scoped via oxlint.config.ts overrides).

import { propName, staticString, unwrapExpr, type AstNode, type LintRule, type RuleVisitor } from "./_rules_extra.ts";

const WINDOW_NUM_PATH = /^windows\.\d+(?:\.|$)/u;

export const noWindowIndex: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow numeric window indices (`windows[0]`, `windows.0.*`); address windows by key." } },
  create(context): RuleVisitor {
    return {
      MemberExpression(node): void {
        if (node.computed !== true) return;
        const obj = unwrapExpr(node.object);
        const isWindows =
          (obj?.type === "Identifier" && obj.name === "windows") ||
          (obj?.type === "MemberExpression" && propName(obj.property, obj.computed) === "windows");
        if (isWindows && node.property?.type === "Literal" && typeof node.property.value === "number") {
          context.report({ node, message: "Numeric `windows[i]` lookup is forbidden. Match windows by `.key` instead." });
        }
      },
      Literal(node): void {
        if (typeof node.value === "string" && WINDOW_NUM_PATH.test(node.value)) {
          context.report({ node, message: `Numeric window path '${node.value}' is forbidden. Address windows by key (e.g. 'windows.arc.*').` });
        }
      },
    };
  },
};

const CUE_PREFIX = /^(?:vfx|sfx)\./u;

function isCueIdExpr(raw: AstNode | null | undefined): boolean {
  const node = unwrapExpr(raw);
  if (!node) return false;
  if (node.type === "Identifier" && node.name === "cueId") return true;
  if (node.type === "MemberExpression") return propName(node.property, node.computed) === "cueId";
  if (node.type === "CallExpression") {
    const callee = unwrapExpr(node.callee);
    return callee?.type === "MemberExpression" && propName(callee.property, callee.computed) === "cueIdAt";
  }
  return false;
}

export const noCueBranch: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow if/switch branching on cueId or cue strings (`vfx.*`/`sfx.*`); use a declarative Presenter." } },
  create(context): RuleVisitor {
    return {
      BinaryExpression(node): void {
        if (node.operator !== "===" && node.operator !== "!==" && node.operator !== "==" && node.operator !== "!=") return;
        const leftStr = staticString(node.left);
        const rightStr = staticString(node.right);
        const str = leftStr ?? rightStr;
        if (str !== undefined && (CUE_PREFIX.test(str) || isCueIdExpr(node.left) || isCueIdExpr(node.right))) {
          context.report({ node, message: `Branching on cue ID '${str}' is forbidden. Map cue IDs in a declarative Presenter table.` });
        }
      },
      SwitchStatement(node): void {
        if (isCueIdExpr(node.discriminant)) {
          context.report({ node, message: "Switching on cueId is forbidden. Map cue IDs in a declarative Presenter table." });
        }
      },
      SwitchCase(node): void {
        const str = staticString(node.test);
        if (str !== undefined && CUE_PREFIX.test(str)) {
          context.report({ node, message: `Switching on cue ID '${str}' is forbidden. Map cue IDs in a declarative Presenter table.` });
        }
      },
    };
  },
};

export const dataIsDeclarative: LintRule = {
  meta: { type: "problem", docs: { description: "Require pure declarative data specs (no loops or switch statements) in data files." } },
  create(context): RuleVisitor {
    const reject = (node: AstNode): void => {
      context.report({ node, message: `Imperative '${node.type}' is forbidden in declarative data files.` });
    };
    return {
      ForStatement: reject,
      ForInStatement: reject,
      ForOfStatement: reject,
      WhileStatement: reject,
      DoWhileStatement: reject,
      SwitchStatement: reject,
    };
  },
};

const WORLD_UNIQUE_WRITES = new Set([
  "addTag", "removeTag", "despawn", "setProfile", "applyEffects", "emitWindowContacts",
  "setStatBase", "setModifiers", "addModifier", "removeModifiers", "setLayers",
]);
const WORLD_SHARED_WRITES = new Set(["write", "attach", "detach", "emit", "spawn", "spawnPrefab", "cue"]);
const WORLD_RECEIVER_RE = /(?:^|_)world$|^w$/iu;

function isWorldLikeReceiver(raw: AstNode | undefined): boolean {
  const n = unwrapExpr(raw);
  if (!n) return false;
  if (n.type === "Identifier" && typeof n.name === "string") return WORLD_RECEIVER_RE.test(n.name);
  if (n.type === "MemberExpression") {
    const p = propName(n.property, n.computed);
    return p !== undefined && (WORLD_RECEIVER_RE.test(p) || p === "commands" || p === "stats" || p === "tags" || p === "spatial");
  }
  return false;
}

/** Forbids direct World state mutation from client code (client reads World and sends Intents; sim/plugins own all mutations!). */
export const noClientWorldWrite: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow mutating World state directly from client modules; send Intents instead." } },
  create(context): RuleVisitor {
    return {
      CallExpression(node): void {
        const callee = unwrapExpr(node.callee);
        if (callee?.type !== "MemberExpression") return;
        const method = propName(callee.property, callee.computed);
        if (method === undefined) return;
        const obj = unwrapExpr(callee.object);
        // Any `*.commands.*(...)` call in client code is a direct World mutation!
        if (obj?.type === "MemberExpression" && propName(obj.property, obj.computed) === "commands") {
          context.report({ node, message: `Direct 'world.commands.${method}()' mutation is forbidden in client code. Send an Intent instead.` });
          return;
        }
        if (WORLD_UNIQUE_WRITES.has(method)) {
          context.report({ node, message: `Direct World mutation '.${method}()' is forbidden in client code. Send an Intent instead.` });
          return;
        }
        if (WORLD_SHARED_WRITES.has(method) && isWorldLikeReceiver(obj)) {
          context.report({ node, message: `Direct World mutation '.${method}()' is forbidden in client code. Send an Intent instead.` });
        }
      },
    };
  },
};
