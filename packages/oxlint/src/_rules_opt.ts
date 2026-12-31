// Optional & anti-bloat @kairos/oxlint rules (all path-agnostic, scoped via .oxlintrc.json overrides).

import { isAstNode, propName, staticString, unwrapExpr, type AstNode, type LintRule, type RuleVisitor } from "./_rules_extra.ts";

// Disallows disguised `let` boxes: local `const box = { v: 0 }` with 1 primitive property mutated inside the same function!
function isSinglePrimitiveBox(init: AstNode | undefined): string | undefined {
  const expr = unwrapExpr(init);
  if (expr?.type !== "ObjectExpression" || expr.properties?.length !== 1) return undefined;
  const prop = expr.properties[0];
  if (prop?.type !== "Property" || prop.kind !== "init") return undefined;
  const key = propName(prop.key, prop.computed);
  if (key === undefined) return undefined;
  const val = unwrapExpr(isAstNode(prop.value) ? prop.value : undefined);
  if (!val) return undefined;
  if (val.type === "Literal" || (val.type === "Identifier" && val.name === "undefined") || val.type === "UnaryExpression") {
    return key;
  }
  return undefined;
}

export const noBoxedLet: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow single-property local const objects mutated as disguised `let` variables." } },
  create(context): RuleVisitor {
    const scopes: Array<Map<string, { readonly prop: string; readonly node: AstNode; reported: boolean }>> = [];
    const enterFn = (): void => { scopes.push(new Map()); };
    const exitFn = (): void => { scopes.pop(); };
    const checkMutation = (target: AstNode | undefined): void => {
      const m = unwrapExpr(target);
      if (m?.type !== "MemberExpression" || m.object?.type !== "Identifier") return;
      const objName = m.object.name;
      const field = propName(m.property, m.computed);
      if (objName === undefined || field === undefined) return;
      const current = scopes[scopes.length - 1];
      const box = current?.get(objName);
      if (box !== undefined && box.prop === field && !box.reported) {
        box.reported = true;
        context.report({ node: box.node, message: `Disguised 'let' box 'const ${objName} = { ${field}: ... }' is forbidden. Use pure expressions, folds, or for-header counters.` });
      }
    };
    return {
      FunctionDeclaration: enterFn, "FunctionDeclaration:exit": exitFn,
      FunctionExpression: enterFn, "FunctionExpression:exit": exitFn,
      ArrowFunctionExpression: enterFn, "ArrowFunctionExpression:exit": exitFn,
      VariableDeclarator(node): void {
        const current = scopes[scopes.length - 1];
        if (!current || node.parent?.type !== "VariableDeclaration" || node.parent.kind !== "const") return;
        if (node.id?.type !== "Identifier" || typeof node.id.name !== "string") return;
        const prop = isSinglePrimitiveBox(node.init ?? undefined);
        if (prop !== undefined) current.set(node.id.name, { prop, node, reported: false });
      },
      AssignmentExpression(node): void { checkMutation(node.left); },
      UpdateExpression(node): void { checkMutation(node.argument); },
    };
  },
};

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
  meta: { type: "problem", docs: { description: "Disallow if/switch branching on cueId or cue strings (`vfx.*`/`sfx.*`); use a declarative cue table." } },
  create(context): RuleVisitor {
    return {
      BinaryExpression(node): void {
        if (node.operator !== "===" && node.operator !== "!==" && node.operator !== "==" && node.operator !== "!=") return;
        const leftStr = staticString(node.left);
        const rightStr = staticString(node.right);
        const str = leftStr ?? rightStr;
        if (str !== undefined && (CUE_PREFIX.test(str) || isCueIdExpr(node.left) || isCueIdExpr(node.right))) {
          context.report({ node, message: `Branching on cue ID '${str}' is forbidden. Map cue IDs in a declarative table.` });
        }
      },
      SwitchStatement(node): void {
        if (isCueIdExpr(node.discriminant)) {
          context.report({ node, message: "Switching on cueId is forbidden. Map cue IDs in a declarative CuePresenter table." });
        }
      },
      SwitchCase(node): void {
        const str = staticString(node.test);
        if (str !== undefined && CUE_PREFIX.test(str)) {
          context.report({ node, message: `Switching on cue ID '${str}' is forbidden. Map cue IDs in a declarative table.` });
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
