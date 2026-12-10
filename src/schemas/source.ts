import { parse } from '@babel/parser';

// Reads the Zod source of a definition's or program's input and output
// straight from its file, so the model sees exactly what the developer wrote,
// ranges and descriptions included, rather than JSON Schema. A real parser,
// not string matching: schemas often live in variables, span lines, or use
// helper schemas declared above them.
//
// When a schema can't be shown on its own, because it uses something imported
// or something that isn't a plain `const`, extraction gives up for that schema
// and the caller falls back to printing it from JSON Schema.

/** One schema's source: the helper constants it uses, in file order, and its own expression. */
export type SchemaText = { helpers: string[]; expression: string };

/** Zod source for each side, when it could be read. */
export type SchemaSource = { input?: SchemaText; output?: SchemaText };

type Node = { type: string; start?: number | null; end?: number | null; [key: string]: any };

/** Identifiers a schema may use without being declared in the file. */
const KNOWN = new Set(['z', 'undefined', 'NaN', 'Infinity', 'Math', 'Number', 'String', 'Boolean', 'Object', 'Array', 'JSON', 'RegExp']);

/** Factories whose first argument holds a definition's schemas. */
const FACTORIES = new Set(['request', 'stream', 'subscribe', 'event']);

const parseModule = (code: string) =>
  parse(code, { sourceType: 'module', plugins: ['typescript', 'jsx'], errorRecovery: true }).program as unknown as Node;

