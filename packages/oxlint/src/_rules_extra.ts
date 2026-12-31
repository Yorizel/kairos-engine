// Additional @kairos/oxlint architectural rules (all path-agnostic, scoped via .oxlintrc.json overrides).
// Handles `run: stepFn` identifier resolution, `w.tags.add(...)`, switch cases, and protocol discriminants!

export interface AstNode {
  readonly type: string;
  readonly name?: string;
  readonly value?: unknown;
  readonly kind?: string;
  readonly operator?: string;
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
  readonly right?: AstNode;
  readonly source?: AstNode;
  readonly body?: AstNode | ReadonlyArray<AstNode>;
  readonly expression?: AstNode;
  readonly argument?: AstNode;
  readonly test?: AstNode | null;
  readonly discriminant?: AstNode;
  readonly params?: ReadonlyArray<AstNode>;
  readonly arguments?: ReadonlyArray<AstNode>;
  readonly properties?: ReadonlyArray<AstNode>;
  readonly parent?: AstNode | null;
}

export interface RuleContext {
  readonly filename: string;
  report(descriptor: { readonly node: AstNode; readonly message: string }): void;
}

export type RuleVisitor = Record<string, (node: AstNode) => void>;

export interface LintRule {
  readonly meta: { readonly type: "problem"; readonly docs: { readonly description: string } };
  create(context: RuleContext): RuleVisitor;
}

function isAstNode(v: unknown): v is AstNode {
  return typeof v === "object" && v !== null && "type" in v;
}

function isCallTo(node: AstNode, objName: string, propName: string): boolean {
  const c = node.callee;
  return (
    c?.type === "MemberExpression" &&
    c.computed !== true &&
    c.object?.type === "Identifier" &&
    c.object.name === objName &&
    c.property?.type === "Identifier" &&
    c.property.name === propName
  );
}

export const noStringColumn: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow string-keyed .column('comp', 'field') lookups; use typed FieldHandle." } },
  create(context): RuleVisitor {
    return {
      CallExpression(node): void {
        const c = node.callee;
        if (c?.type === "MemberExpression" && c.computed !== true && c.property?.type === "Identifier" && c.property.name === "column") {
          const first = node.arguments?.[0];
          if (first?.type === "Literal" && typeof first.value === "string") {
            context.report({ node, message: "String-keyed .column('...', '...') is forbidden. Use typed FieldHandle with read()/write()." });
          }
        }
      },
    };
  },
};

function isTagsAddCallee(callee: AstNode): boolean {
  if (callee.type !== "MemberExpression" || callee.computed === true || callee.property?.type !== "Identifier") return false;
  if (callee.property.name === "addTag") return true;
  if (callee.property.name !== "add") return false;
  const obj = callee.object;
  if (obj?.type === "Identifier" && obj.name === "tags") return true;
  return obj?.type === "MemberExpression" && obj.computed !== true && obj.property?.type === "Identifier" && obj.property.name === "tags";
}

export const noDiscardedLease: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow discarding TagLease returned by addTag/tags.add/w.tags.add without void or binding." } },
  create(context): RuleVisitor {
    return {
      ExpressionStatement(node): void {
        const expr = node.expression;
        if (expr?.type === "CallExpression" && expr.callee && isTagsAddCallee(expr.callee)) {
          context.report({ node, message: "Discarded TagLease from addTag/tags.add. Bind the lease or prefix with 'void' if permanent." });
        }
      },
    };
  },
};

function isInsideFunctionScope(node: AstNode): boolean {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (cur.type === "FunctionDeclaration" || cur.type === "FunctionExpression" || cur.type === "ArrowFunctionExpression") {
      return true;
    }
  }
  return false;
}

export const systemTopLevel: LintRule = {
  meta: { type: "problem", docs: { description: "Require System.define() declarations at module top-level (zero closure state)." } },
  create(context): RuleVisitor {
    return {
      CallExpression(node): void {
        if (isCallTo(node, "System", "define") && isInsideFunctionScope(node)) {
          context.report({ node, message: "System.define() must be declared at module top-level without hidden closure state." });
        }
      },
    };
  },
};

