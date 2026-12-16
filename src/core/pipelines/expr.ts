/**
 * The small expression and template language used inside workflow definitions (`<id>/pipeline.yaml`
 * and prompts/*.md). It exists so a workflow can say "run this stage when the plan needs it", "build this
 * deliverable from that stage's output" or "fill this prompt" without any TypeScript.
 *
 * Expressions (`when`, `until`, routing features, ...) are written bare:
 *     plan.stages.ciso_audit && request.isHighImpact
 * Templates (prompts, `vars`, `output`, results, ...) embed expressions in `{{ }}`:
 *     Title: {{ request.title }}
 *
 * Expression grammar, loosest to tightest binding:
 *     a | filter(args)    cond ? a : b    a ?? b    a || b    a && b
 *     == != === !== =~    < <= > >=       + -       * /       ! -
 *     path.to[0].value    path[*].field   fn(args)  [list]    'text'  1  true  null
 *
 * Reading a missing property yields `undefined` and never throws; `.length` of a missing value is 0. Only an
 * unknown top-level name throws, so a typo in a definition fails loudly instead of silently rendering empty.
 * `a =~ 'pattern'` is a case-insensitive regular-expression test; when `a` is a list, any element matching counts.
 * Templates also support `{{#if expr}}...{{else}}...{{/if}}` blocks.
 */
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { estimateTokens } from '../telemetry/usage_meter.js';

export type Scope = Record<string, unknown>;
export type TemplateFunction = (...args: any[]) => unknown;

/** Thrown when an expression names a top-level variable the scope does not provide. */
export class UnknownVariableError extends Error {
  constructor(readonly variable: string) {
    super(`unknown variable "${variable}"`);
    this.name = 'UnknownVariableError';
  }
}

// ============================================================================
// Values
// ============================================================================

