// Shared AST helpers and architectural @kairos/oxlint rules (scoped via oxlint.config.ts overrides).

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
  readonly declaration?: AstNode | null;
  readonly body?: AstNode | ReadonlyArray<AstNode>;
  readonly expression?: AstNode;
  readonly argument?: AstNode;
  readonly test?: AstNode | null;
  readonly discriminant?: AstNode;
  readonly typeAnnotation?: AstNode;
  readonly typeName?: AstNode;
  readonly typeArguments?: AstNode;
  readonly typeParameters?: AstNode;
  readonly types?: ReadonlyArray<AstNode>;
  readonly extends?: ReadonlyArray<AstNode>;
  readonly params?: ReadonlyArray<AstNode>;
  readonly arguments?: ReadonlyArray<AstNode>;
  readonly properties?: ReadonlyArray<AstNode>;
  readonly expressions?: ReadonlyArray<AstNode>;
  readonly quasis?: ReadonlyArray<AstNode>;
  readonly specifiers?: ReadonlyArray<AstNode>;
  readonly imported?: AstNode;
  readonly local?: AstNode;
  readonly returnType?: AstNode;
  readonly constraint?: AstNode;
  readonly elements?: ReadonlyArray<AstNode | null>;
  readonly consequent?: AstNode;
  readonly alternate?: AstNode;
  readonly exprName?: AstNode;
  readonly parent?: AstNode | null;
}

export interface ScopeDefinition {
  readonly type: string;
  readonly name: AstNode;
  readonly node: AstNode;
  readonly parent: AstNode | null;
}

export interface ScopeVariable {
  readonly name: string;
  readonly defs: ReadonlyArray<ScopeDefinition>;
}

export interface ScopeLike {
  readonly upper: ScopeLike | null;
  readonly set: ReadonlyMap<string, ScopeVariable>;
}

export interface RuleSourceCode {
  getScope?(node: AstNode): ScopeLike | undefined;
}

export interface RuleContext {
  readonly filename: string;
  readonly sourceCode?: RuleSourceCode;
  report(descriptor: { readonly node: AstNode; readonly message: string }): void;
}

export type RuleVisitor = Record<string, (node: AstNode) => void>;

export interface LintRule {
  readonly meta: { readonly type: "problem"; readonly docs: { readonly description: string } };
  create(context: RuleContext): RuleVisitor;
}

export const GLOBAL_ROOTS = new Set<string>(["globalThis", "self", "window"]);

const WRAPPER_TYPES = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "ParenthesizedExpression",
  "ChainExpression",
]);

export function isAstNode(v: unknown): v is AstNode {
  return typeof v === "object" && v !== null && "type" in v;
}

export function unwrapExpr(node: AstNode | null | undefined): AstNode | undefined {
  return node && WRAPPER_TYPES.has(node.type) ? unwrapExpr(node.expression) : (node ?? undefined);
}

export function unwrapParent(node: AstNode): AstNode {
  const { parent } = node;
  return parent && WRAPPER_TYPES.has(parent.type) && parent.expression === node ? unwrapParent(parent) : node;
}

export function templateText(node: AstNode): string | undefined {
  const val = node.value;
  if (typeof val !== "object" || val === null) return undefined;
  if ("cooked" in val && typeof val.cooked === "string") return val.cooked;
  if ("raw" in val && typeof val.raw === "string") return val.raw;
  return undefined;
}

export function staticString(node: AstNode | null | undefined): string | undefined {
  const n = unwrapExpr(node);
  if (!n) return undefined;
  if (n.type === "Literal" && typeof n.value === "string") return n.value;
  if (n.type === "TemplateLiteral" && (n.expressions?.length ?? 0) === 0 && n.quasis?.length === 1) {
    const quasi = n.quasis[0];
    return quasi ? templateText(quasi) : undefined;
  }
  return undefined;
}