function isTrivialReturnExpr(expr: AstNode, params: ReadonlyArray<AstNode>): boolean {
  if (expr.type !== "NewExpression") return false;
  const args = expr.arguments ?? [];
  if (args.length !== params.length) return false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    const p = params[i];
    if (a?.type !== "Identifier" || p?.type !== "Identifier" || a.name !== p.name) return false;
  }
  return true;
}

export const noTrivialWrapper: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow 1-line wrapper functions that only forward arguments directly to `new X(...)`." } },
  create(context): RuleVisitor {
    return {
      FunctionDeclaration(node): void {
        const body = node.body;
        if (!isAstNode(body) || body.type !== "BlockStatement") return;
        const stmts = body.body;
        if (!Array.isArray(stmts) || stmts.length !== 1) return;
        const stmt: unknown = stmts[0];
        if (isAstNode(stmt) && stmt.type === "ReturnStatement" && stmt.argument && isTrivialReturnExpr(stmt.argument, node.params ?? [])) {
          context.report({ node, message: "Trivial 1-line constructor wrapper is forbidden. Instantiate directly." });
        }
      },
    };
  },
};

function isInlineSystemRun(node: AstNode): boolean {
  const p = node.parent;
  if (p?.type !== "Property" || p.key?.type !== "Identifier" || p.key.name !== "run") return false;
  const call = p.parent?.parent;
  return call?.type === "CallExpression" && isCallTo(call, "System", "define");
}

function extractRunIdent(node: AstNode): string | undefined {
  if (node.type !== "CallExpression" || !isCallTo(node, "System", "define")) return undefined;
  const arg = node.arguments?.[0];
  if (arg?.type !== "ObjectExpression") return undefined;
  for (const prop of arg.properties ?? []) {
    if (prop.type === "Property" && prop.key?.type === "Identifier" && prop.key.name === "run") {
      if (isAstNode(prop.value) && prop.value.type === "Identifier" && typeof prop.value.name === "string") {
        return prop.value.name;
      }
    }
  }
  return undefined;
}

function walkAst(node: unknown, seen: WeakSet<object>, onNode: (n: AstNode) => void): void {
  if (!isAstNode(node) || seen.has(node)) return;
  seen.add(node);
  onNode(node);
  for (const [key, val] of Object.entries(node)) {
    if (key === "parent") continue;
    if (Array.isArray(val)) {
      for (const item of val) walkAst(item, seen, onNode);
    } else {
      walkAst(val, seen, onNode);
    }
  }
}

function collectReferencedRunNames(program: AstNode): Set<string> {
  const names = new Set<string>();
  walkAst(program, new WeakSet<object>(), (node) => {
    const id = extractRunIdent(node);
    if (id !== undefined) names.add(id);
  });
  return names;
}

function boundFnName(node: AstNode): string | undefined {
  if (node.type === "FunctionDeclaration" && node.id?.type === "Identifier") return node.id.name;
  const p = node.parent;
  if (p?.type === "VariableDeclarator" && p.id?.type === "Identifier") return p.id.name;
  return undefined;
}

const ALLOC_ARRAY_METHODS = new Set(["map", "filter", "slice", "concat", "flatMap"]);
const ALLOC_STATIC_CALLS = new Set(["Array.from", "Object.keys", "Object.values", "Object.entries"]);