/** The text form of a value: strings as they are, nothing as '', everything else as JSON. */
export function textOf(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

const regexCache = new Map<string, RegExp>();
function patternOf(source: unknown): RegExp {
  const key = String(source);
  let re = regexCache.get(key);
  if (!re) {
    re = new RegExp(key, 'i');
    regexCache.set(key, re);
  }
  return re;
}

function matches(subject: unknown, pattern: unknown): boolean {
  if (Array.isArray(subject)) return subject.some((s) => matches(s, pattern));
  if (subject === undefined || subject === null) return false;
  return patternOf(pattern).test(String(subject));
}

const lengthOf = (v: unknown): number =>
  v === undefined || v === null ? 0 : Array.isArray(v) || typeof v === 'string' ? v.length : (v as { length?: number }).length ?? 0;

// ============================================================================
// Filters and functions
// ============================================================================

const CLIP_MARK = '\n... (truncated)';

interface FilterContext {
  scope: Scope;
}
type Filter = (value: unknown, args: unknown[], context: FilterContext) => unknown;

const FILTERS: Record<string, Filter> = {
  lower: (v) => textOf(v).toLowerCase(),
  upper: (v) => textOf(v).toUpperCase(),
  trim: (v) => textOf(v).trim(),
  text: (v) => textOf(v),
  json: (v) => JSON.stringify(v ?? null),
  sanitize: (v) => String(sanitizeLogValue(textOf(v))),
  count: (v) => lengthOf(v),
  /** A list as `- item` lines. */
  bullets: (v) => (Array.isArray(v) ? v.map((item) => `- ${textOf(item)}`).join('\n') : textOf(v)),
  join: (v, [sep]) => (Array.isArray(v) ? v.map(textOf).join(sep === undefined ? ', ' : String(sep)) : textOf(v)),
  clip: (v, [max]) => {
    const text = textOf(v);
    const limit = Number(max ?? 2000);
    return text.length > limit ? `${text.slice(0, limit)}${CLIP_MARK}` : text;
  },
  slice: (v, [from, to]) => textOf(v).slice(Number(from ?? 0), to === undefined ? undefined : Number(to)),
  /** Each list element rendered through a `{...}` template that sees the element as `item`. */
  map: (v, [template], { scope }) => {
    if (!Array.isArray(v)) return v;
    const compiled = compileTemplate(String(template), '{', '}');
    return v.map((item) => compiled.render({ ...scope, item }));
  },
};

/** Functions callable from any expression. Workflows that need a domain helper get it from this registry. */
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

const FUNCTIONS: Record<string, TemplateFunction> = {
  text: textOf,
  count: lengthOf,
  lower: (v) => textOf(v).toLowerCase(),
  /** `split(text, pattern)`: the non-empty pieces of `text` between matches of the regular expression `pattern`. */
  split: (v, pattern) => textOf(v).split(patternOf(pattern)).filter(Boolean),
  /** Removes duplicates, keeping the first occurrence. */
  unique: (v) => [...new Set(listOf(v))],
  /** Drops missing, empty and false entries. */
  compact: (v) => listOf(v).filter((x) => x !== undefined && x !== null && x !== '' && x !== false),
  /** One list from several lists and single values (missing values are skipped). */
  concat: (...parts) => parts.flatMap(listOf),
  /** `contains(list, value)`: does the list (or a single value) hold `value`. */
  contains: (v, value) => listOf(v).includes(value),
  /** `either(list, fallback)`: the list when it has entries, otherwise the fallback. */
  either: (v, fallback) => (Array.isArray(v) && v.length > 0 ? v : fallback),
  /** The folder part of a `/`-separated path; empty when the path has no folder. */
  dirname: (v) => {
    const s = textOf(v);
    const i = s.lastIndexOf('/');
    return i < 0 ? '' : s.slice(0, i);
  },
  estimateTokens: (v) => estimateTokens(textOf(v)),
};

export function registerTemplateFunction(name: string, fn: TemplateFunction): void {
  FUNCTIONS[name] = fn;
}

// ============================================================================
// Tokenizer
// ============================================================================

type Token =
  | { kind: 'num'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'id'; value: string }
  | { kind: 'op'; value: string }
  | { kind: 'end' };

const OPERATORS = ['===', '!==', '==', '!=', '=~', '<=', '>=', '&&', '||', '??', '<', '>', '+', '-', '*', '/', '!', '?', ':', '|', '(', ')', '[', ']', ',', '.'];

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i++;
    } else if (ch === "'" || ch === '"') {
      let out = '';
      i++;
      while (i < source.length && source[i] !== ch) {
        if (source[i] === '\\' && i + 1 < source.length) {
          const next = source[i + 1];
          out += next === 'n' ? '\n' : next === 't' ? '\t' : next;
          i += 2;
        } else {
          out += source[i++];
        }
      }
      if (i >= source.length) throw new Error(`unterminated string in expression: ${source}`);
      i++;
      tokens.push({ kind: 'str', value: out });
    } else if (/[0-9]/.test(ch)) {
      const m = /^\d+(?:\.\d+)?/.exec(source.slice(i))!;
      tokens.push({ kind: 'num', value: Number(m[0]) });
      i += m[0].length;
    } else if (/[A-Za-z_$]/.test(ch)) {
      const m = /^[A-Za-z_$][\w$]*/.exec(source.slice(i))!;
      tokens.push({ kind: 'id', value: m[0] });
      i += m[0].length;
    } else {
      const op = OPERATORS.find((o) => source.startsWith(o, i));
      if (!op) throw new Error(`unexpected "${ch}" in expression: ${source}`);
      tokens.push({ kind: 'op', value: op });
      i += op.length;
    }
  }
  tokens.push({ kind: 'end' });
  return tokens;
}

// ============================================================================
// Parser: source -> closure
// ============================================================================

type Evaluator = (scope: Scope) => unknown;
type Step =
  | { type: 'prop'; name: string }
  | { type: 'index'; index: Evaluator }
  | { type: 'each' };

class Parser {
  private pos = 0;
  private readonly tokens: Token[];

  constructor(private readonly source: string) {
    this.tokens = tokenize(source);
  }

  parse(): Evaluator {
    const expr = this.pipe();
    if (this.peek().kind !== 'end') this.fail(`unexpected "${this.describe(this.peek())}"`);
    return expr;
  }

  private fail(message: string): never {
    throw new Error(`${message} in expression: ${this.source}`);
  }

  private describe(t: Token): string {
    return t.kind === 'end' ? 'end of expression' : String((t as { value: unknown }).value);
  }

  private peek(): Token {
    return this.tokens[this.pos];
  }

  private isOp(value: string): boolean {
    const t = this.peek();
    return t.kind === 'op' && t.value === value;
  }

  private accept(value: string): boolean {
    if (!this.isOp(value)) return false;
    this.pos++;
    return true;
  }

