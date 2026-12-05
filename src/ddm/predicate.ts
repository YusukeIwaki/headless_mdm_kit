// PredicateEngine (ARCH §8, BEHAVIOR B-DDM-07): NSPredicate-format subset used
// by com.apple.activation.simple `Predicate` strings, e.g.
//   @status(device.model.family) == 'AppleTV'
//   @status(device.operating-system.version) >= '17.0' AND NOT (@status(passcode.is-present) == false)
// (example1/2 in apple/device-management examples/declarative/declarations/activations/simple/)
//
// Supported subset (deliberate; everything else is a *parse* error so the caller
// can report Error.UnableToParsePredicate instead of silently guessing):
//   operands : @status(<dotted-name>), 'single' / "double" quoted strings
//              (backslash escapes), numbers (incl. negative/decimal),
//              true/false/TRUE/FALSE/YES/NO
//   compare  : ==  =  !=  <>  <  >  <=  >=
//              IN { v, v, ... } / IN ( v, ... ), CONTAINS, BEGINSWITH, ENDSWITH
//              (string ops accept an optional [c] case-insensitive modifier)
//   logical  : AND / &&, OR / ||, NOT / !, parentheses, TRUEPREDICATE / FALSEPREDICATE
// Unsupported NSPredicate operators (MATCHES, LIKE, BETWEEN, ANY/ALL/NONE/SOME,
// key-path expressions, %@ substitutions, ...) return error "custom-operator" /
// "parse" — the caller maps them to Error.UnableToParsePredicateWithCustomOperator
// / Error.UnableToParsePredicate (declarationbase.yaml reasons).
// Evaluation errors (unknown @status name -> resolver returns undefined, ordering
// comparison across incompatible types) return error "eval" -> the caller maps to
// Error.UnableToEvaluatePredicate. A clean false is { ok:true, value:false }
// -> Info.Predicate. Parse and evaluation are separate phases: the whole string
// must parse even where AND/OR would short-circuit evaluation.
export type PredicateResult =
  | { ok: true; value: boolean }
  | { ok: false; error: "parse" | "eval" | "custom-operator"; detail?: string };

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------
type Tok =
  | { t: "status"; v: string }
  | { t: "str"; v: string }
  | { t: "num"; v: number }
  | { t: "bool"; v: boolean }
  | { t: "op"; v: string }
  | { t: "word"; v: string } // AND/OR/NOT/IN/CONTAINS/... (upper-cased)
  | { t: "(" | ")" | "{" | "}" | "," }
  | { t: "ci" }; // [c] / [cd] modifier

const WORD_OPS = new Set(["IN", "CONTAINS", "BEGINSWITH", "ENDSWITH"]);
const UNSUPPORTED_OPS = new Set(["MATCHES", "LIKE", "BETWEEN", "ANY", "ALL", "NONE", "SOME"]);

function tokenize(src: string): Tok[] | { error: "parse" | "custom-operator"; detail: string } {
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (src.startsWith("@status(", i)) {
      const end = src.indexOf(")", i + 8);
      if (end < 0) return { error: "parse", detail: "unterminated @status(" };
      const name = src.slice(i + 8, end).trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) return { error: "parse", detail: `bad @status name: ${name}` };
      toks.push({ t: "status", v: name });
      i = end + 1; continue;
    }
    if (c === "@") return { error: "parse", detail: `unsupported @-function at ${i}` };
    if (c === "%") return { error: "parse", detail: "format substitutions (%@) are not supported" };
    if (c === "(" || c === ")" || c === "{" || c === "}" || c === ",") { toks.push({ t: c }); i++; continue; }
    if (c === "[") {
      const m = /^\[(c|cd|d)\]/i.exec(src.slice(i));
      if (!m) return { error: "parse", detail: `bad [..] modifier at ${i}` };
      // Only case-insensitivity is modelled; diacritic-insensitive [d] degrades to it.
      toks.push({ t: "ci" }); i += m[0].length; continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1; let out = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\" && j + 1 < src.length) { out += src[j + 1]; j += 2; }
        else { out += src[j]; j++; }
      }
      if (j >= src.length) return { error: "parse", detail: "unterminated string literal" };
      toks.push({ t: "str", v: out }); i = j + 1; continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "&&") { toks.push({ t: "word", v: "AND" }); i += 2; continue; }
    if (two === "||") { toks.push({ t: "word", v: "OR" }); i += 2; continue; }
    if (["==", "!=", "<>", "<=", ">="].includes(two)) { toks.push({ t: "op", v: two === "<>" ? "!=" : two }); i += 2; continue; }
    if (c === "=") { toks.push({ t: "op", v: "==" }); i++; continue; }
    if (c === "<" || c === ">") { toks.push({ t: "op", v: c }); i++; continue; }
    if (c === "!") { toks.push({ t: "word", v: "NOT" }); i++; continue; }
    const num = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(src.slice(i));
    // A '-' directly before digits is part of the number only after an operator /
    // opening token / comma; in our grammar numbers appear only in those positions.
    if (num && (/\d/.test(c) || c === "-")) { toks.push({ t: "num", v: Number(num[0]) }); i += num[0].length; continue; }
    const word = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*/.exec(src.slice(i));
    if (word) {
      const w = word[0]; const up = w.toUpperCase();
      if (up === "TRUE" || up === "YES") toks.push({ t: "bool", v: true });
      else if (up === "FALSE" || up === "NO") toks.push({ t: "bool", v: false });
      else if (UNSUPPORTED_OPS.has(up)) return { error: "custom-operator", detail: `unsupported operator ${up}` };
      else toks.push({ t: "word", v: up });
      i += w.length; continue;
    }
    return { error: "parse", detail: `unexpected character '${c}' at ${i}` };
  }
  return toks;
}