export const noAllocInSystem: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow heap allocations inside System.define run() (inline or referenced function)." } },
  create(context): RuleVisitor {
    let runNames = new Set<string>();
    let depth = 0;
    const isTarget = (node: AstNode): boolean => {
      if (isInlineSystemRun(node)) return true;
      const name = boundFnName(node);
      return name !== undefined && runNames.has(name);
    };
    const enter = (node: AstNode): void => { if (isTarget(node)) depth += 1; };
    const exit = (node: AstNode): void => { if (isTarget(node) && depth > 0) depth -= 1; };

    return {
      Program(node): void { runNames = collectReferencedRunNames(node); },
      FunctionDeclaration: enter, "FunctionDeclaration:exit": exit,
      FunctionExpression: enter, "FunctionExpression:exit": exit,
      ArrowFunctionExpression: enter, "ArrowFunctionExpression:exit": exit,
      NewExpression(node): void { if (depth > 0) context.report({ node, message: "Heap allocation 'new ...' is forbidden inside System.define run()." }); },
      ArrayExpression(node): void { if (depth > 0) context.report({ node, message: "Array literal allocation is forbidden inside System.define run()." }); },
      ObjectExpression(node): void { if (depth > 0) context.report({ node, message: "Object literal allocation is forbidden inside System.define run()." }); },
      SpreadElement(node): void { if (depth > 0) context.report({ node, message: "Spread allocation is forbidden inside System.define run()." }); },
      CallExpression(node): void {
        if (depth <= 0) return;
        const c = node.callee;
        if (c?.type !== "MemberExpression" || c.computed === true || c.property?.type !== "Identifier") return;
        const prop = c.property.name ?? "";
        if (ALLOC_ARRAY_METHODS.has(prop)) {
          context.report({ node, message: `Allocating method '.${prop}()' is forbidden inside System.define run().` });
        } else if (c.object?.type === "Identifier" && ALLOC_STATIC_CALLS.has(`${c.object.name ?? ""}.${prop}`)) {
          context.report({ node, message: `Allocating call '${c.object.name ?? ""}.${prop}()' is forbidden inside System.define run().` });
        }
      },
    };
  },
};

const PROTOCOL_DISCRIMINANTS = new Set(["kind", "phase", "phaseAt", "shape", "trigger", "triggerAt", "_tag", "type"]);

function isProtocolDiscriminantExpr(node: AstNode | undefined): boolean {
  if (!node) return false;
  if (node.type === "UnaryExpression" && node.operator === "typeof") return true;
  if (node.type === "MemberExpression" && node.computed !== true && node.property?.type === "Identifier") {
    return PROTOCOL_DISCRIMINANTS.has(node.property.name ?? "");
  }
  if (node.type === "CallExpression" && node.callee?.type === "MemberExpression" && node.callee.property?.type === "Identifier") {
    return PROTOCOL_DISCRIMINANTS.has(node.callee.property.name ?? "");
  }
  return false;
}

export const noContentIdInSystem: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow hardcoded string content ID comparisons/switches inside System.define run()." } },
  create(context): RuleVisitor {
    let runNames = new Set<string>();
    let depth = 0;
    const isTarget = (node: AstNode): boolean => {
      if (isInlineSystemRun(node)) return true;
      const name = boundFnName(node);
      return name !== undefined && runNames.has(name);
    };
    const enter = (node: AstNode): void => { if (isTarget(node)) depth += 1; };
    const exit = (node: AstNode): void => { if (isTarget(node) && depth > 0) depth -= 1; };

    return {
      Program(node): void { runNames = collectReferencedRunNames(node); },
      FunctionDeclaration: enter, "FunctionDeclaration:exit": exit,
      FunctionExpression: enter, "FunctionExpression:exit": exit,
      ArrowFunctionExpression: enter, "ArrowFunctionExpression:exit": exit,
      BinaryExpression(node): void {
        if (depth <= 0 || (node.operator !== "===" && node.operator !== "!==")) return;
        const leftStr = node.left?.type === "Literal" && typeof node.left.value === "string";
        const rightStr = node.right?.type === "Literal" && typeof node.right.value === "string";
        if (!leftStr && !rightStr) return;
        const other = leftStr ? node.right : node.left;
        if (isProtocolDiscriminantExpr(other)) return;
        context.report({ node, message: "Hardcoded content ID string comparison is forbidden inside System.define run(). Drive behavior via data." });
      },
      SwitchCase(node): void {
        if (depth <= 0 || node.test?.type !== "Literal" || typeof node.test.value !== "string") return;
        const sw = node.parent;
        if (sw?.type === "SwitchStatement" && isProtocolDiscriminantExpr(sw.discriminant)) return;
        context.report({ node, message: "Hardcoded content ID string switch case is forbidden inside System.define run(). Drive behavior via data." });
      },
    };
  },
};