  private expect(value: string): void {
    if (!this.accept(value)) this.fail(`expected "${value}" but found "${this.describe(this.peek())}"`);
  }

  private pipe(): Evaluator {
    let left = this.ternary();
    while (this.isOp('|')) {
      this.pos++;
      const t = this.peek();
      if (t.kind !== 'id') this.fail('expected a filter name after "|"');
      this.pos++;
      const name = (t as { value: string }).value;
      const filter = FILTERS[name];
      if (!filter) this.fail(`unknown filter "${name}"`);
      const args = this.isOp('(') ? this.args() : [];
      const input = left;
      left = (scope) => filter(input(scope), args.map((a) => a(scope)), { scope });
    }
    return left;
  }

  private ternary(): Evaluator {
    const cond = this.coalesce();
    if (!this.accept('?')) return cond;
    const yes = this.coalesce();
    this.expect(':');
    const no = this.ternary();
    return (scope) => (cond(scope) ? yes(scope) : no(scope));
  }

  private coalesce(): Evaluator {
    let left = this.or();
    while (this.accept('??')) {
      const l = left;
      const r = this.or();
      left = (scope) => l(scope) ?? r(scope);
    }
    return left;
  }

  private or(): Evaluator {
    let left = this.and();
    while (this.accept('||')) {
      const l = left;
      const r = this.and();
      left = (scope) => l(scope) || r(scope);
    }
    return left;
  }

  private and(): Evaluator {
    let left = this.equality();
    while (this.accept('&&')) {
      const l = left;
      const r = this.equality();
      left = (scope) => l(scope) && r(scope);
    }
    return left;
  }

  private equality(): Evaluator {
    let left = this.relational();
    for (;;) {
      const op = ['===', '!==', '==', '!=', '=~'].find((o) => this.isOp(o));
      if (!op) return left;
      this.pos++;
      const l = left;
      const r = this.relational();
      left =
        op === '=~'
          ? (scope) => matches(l(scope), r(scope))
          : op === '==' || op === '==='
            ? (scope) => l(scope) === r(scope)
            : (scope) => l(scope) !== r(scope);
    }
  }

  private relational(): Evaluator {
    let left = this.additive();
    for (;;) {
      const op = ['<=', '>=', '<', '>'].find((o) => this.isOp(o));
      if (!op) return left;
      this.pos++;
      const l = left;
      const r = this.additive();
      left = (scope) => {
        const a = l(scope) as number;
        const b = r(scope) as number;
        if (a === undefined || a === null || b === undefined || b === null) return false;
        return op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b;
      };
    }
  }

  private additive(): Evaluator {
    let left = this.multiplicative();
    for (;;) {
      const op = ['+', '-'].find((o) => this.isOp(o));
      if (!op) return left;
      this.pos++;
      const l = left;
      const r = this.multiplicative();
      left =
        op === '+'
          ? (scope) => {
              const a = l(scope) as any;
              const b = r(scope) as any;
              return typeof a === 'number' && typeof b === 'number' ? a + b : textOf(a) + textOf(b);
            }
          : (scope) => (l(scope) as number) - (r(scope) as number);
    }
  }

  private multiplicative(): Evaluator {
    let left = this.unary();
    for (;;) {
      const op = ['*', '/'].find((o) => this.isOp(o));
      if (!op) return left;
      this.pos++;
      const l = left;
      const r = this.unary();
      left = op === '*' ? (scope) => (l(scope) as number) * (r(scope) as number) : (scope) => (l(scope) as number) / (r(scope) as number);
    }
  }

  private unary(): Evaluator {
    if (this.accept('!')) {
      const inner = this.unary();
      return (scope) => !inner(scope);
    }
    if (this.accept('-')) {
      const inner = this.unary();
      return (scope) => -(inner(scope) as number);
    }
    return this.postfix();
  }

  private args(): Evaluator[] {
    this.expect('(');
    const list: Evaluator[] = [];
    if (!this.isOp(')')) {
      do list.push(this.pipe());
      while (this.accept(','));
    }
    this.expect(')');
    return list;
  }