/** `X as T`, `X satisfies T`, `X!` and `(X)` are X, for following names. */
const unwrap = (node: Node): Node =>
  ['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'ParenthesizedExpression'].includes(node.type)
    ? unwrap(node.expression)
    : node;

/** The file's top-level `const` declarations, by name, and the names it imports. */
function topLevel(program: Node) {
  const consts = new Map<string, { declaration: Node; init: Node }>();
  /** Local names of imports, to the names they were exported as. */
  const imported = new Map<string, string>();
  for (const statement of program.body as Node[]) {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (declaration?.type === 'VariableDeclaration' && declaration.kind === 'const') {
      for (const d of declaration.declarations as Node[]) {
        if (d.id.type === 'Identifier' && d.init) consts.set(d.id.name, { declaration: statement, init: d.init });
      }
    } else if (statement.type === 'ImportDeclaration') {
      for (const s of statement.specifiers as Node[]) {
        imported.set(s.local.name, s.type === 'ImportSpecifier' ? (s.imported.name ?? s.imported.value) : s.local.name);
      }
    }
  }
  return { consts, imported };
}

/**
 * The names an expression uses but doesn't bind itself. Function parameters
 * (as in `.refine((v) => v > 0)`) are bound; property names aren't uses.
 */
function freeNames(node: Node, bound: ReadonlySet<string> = new Set(), out = new Set<string>()): Set<string> {
  if (!node || typeof node !== 'object') return out;
  if (node.type === 'Identifier') {
    if (!bound.has(node.name)) out.add(node.name);
    return out;
  }
  let inner = bound;
  if (/Function|ArrowFunction/.test(node.type)) {
    inner = new Set(bound);
    for (const param of node.params ?? []) for (const name of freeNames(param)) (inner as Set<string>).add(name);
  }
  for (const [key, value] of Object.entries(node)) {
    if (['loc', 'start', 'end', 'extra', 'typeAnnotation', 'typeParameters', 'typeArguments', 'leadingComments', 'trailingComments', 'innerComments'].includes(key)) continue;
    if (key === 'property' && (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') && !node.computed) continue;
    if (key === 'key' && /Property|Method/.test(node.type) && !node.computed) continue;
    if (key === 'params' && inner !== bound) continue;
    if (Array.isArray(value)) value.forEach((v) => freeNames(v, inner, out));
    else if (value && typeof value === 'object' && typeof value.type === 'string') freeNames(value, inner, out);
  }
  return out;
}

/** Removes the indentation the text had in its file, keeping its own. */
function dedent(text: string, column: number): string {
  const lines = text.split('\n');
  return [lines[0], ...lines.slice(1).map((line) => (line.slice(0, column).trim() === '' ? line.slice(column) : line))].join('\n');
}

const indentAt = (code: string, offset: number) => {
  const lineStart = code.lastIndexOf('\n', offset - 1) + 1;
  return /^[ \t]*/.exec(code.slice(lineStart))![0].length;
};

/**
 * The source of one schema expression, with any helper constants it uses
 * declared above it. Undefined if it uses something that can't be shown.
 */
function schemaText(code: string, program: Node, expression: Node): SchemaText | undefined {
  const { consts } = topLevel(program);
  let target = unwrap(expression);
  // `input: Input` shows Input's own definition.
  const seen = new Set<string>();
  while (target.type === 'Identifier' && consts.has(target.name) && !seen.has(target.name)) {
    seen.add(target.name);
    target = unwrap(consts.get(target.name)!.init);
  }
  if (target.type === 'Identifier') return undefined;

  // Helpers it uses, and the helpers they use, in file order.
  const helpers = new Map<string, Node>();
  const pending = [...freeNames(target)];
  while (pending.length) {
    const name = pending.pop()!;
    if (helpers.has(name)) continue;
    const found = consts.get(name);
    // Imported names other than z, and anything declared some other way, can't be shown.
    if (!found) {
      if (KNOWN.has(name)) continue;
      return undefined;
    }
    helpers.set(name, found.declaration);
    pending.push(...freeNames(found.init));
  }

  const slice = (node: Node) => dedent(code.slice(node.start!, node.end!), indentAt(code, node.start!));
  const declarations = [...new Set(helpers.values())]
    .sort((a, b) => a.start! - b.start!)
    .map((d) => slice(d).replace(/^export\s+/, ''));
  return { helpers: declarations, expression: slice(target) };
}

/** The object literal passed to `export default request({...})`, following a name if need be. */
function definitionObject(program: Node): Node | undefined {
  const { consts, imported } = topLevel(program);
  const exported = (program.body as Node[]).find((s) => s.type === 'ExportDefaultDeclaration')?.declaration as Node | undefined;
  let node = exported && unwrap(exported);
  if (node?.type === 'Identifier') node = consts.get(node.name)?.init && unwrap(consts.get(node.name)!.init);
  if (node?.type !== 'CallExpression') return undefined;
  const callee = unwrap(node.callee);
  const name = callee.type === 'Identifier' ? (imported.get(callee.name) ?? callee.name) : callee.type === 'MemberExpression' ? callee.property?.name : undefined;
  if (!FACTORIES.has(name)) return undefined;
  const [first] = node.arguments as Node[];
  return first && unwrap(first).type === 'ObjectExpression' ? unwrap(first) : undefined;
}

/** Reads `input` and `output` from a definition file: `export default request({ input: ..., output: ... })`. */
export function definitionSchemas(code: string): SchemaSource {
  try {
    const program = parseModule(code);
    const object = definitionObject(program);
    if (!object) return {};
    const out: SchemaSource = {};
    for (const property of object.properties as Node[]) {
      if (property.type !== 'ObjectProperty' || property.computed) continue;
      const key = property.key.type === 'Identifier' ? property.key.name : property.key.value;
      if (key !== 'input' && key !== 'output') continue;
      const text = schemaText(code, program, property.value);
      if (text !== undefined) out[key as 'input' | 'output'] = text;
    }
    return out;
  } catch {
    return {};
  }
}

/** Reads `export const input = ...` and `export const output = ...` from a program's source. */
export function programSchemas(code: string): SchemaSource {
  try {
    const program = parseModule(code);
    const { consts } = topLevel(program);
    const out: SchemaSource = {};
    for (const key of ['input', 'output'] as const) {
      const found = consts.get(key);
      if (!found) continue;
      const text = schemaText(code, program, found.init);
      if (text !== undefined) out[key] = text;
    }
    return out;
  } catch {
    return {};
  }
}
