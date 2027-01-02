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

export { noClientWorldWrite } from "./_world_write.ts";