  private postfix(): Evaluator {
    const t = this.peek();

    // name(args): a registered function
    if (t.kind === 'id' && this.tokens[this.pos + 1]?.kind === 'op' && (this.tokens[this.pos + 1] as { value: string }).value === '(') {
      this.pos++;
      const fn = FUNCTIONS[t.value];
      if (!fn) this.fail(`unknown function "${t.value}"`);
      const args = this.args();
      return this.access((scope) => fn(...args.map((a) => a(scope))));
    }

    if (t.kind === 'num') {
      this.pos++;
      return this.access(() => t.value);
    }
    if (t.kind === 'str') {
      this.pos++;
      return this.access(() => t.value);
    }
    if (t.kind === 'id') {
      this.pos++;
      switch (t.value) {
        case 'true':
          return this.access(() => true);
        case 'false':
          return this.access(() => false);
        case 'null':
          return this.access(() => null);
        case 'undefined':
          return this.access(() => undefined);
      }
      const name = t.value;
      return this.access((scope) => {
        if (!(name in scope)) throw new UnknownVariableError(name);
        return scope[name];
      });
    }
    if (this.accept('(')) {
      const inner = this.pipe();
      this.expect(')');
      return this.access(inner);
    }
    if (this.accept('[')) {
      const items: Evaluator[] = [];
      if (!this.isOp(']')) {
        do items.push(this.pipe());
        while (this.accept(','));
      }
      this.expect(']');
      return this.access((scope) => items.map((i) => i(scope)));
    }
    return this.fail(`unexpected "${this.describe(t)}"`);
  }

  /** `.name`, `[expr]` and `[*]` chains applied to a base value. */
  private access(base: Evaluator): Evaluator {
    const steps: Step[] = [];
    for (;;) {
      if (this.accept('.')) {
        const t = this.peek();
        if (t.kind !== 'id') this.fail('expected a property name after "."');
        this.pos++;
        steps.push({ type: 'prop', name: (t as { value: string }).value });
      } else if (this.isOp('[')) {
        this.pos++;
        if (this.accept('*')) {
          this.expect(']');
          steps.push({ type: 'each' });
        } else {
          const index = this.pipe();
          this.expect(']');
          steps.push({ type: 'index', index });
        }
      } else {
        break;
      }
    }
    if (steps.length === 0) return base;
    return (scope) => walk(base(scope), steps, 0, scope);
  }
}

function walk(value: unknown, steps: Step[], from: number, scope: Scope): unknown {
  let current = value;
  for (let i = from; i < steps.length; i++) {
    const step = steps[i];
    if (step.type === 'each') {
      if (!Array.isArray(current)) return [];
      return current.map((item) => walk(item, steps, i + 1, scope)).filter((v) => v !== undefined);
    }
    if (current === undefined || current === null) return step.type === 'prop' && step.name === 'length' ? 0 : undefined;
    if (step.type === 'prop') {
      current = step.name === 'length' && (Array.isArray(current) || typeof current === 'string') ? current.length : (current as any)[step.name];
    } else {
      current = (current as any)[step.index(scope) as any];
    }
  }
  return current;
}

// ============================================================================
// Expressions
// ============================================================================

const expressionCache = new Map<string, Evaluator>();

/** Compiles an expression once. Throws on a syntax error, so definitions are checked when they load. */
export function compileExpression(source: string): (scope: Scope) => unknown {
  let compiled = expressionCache.get(source);
  if (!compiled) {
    compiled = new Parser(source).parse();
    expressionCache.set(source, compiled);
  }
  return compiled;
}

export function evaluate(source: string, scope: Scope): unknown {
  return compileExpression(source)(scope);
}

/** Evaluates a bare expression as a condition. */
export function isTrue(source: string, scope: Scope): boolean {
  return Boolean(evaluate(source, scope));
}

// ============================================================================
// Templates
// ============================================================================

type Node =
  | { type: 'text'; text: string }
  | { type: 'expr'; run: Evaluator }
  | { type: 'if'; cond: Evaluator; then: Node[]; otherwise: Node[] };

export interface CompiledTemplate {
  /** Renders to text. */
  render(scope: Scope): string;
  /** Renders to a value: a template that is a single expression keeps the value's type. */
  value(scope: Scope): unknown;
}