// ---------------------------------------------------------------------------
// AST + parser
// ---------------------------------------------------------------------------
type Operand = { kind: "status"; name: string } | { kind: "lit"; value: string | number | boolean };
type Ast =
  | { kind: "or" | "and"; left: Ast; right: Ast }
  | { kind: "not"; inner: Ast }
  | { kind: "const"; value: boolean }
  | { kind: "cmp"; left: Operand; op: string; ci: boolean; right: Operand | Operand[] };

class ParseError extends Error {}
class EvalFailure extends Error {}

function parse(toks: Tok[]): Ast {
  let pos = 0;
  const peek = () => toks[pos];
  const isWord = (w: string) => peek()?.t === "word" && (peek() as { v: string }).v === w;

  function parseOr(): Ast {
    let left = parseAnd();
    while (isWord("OR")) { pos++; left = { kind: "or", left, right: parseAnd() }; }
    return left;
  }
  function parseAnd(): Ast {
    let left = parseUnary();
    while (isWord("AND")) { pos++; left = { kind: "and", left, right: parseUnary() }; }
    return left;
  }
  function parseUnary(): Ast {
    if (isWord("NOT")) { pos++; return { kind: "not", inner: parseUnary() }; }
    if (peek()?.t === "(") {
      pos++;
      const v = parseOr();
      if (peek()?.t !== ")") throw new ParseError("missing )");
      pos++; return v;
    }
    if (isWord("TRUEPREDICATE")) { pos++; return { kind: "const", value: true }; }
    if (isWord("FALSEPREDICATE")) { pos++; return { kind: "const", value: false }; }
    return parseComparison();
  }
  function parseOperand(): Operand {
    const tk = toks[pos++];
    if (!tk) throw new ParseError("missing operand");
    if (tk.t === "status") return { kind: "status", name: tk.v };
    if (tk.t === "str" || tk.t === "num" || tk.t === "bool") return { kind: "lit", value: tk.v };
    throw new ParseError(`expected operand, got ${tk.t}`);
  }
  function parseLiteralList(open: "{" | "(", close: "}" | ")"): Operand[] {
    pos++; // consume open
    const items: Operand[] = [];
    if (peek()?.t === close) { pos++; return items; }
    for (;;) {
      items.push(parseOperand());
      if (peek()?.t === ",") { pos++; continue; }
      if (peek()?.t === close) { pos++; return items; }
      throw new ParseError(`expected , or ${close} in list`);
    }
  }
  function parseComparison(): Ast {
    const left = parseOperand();
    const tk = toks[pos++];
    if (!tk) throw new ParseError("missing operator");
    let op: string;
    if (tk.t === "op") op = tk.v;
    else if (tk.t === "word" && WORD_OPS.has(tk.v)) op = tk.v;
    else throw new ParseError(`expected comparison operator, got ${tk.t}`);
    let ci = false;
    if (peek()?.t === "ci") { pos++; ci = true; }
    if (op === "IN") {
      const open = peek()?.t;
      if (open === "{") return { kind: "cmp", left, op, ci, right: parseLiteralList("{", "}") };
      if (open === "(") return { kind: "cmp", left, op, ci, right: parseLiteralList("(", ")") };
      return { kind: "cmp", left, op, ci, right: parseOperand() }; // rhs may itself be an array-valued @status
    }
    return { kind: "cmp", left, op, ci, right: parseOperand() };
  }

  const ast = parseOr();
  if (pos !== toks.length) throw new ParseError("trailing tokens");
  return ast;
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------
function operandValue(o: Operand, statusValue: (name: string) => unknown): unknown {
  if (o.kind === "lit") return o.value;
  const v = statusValue(o.name);
  if (v === undefined) throw new EvalFailure(`unknown status item: ${o.name}`);
  return v;
}

/** Coarse version-string compare so '18.2' >= '17.0' and '10.0' > '9.0' order numerically. */
function compareStrings(a: string, b: string): number {
  const pa = a.split(/[^0-9A-Za-z]+/); const pb = b.split(/[^0-9A-Za-z]+/);
  const looksNumeric = (parts: string[]) => parts.length > 0 && parts.every((p) => p === "" || /^\d+$/.test(p));
  if (looksNumeric(pa) && looksNumeric(pb)) {
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (Number(pa[i] ?? 0)) - (Number(pb[i] ?? 0));
      if (d !== 0) return d;
    }
    return 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function orderCompare(actual: unknown, expected: unknown): number {
  if (typeof actual === "number" && typeof expected === "number") return actual - expected;
  if (typeof actual === "string" && typeof expected === "string") return compareStrings(actual, expected);
  throw new EvalFailure(`cannot order-compare ${typeof actual} with ${typeof expected}`);
}

function valuesEqual(actual: unknown, expected: unknown, ci: boolean): boolean {
  if (ci && typeof actual === "string" && typeof expected === "string") return actual.toLowerCase() === expected.toLowerCase();
  if (typeof actual === "string" && typeof expected === "string" && /^\d/.test(actual) && /^\d/.test(expected)) {
    return compareStrings(actual, expected) === 0; // '17.0' == '17.0.0' as versions
  }
  return actual === expected;
}

function evaluate(ast: Ast, statusValue: (name: string) => unknown): boolean {
  switch (ast.kind) {
    case "const": return ast.value;
    case "not": return !evaluate(ast.inner, statusValue);
    case "and": return evaluate(ast.left, statusValue) && evaluate(ast.right, statusValue);
    case "or": return evaluate(ast.left, statusValue) || evaluate(ast.right, statusValue);
    case "cmp": {
      const actual = operandValue(ast.left, statusValue);
      if (ast.op === "IN") {
        const candidates = Array.isArray(ast.right)
          ? ast.right.map((o) => operandValue(o, statusValue))
          : operandValue(ast.right, statusValue);
        if (!Array.isArray(candidates)) throw new EvalFailure("IN right-hand side is not a collection");
        return candidates.some((cand) => valuesEqual(actual, cand, ast.ci));
      }
      const expected = operandValue(ast.right as Operand, statusValue);
      switch (ast.op) {
        case "==": return valuesEqual(actual, expected, ast.ci);
        case "!=": return !valuesEqual(actual, expected, ast.ci);
        case "<": return orderCompare(actual, expected) < 0;
        case ">": return orderCompare(actual, expected) > 0;
        case "<=": return orderCompare(actual, expected) <= 0;
        case ">=": return orderCompare(actual, expected) >= 0;
        case "CONTAINS":
        case "BEGINSWITH":
        case "ENDSWITH": {
          if (typeof actual !== "string" || typeof expected !== "string") throw new EvalFailure(`${ast.op} requires strings`);
          const a = ast.ci ? actual.toLowerCase() : actual;
          const e = ast.ci ? expected.toLowerCase() : expected;
          return ast.op === "CONTAINS" ? a.includes(e) : ast.op === "BEGINSWITH" ? a.startsWith(e) : a.endsWith(e);
        }
        default: throw new ParseError(`unknown operator ${ast.op}`);
      }
    }
  }
}

export function evaluatePredicate(src: string, statusValue: (name: string) => unknown): PredicateResult {
  const toks = tokenize(src);
  if (!Array.isArray(toks)) return { ok: false, error: toks.error, detail: toks.detail };
  if (toks.length === 0) return { ok: false, error: "parse", detail: "empty predicate" };
  let ast: Ast;
  try { ast = parse(toks); } catch (e) {
    if (e instanceof ParseError) return { ok: false, error: "parse", detail: e.message };
    throw e;
  }
  try {
    return { ok: true, value: evaluate(ast, statusValue) };
  } catch (e) {
    if (e instanceof EvalFailure) return { ok: false, error: "eval", detail: e.message };
    if (e instanceof ParseError) return { ok: false, error: "parse", detail: e.message };
    throw e;
  }
}