export function propName(node: AstNode | undefined, computed: boolean | undefined): string | undefined {
  if (!node) return undefined;
  if (computed !== true && node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (computed === true) return staticString(node);
  return undefined;
}

export function unwrapGlobal(node: AstNode | null | undefined): string | undefined {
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

export function memberPath(node: AstNode | null | undefined): string | undefined {
  const n = unwrapExpr(node);
  if (!n || n.type !== "MemberExpression") return undefined;
  const obj = unwrapGlobal(n.object);
  const prop = propName(n.property, n.computed);
  return obj !== undefined && prop !== undefined ? `${obj}.${prop}` : undefined;
}

function isInsideFn(node: AstNode): boolean {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (cur.type === "FunctionDeclaration" || cur.type === "FunctionExpression" || cur.type === "ArrowFunctionExpression") {
      return true;
    }
  }
  return false;
}

export function isDefineSystemCall(node: AstNode): boolean {
  const c = unwrapExpr(node.callee);
  return (c?.type === "Identifier" && c.name === "defineSystem") || memberPath(c) === "System.define";
}

export function isDefineRoutineCall(node: AstNode): boolean {
  const c = unwrapExpr(node.callee);
  return c?.type === "Identifier" && c.name === "defineRoutine";
}

export const noStringColumn: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow string-keyed .column('comp', 'field') lookups; use typed FieldHandle." } },
  create(context): RuleVisitor {
    return {
      CallExpression(node): void {
        const c = unwrapExpr(node.callee);
        if (c?.type === "MemberExpression" && propName(c.property, c.computed) === "column" && staticString(node.arguments?.[0]) !== undefined) {
          context.report({ node, message: "String-keyed .column('...', '...') is forbidden. Use typed FieldHandle with read()/write()." });
        }
      },
    };
  },
};

function isAddTagCallee(rawCallee: AstNode | undefined): boolean {
  const callee = unwrapExpr(rawCallee);
  if (callee?.type !== "MemberExpression" || propName(callee.property, callee.computed) !== "addTag") return false;
  const owner = unwrapExpr(callee.object);
  return owner?.type !== "MemberExpression" || propName(owner.property, owner.computed) !== "commands";
}

export const noDiscardedLease: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow discarding TagLease returned by addTag without void or binding." } },
  create(context): RuleVisitor {
    return {
      ExpressionStatement(node): void {
        const expr = unwrapExpr(node.expression);
        if (expr?.type === "CallExpression" && isAddTagCallee(expr.callee)) {
          context.report({ node, message: "Discarded TagLease from addTag. Bind the lease or prefix with 'void' if permanent." });
        }
      },
    };
  },
};

export const systemTopLevel: LintRule = {
  meta: { type: "problem", docs: { description: "Require defineSystem() and defineRoutine() declarations at module top-level (zero closure state)." } },
  create(context): RuleVisitor {
    return {
      CallExpression(node): void {
        if ((isDefineSystemCall(node) || isDefineRoutineCall(node)) && isInsideFn(node)) {
          context.report({ node, message: "defineSystem() / defineRoutine() must be declared at module top-level without hidden closure state." });
        }
      },
    };
  },
};

function isTrivialReturnExpr(rawExpr: AstNode, params: ReadonlyArray<AstNode>): boolean {
  const expr = unwrapExpr(rawExpr);
  if (expr?.type !== "NewExpression") return false;
  const args = expr.arguments ?? [];
  if (args.length !== params.length) return false;
  for (let i = 0; i < args.length; i += 1) {
    const a = unwrapExpr(args[i]);
    const p = params[i];
    if (a?.type !== "Identifier" || p?.type !== "Identifier" || a.name !== p.name) return false;
  }
  return true;
}

function soleResult(node: AstNode): AstNode | undefined {
  const body = node.body;
  if (!isAstNode(body)) return undefined;
  if (body.type !== "BlockStatement") return body;
  const stmts = body.body;
  const stmt: unknown = Array.isArray(stmts) && stmts.length === 1 ? stmts[0] : undefined;
  return isAstNode(stmt) && stmt.type === "ReturnStatement" ? stmt.argument : undefined;
}

export const noTrivialWrapper: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow 1-line wrapper functions that only forward arguments directly to `new X(...)`." } },
  create(context): RuleVisitor {
    const check = (node: AstNode): void => {
      const result = soleResult(node);
      if (boundFnName(node) !== undefined && result !== undefined && isTrivialReturnExpr(result, node.params ?? [])) {
        context.report({ node, message: "Trivial 1-line constructor wrapper is forbidden. Instantiate directly." });
      }
    };
    return { FunctionDeclaration: check, FunctionExpression: check, ArrowFunctionExpression: check };
  },
};