const templateCache = new Map<string, CompiledTemplate>();

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileTemplate(source: string, open = '{{', close = '}}'): CompiledTemplate {
  const cacheKey = `${open}\u0000${source}`;
  const hit = templateCache.get(cacheKey);
  if (hit) return hit;

  // A block tag alone on its line leaves no blank line behind
  const o = escapeRe(open);
  const c = escapeRe(close);
  const standalone = new RegExp(`^[ \\t]*(${o}\\s*(?:#if\\b[^\\n]*?|else|/if)\\s*${c})[ \\t]*\\r?\\n`, 'gm');
  const text = source.replace(standalone, '$1');

  const tagRe = new RegExp(`${o}([\\s\\S]*?)${c}`, 'g');
  const stack: { nodes: Node[]; cond?: Evaluator; then?: Node[] }[] = [{ nodes: [] }];
  let last = 0;
  for (let m = tagRe.exec(text); m; m = tagRe.exec(text)) {
    if (m.index > last) stack[stack.length - 1].nodes.push({ type: 'text', text: text.slice(last, m.index) });
    last = m.index + m[0].length;
    const body = m[1].trim();
    if (body.startsWith('#if ') || body === '#if') {
      stack.push({ nodes: [], cond: compileExpression(body.slice(3).trim()) });
    } else if (body === 'else') {
      const top = stack[stack.length - 1];
      if (!top.cond || top.then) throw new Error(`unexpected {{else}} in template: ${source.slice(0, 80)}`);
      top.then = top.nodes;
      top.nodes = [];
    } else if (body === '/if') {
      const top = stack.pop()!;
      if (!top.cond || stack.length === 0) throw new Error(`unexpected {{/if}} in template: ${source.slice(0, 80)}`);
      const node: Node = top.then
        ? { type: 'if', cond: top.cond, then: top.then, otherwise: top.nodes }
        : { type: 'if', cond: top.cond, then: top.nodes, otherwise: [] };
      stack[stack.length - 1].nodes.push(node);
    } else {
      stack[stack.length - 1].nodes.push({ type: 'expr', run: compileExpression(body) });
    }
  }
  if (last < text.length) stack[stack.length - 1].nodes.push({ type: 'text', text: text.slice(last) });
  if (stack.length !== 1) throw new Error(`unclosed {{#if}} in template: ${source.slice(0, 80)}`);

  const nodes = stack[0].nodes;
  const renderNodes = (list: Node[], scope: Scope): string =>
    list
      .map((n) =>
        n.type === 'text'
          ? n.text
          : n.type === 'expr'
            ? textOf(n.run(scope))
            : renderNodes(n.cond(scope) ? n.then : n.otherwise, scope)
      )
      .join('');

  const compiled: CompiledTemplate = {
    render: (scope) => renderNodes(nodes, scope),
    value: (scope) => (nodes.length === 1 && nodes[0].type === 'expr' ? nodes[0].run(scope) : renderNodes(nodes, scope)),
  };
  templateCache.set(cacheKey, compiled);
  return compiled;
}

export { compileTemplate };

/** Fills a template's `{{ }}` and returns text. */
export function renderText(template: string, scope: Scope): string {
  return compileTemplate(template).render(scope);
}

/**
 * Fills `{{name}}` placeholders in a prompt. A placeholder naming a variable the stage did not provide throws;
 * a variable that is `undefined` or `null` renders as empty.
 */
export function renderTemplate(template: string, vars: Record<string, unknown>, label = 'prompt'): string {
  try {
    return renderText(template, vars);
  } catch (err) {
    if (err instanceof UnknownVariableError) {
      throw new Error(`Prompt "${label}" needs variable "${err.variable}", which the stage did not provide`);
    }
    throw err;
  }
}

/**
 * Renders a whole definition value: strings are templates (a lone `{{ expr }}` keeps its type), lists and
 * mappings are rendered element by element, and keys whose value renders to `undefined` are left out.
 */
export function renderTree(node: unknown, scope: Scope): unknown {
  if (typeof node === 'string') return node.includes('{{') ? compileTemplate(node).value(scope) : node;
  if (Array.isArray(node)) return node.map((n) => renderTree(n, scope));
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      const rendered = renderTree(value, scope);
      if (rendered !== undefined) out[key] = rendered;
    }
    return out;
  }
  return node;
}

/** Compiles every expression and template inside a definition value, so a syntax error fails at load time. */
export function checkTree(node: unknown): void {
  if (typeof node === 'string') {
    if (node.includes('{{')) compileTemplate(node);
  } else if (Array.isArray(node)) {
    node.forEach(checkTree);
  } else if (node && typeof node === 'object') {
    Object.values(node).forEach(checkTree);
  }
}