export function isInlineSystemRun(node: AstNode): boolean {
  const wrapped = unwrapParent(node);
  const prop = wrapped.parent;
  if (prop?.type !== "Property" || prop.value !== wrapped || propName(prop.key, prop.computed) !== "run") return false;
  if (prop.parent?.type !== "ObjectExpression") return false;
  const obj = unwrapParent(prop.parent);
  const call = obj.parent;
  return call?.type === "CallExpression" && call.arguments?.[0] === obj && isDefineSystemCall(call);
}

export function isInlineRoutineCallback(node: AstNode): boolean {
  const wrapped = unwrapParent(node);
  const call = wrapped.parent;
  return call?.type === "CallExpression" && call.arguments?.[1] === wrapped && isDefineRoutineCall(call);
}

function identName(node: AstNode | undefined): string | undefined {
  const u = unwrapExpr(node);
  return u?.type === "Identifier" && typeof u.name === "string" ? u.name : undefined;
}

function extractRunIdent(node: AstNode): string | undefined {
  if (node.type !== "CallExpression") return undefined;
  if (isDefineRoutineCall(node)) return identName(node.arguments?.[1]);
  if (!isDefineSystemCall(node)) return undefined;
  const arg = unwrapExpr(node.arguments?.[0]);
  if (arg?.type !== "ObjectExpression") return undefined;
  for (const prop of arg.properties ?? []) {
    if (prop.type === "Property" && propName(prop.key, prop.computed) === "run") {
      return identName(isAstNode(prop.value) ? prop.value : undefined);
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
  const wrapped = unwrapParent(node);
  const p = wrapped.parent;
  if (p?.type === "VariableDeclarator" && p.init === wrapped && p.id?.type === "Identifier") return p.id.name;
  return undefined;
}

function firstParamName(node: AstNode): string | undefined {
  const p0 = node.params?.[0];
  if (!p0) return undefined;
  const target = p0.type === "AssignmentPattern" ? p0.left : p0;
  return target?.type === "Identifier" && typeof target.name === "string" ? target.name : undefined;
}

interface RunTracker {
  readonly visitors: RuleVisitor;
  readonly inRun: () => boolean;
  readonly viewParam: () => string | undefined;
}

function typeRefName(node: AstNode | undefined): string | undefined {
  if (node?.type !== "TSTypeReference") return undefined;
  const tn = node.typeName;
  return tn?.type === "Identifier" ? tn.name : tn?.type === "TSQualifiedName" ? tn.right?.name : undefined;
}

const VIEW_WRAPPER_TYPES = new Set(["Pick", "Omit", "Readonly"]);

function isSystemViewTypeNode(node: AstNode | undefined, aliases: ReadonlySet<string>): boolean {
  if (!node) return false;
  if (node.type === "TSIntersectionType") {
    return (node.types ?? []).some((t) => isSystemViewTypeNode(t, aliases));
  }
  const name = typeRefName(node);
  if (name === undefined) return false;
  if (name === "SystemView" || name === "ViewFor" || aliases.has(name)) return true;
  if (!VIEW_WRAPPER_TYPES.has(name)) return false;
  const firstArg = node.typeArguments?.params?.[0] ?? node.typeParameters?.params?.[0];
  return isSystemViewTypeNode(isAstNode(firstArg) ? firstArg : undefined, aliases);
}

function collectSystemViewAliases(program: AstNode): Set<string> {
  const aliases = new Set<string>();
  const decls: Array<{ readonly name: string; readonly ann: AstNode }> = [];
  walkAst(program, new WeakSet<object>(), (node) => {
    if (node.type === "TSTypeAliasDeclaration" && node.id?.type === "Identifier" && typeof node.id.name === "string" && isAstNode(node.typeAnnotation)) {
      decls.push({ name: node.id.name, ann: node.typeAnnotation });
    }
    if (node.type === "TSInterfaceDeclaration" && node.id?.type === "Identifier" && typeof node.id.name === "string") {
      for (const h of node.extends ?? []) {
        if (isAstNode(h.expression)) decls.push({ name: node.id.name, ann: { type: "TSTypeReference", typeName: h.expression, ...(h.typeArguments === undefined ? {} : { typeArguments: h.typeArguments }) } });
      }
    }
  });
  for (let pass = 0; pass < 4; pass += 1) {
    for (const d of decls) {
      if (isSystemViewTypeNode(d.ann, aliases)) aliases.add(d.name);
    }
  }
  return aliases;
}

function isSystemViewParam(param: AstNode, aliases: ReadonlySet<string>): string | undefined {
  const target = param.type === "AssignmentPattern" ? param.left : param;
  if (target?.type !== "Identifier" || typeof target.name !== "string") return undefined;
  const ann = target.typeAnnotation?.typeAnnotation;
  return isSystemViewTypeNode(ann, aliases) ? target.name : undefined;
}

function findSystemViewParam(node: AstNode, aliases: ReadonlySet<string>): string | undefined {
  for (const p of node.params ?? []) {
    const found = isSystemViewParam(p, aliases);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function createSystemRunTracker(onNestedFn?: (node: AstNode) => void, trackAllFns = false): RunTracker {
  const runNames = new Set<string>();
  const viewAliases = new Set<string>();
  const active: Array<{ readonly node: AstNode; readonly param: string | undefined }> = [];
  const matchTarget = (node: AstNode): { readonly matched: boolean; readonly param: string | undefined } => {
    if (isInlineSystemRun(node) || isInlineRoutineCallback(node)) return { matched: true, param: firstParamName(node) };
    const name = boundFnName(node);
    if (name !== undefined && runNames.has(name)) return { matched: true, param: firstParamName(node) };
    const viewP = findSystemViewParam(node, viewAliases);
    if (viewP !== undefined) return { matched: true, param: viewP };
    return trackAllFns ? { matched: true, param: firstParamName(node) } : { matched: false, param: undefined };
  };
  const enter = (node: AstNode): void => {
    if (active.length > 0) {
      onNestedFn?.(node);
      return;
    }
    const { matched, param } = matchTarget(node);
    if (matched) active.push({ node, param });
  };
  const exit = (node: AstNode): void => {
    if (active[active.length - 1]?.node === node) active.pop();
  };
  return {
    visitors: {
      Program(node): void {
        runNames.clear();
        viewAliases.clear();
        for (const name of collectReferencedRunNames(node)) runNames.add(name);
        for (const alias of collectSystemViewAliases(node)) viewAliases.add(alias);
      },
      FunctionDeclaration: enter, "FunctionDeclaration:exit": exit,
      FunctionExpression: enter, "FunctionExpression:exit": exit,
      ArrowFunctionExpression: enter, "ArrowFunctionExpression:exit": exit,
    },
    inRun: () => active.length > 0,
    viewParam: () => active[active.length - 1]?.param,
  };
}

function isViewMemberChain(node: AstNode | undefined, viewParam: string): boolean {
  const member = unwrapExpr(node);
  if (member?.type !== "MemberExpression") return false;
  const object = unwrapExpr(member.object);
  return (object?.type === "Identifier" && object.name === viewParam) || isViewMemberChain(object, viewParam);
}

function isAllowedViewArgObject(node: AstNode, viewParam: string | undefined): boolean {
  if (viewParam === undefined) return false;
  const outer = unwrapParent(node);
  const p = outer.parent;
  if (p?.type === "ConditionalExpression") return isAllowedViewArgObject(p, viewParam);
  if (p?.type === "Property" && p.value === outer && p.parent?.type === "ObjectExpression") {
    return isAllowedViewArgObject(p.parent, viewParam);
  }
  return p?.type === "CallExpression" && (p.arguments?.includes(outer) ?? false) && isViewMemberChain(p.callee, viewParam);
}

const ALLOC_ARRAY_METHODS = new Set(["map", "filter", "slice", "concat", "flat", "flatMap", "split", "toSorted", "toReversed", "toSpliced"]);
const ALLOC_STATIC_CALLS = new Set(["Array.from", "Object.keys", "Object.values", "Object.entries"]);

export const noAllocInSystem: LintRule = {
  meta: {
    type: "problem",
    docs: { description: "Disallow heap allocations inside defineSystem run() / defineRoutine() except direct object literal args to view.* calls." },
  },
  create(context): RuleVisitor {
    const tracker = createSystemRunTracker((node) => {
      context.report({ node, message: "Closure allocation is forbidden inside defineSystem / defineRoutine hot path." });
    });

    return {
      ...tracker.visitors,
      NewExpression(node): void {
        if (tracker.inRun()) context.report({ node, message: "Heap allocation 'new ...' is forbidden inside defineSystem / defineRoutine hot path." });
      },
      ArrayExpression(node): void {
        if (tracker.inRun()) context.report({ node, message: "Array literal allocation is forbidden inside defineSystem / defineRoutine hot path. Hoist to module top-level with lit([...])." });
      },
      ObjectExpression(node): void {
        if (tracker.inRun() && !isAllowedViewArgObject(node, tracker.viewParam())) {
          context.report({ node, message: "Object literal allocation is forbidden inside defineSystem / defineRoutine hot path except as a direct view.* argument. Hoist to module top-level with lit({...})." });
        }
      },
      SpreadElement(node): void {
        if (tracker.inRun()) context.report({ node, message: "Spread allocation is forbidden inside defineSystem / defineRoutine hot path." });
      },
      CallExpression(node): void {
        if (!tracker.inRun()) return;
        const c = unwrapExpr(node.callee);
        if (unwrapGlobal(c) === "Array") context.report({ node, message: "Heap allocation 'Array(...)' is forbidden inside defineSystem / defineRoutine hot path." });
        if (c?.type !== "MemberExpression") return;
        const prop = propName(c.property, c.computed);
        if (prop === undefined) return;
        if (ALLOC_ARRAY_METHODS.has(prop)) {
          context.report({ node, message: `Allocating method '.${prop}()' is forbidden inside defineSystem / defineRoutine hot path.` });
          return;
        }
        const obj = unwrapGlobal(c.object);
        if (obj !== undefined && ALLOC_STATIC_CALLS.has(`${obj}.${prop}`)) {
          context.report({ node, message: `Allocating call '${obj}.${prop}()' is forbidden inside defineSystem / defineRoutine hot path.` });
        }
      },
    };
  },
};

const PROTOCOL_DISCRIMINANTS = new Set(["kind", "phase", "phaseAt", "shape", "trigger", "_tag", "type", "op", "accessKind"]);
const EQUALITY_OPS = new Set(["===", "!==", "==", "!="]);
const PLUGIN_FILE_RE = /(?:^|[\\/])src[\\/]plugins[\\/]/u;

function isProtocolDiscriminantExpr(rawNode: AstNode | null | undefined): boolean {
  const node = unwrapExpr(rawNode);
  if (!node) return false;
  if (node.type === "UnaryExpression" && node.operator === "typeof") return true;
  if (node.type === "MemberExpression") {
    const prop = propName(node.property, node.computed);
    return prop !== undefined && PROTOCOL_DISCRIMINANTS.has(prop);
  }
  if (node.type === "CallExpression") {
    const callee = unwrapExpr(node.callee);
    if (callee?.type === "MemberExpression") {
      const prop = propName(callee.property, callee.computed);
      return prop !== undefined && PROTOCOL_DISCRIMINANTS.has(prop);
    }
  }
  return false;
}

export const noContentIdInSystem: LintRule = {
  meta: { type: "problem", docs: { description: "Disallow hardcoded string content ID comparisons/switches inside systems, routines, and helper functions in src/plugins/**." } },
  create(context): RuleVisitor {
    const trackAllFns = PLUGIN_FILE_RE.test(context.filename);
    const tracker = createSystemRunTracker(undefined, trackAllFns);
    const discriminants = new Set<string>();
    const isDiscriminant = (raw: AstNode | undefined): boolean => {
      const node = unwrapExpr(raw);
      return isProtocolDiscriminantExpr(node) || (node?.type === "Identifier" && node.name !== undefined && discriminants.has(node.name));
    };

    return {
      ...tracker.visitors,
      VariableDeclarator(node): void {
        if (!tracker.inRun() || node.id?.type !== "Identifier" || node.id.name === undefined) return;
        if (isProtocolDiscriminantExpr(node.init)) discriminants.add(node.id.name);
        else discriminants.delete(node.id.name);
      },
      BinaryExpression(node): void {
        if (!tracker.inRun() || node.operator === undefined || !EQUALITY_OPS.has(node.operator)) return;
        const leftStr = staticString(node.left) !== undefined;
        const rightStr = staticString(node.right) !== undefined;
        if (!leftStr && !rightStr) return;
        const other = leftStr ? node.right : node.left;
        if (isDiscriminant(other)) return;
        context.report({ node, message: "Hardcoded content ID string comparison is forbidden inside systems/plugins. Drive behavior via data." });
      },
      SwitchCase(node): void {
        if (!tracker.inRun() || staticString(node.test) === undefined) return;
        const sw = node.parent;
        if (sw?.type === "SwitchStatement" && isDiscriminant(sw.discriminant)) return;
        context.report({ node, message: "Hardcoded content ID string switch case is forbidden inside systems/plugins. Drive behavior via data." });
      },
    };
  },
};
