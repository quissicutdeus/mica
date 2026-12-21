// SPDX-FileCopyrightText: 2026 quissicutdeus
//
// SPDX-License-Identifier: AGPL-3.0-or-later

import * as ts from 'typescript-ast-parser';

/**
 * MICA-512's scanner: every top-level `SELECT` in a source file, held to "no `timestamp`
 * column leaves the database raw". oxmysql turns a raw one into a zone-skewed number
 * (`server/lib/instants.ts` has why); `instantMs`/`instantAs`, or `UNIX_TIMESTAMP(col)`
 * spelled out, read the stored instant instead.
 *
 * A statement is a string or template literal, or a `+` chain of them, whose text starts with
 * `SELECT` (or `(SELECT`, or `WITH`). Each `${…}` keeps its expression's source, so an
 * `${instantAs('m.created_at')}` or `${this.selectList()}` is seen for what it is. Only the
 * outermost select lists are judged: a subquery in a `WHERE` returns nothing to the caller,
 * and one in the select list is judged as part of the item it sits in.
 */

export interface RawInstant {
  file: string;
  line: number;
  /** The select item, whitespace collapsed, `${…}` spelled out. The exception list's key. */
  item: string;
  reason: 'raw' | 'star' | 'opaque';
}

/** `{ table: [timestamp columns] }`, read off `CREATE TABLE` text such as `mica.sql`. */
export const timeColumnsOf = (ddl: string): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  let table: string | null = null;
  for (const line of ddl.split('\n')) {
    const head = /CREATE TABLE(?: IF NOT EXISTS)?\s+`?([A-Za-z0-9_]+)`?/i.exec(line);
    if (head) {
      table = head[1];
      out[table] = [];
      continue;
    }
    const column = /^\s*`([A-Za-z0-9_]+)`\s+(?:timestamp|datetime)\b/i.exec(line);
    if (table && column) out[table].push(column[1]);
  }
  return out;
};

const isPlus = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

const isLiteral = (node: ts.Node): boolean =>
  ts.isStringLiteral(node) ||
  ts.isNoSubstitutionTemplateLiteral(node) ||
  ts.isTemplateExpression(node);

/** One `${…}`: its source, and the helper it is exactly one call to, if it is. */
interface Interpolation {
  source: string;
  helper: Helper | null;
}

/** A `${…}` stands in the text as `\uE000<n>\uE000`; `exprs[n]` is that interpolation. */
interface Statement {
  text: string;
  exprs: Interpolation[];
}

/** The helpers whose output is a select list that already reads every time as an instant. */
const HELPERS = ['instantAs', 'instantMs', 'columnList', 'allColumns', 'selectList'] as const;
type Helper = (typeof HELPERS)[number];

/**
 * The `const` an identifier names, looked up through the blocks around `from` (lexically, not
 * by hoisting): its initializer, or null.
 */
const constNamed = (name: string, from: ts.Node): ts.Expression | null => {
  for (let scope: ts.Node | undefined = from.parent; scope; scope = scope.parent) {
    const statements =
      ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope)
        ? scope.statements
        : null;
    if (!statements) continue;
    for (const statement of statements) {
      if (!ts.isVariableStatement(statement)) continue;
      if (!(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
          return declaration.initializer ?? null;
        }
      }
    }
  }
  return null;
};

const unwrap = (node: ts.Expression): ts.Expression =>
  ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node)
    ? unwrap(node.expression)
    : node;

/**
 * The helper `expression` is **exactly one call to**, or null. Only the whole expression counts:
 * `cond ? this.selectList() : '*'` mentions a helper and is still able to return a raw `*`.
 */
const helperCalled = (expression: ts.Expression): Helper | null => {
  const node = unwrap(expression);
  if (!ts.isCallExpression(node)) return null;
  const callee = node.expression;
  const name = ts.isIdentifier(callee)
    ? callee.text
    : ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : null;
  return HELPERS.find((helper) => helper === name) ?? null;
};

const statementOf = (node: ts.Node): Statement => {
  const exprs: Interpolation[] = [];
  const marker = (expression: ts.Expression): string => {
    exprs.push({ source: expression.getText(), helper: helperCalled(expression) });
    return `\uE000${exprs.length - 1}\uE000`;
  };
  /** An interpolated expression: a `const` string is read through, a trusted call kept. */
  const interpolated = (expression: ts.Expression, depth: number): string => {
    if (ts.isIdentifier(expression) && depth < 8) {
      const init = constNamed(expression.text, expression);
      if (init) {
        const value = unwrap(init);
        if (isLiteral(value) || isPlus(value)) return read(value, depth + 1);
        if (helperCalled(value)) return marker(value);
      }
    }
    return marker(expression);
  };
  const read = (n: ts.Node, depth = 0): string => {
    if (isPlus(n)) return read(n.left, depth) + read(n.right, depth);
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
    if (ts.isTemplateExpression(n)) {
      return (
        n.head.text +
        n.templateSpans
          .map((span) => interpolated(span.expression, depth) + span.literal.text)
          .join('')
      );
    }
    if (ts.isParenthesizedExpression(n)) return read(n.expression, depth);
    return interpolated(n as ts.Expression, depth);
  };
  const text = read(node)
    .replace(/\\`/g, '`')
    .replace(/--[^\n]*/g, ' ');
  return { text, exprs };
};

const MARKER = /\uE000(\d+)\uE000/g;
const KEYWORDS_AFTER_FROM = /^(?:WHERE|GROUP|ORDER|LIMIT|HAVING|UNION|FOR|LOCK|WINDOW|INTO)\b/i;

/**
 * Split `text` at depth 0 (outside parentheses, quotes and backticks) into the outermost
 * `SELECT … FROM …` pieces: `[selectList, fromClause]` per `SELECT` at depth 0.
 */
const outerSelects = (text: string): [string, string][] => {
  const out: [string, string][] = [];
  let depth = 0;
  let quote: string | null = null;
  let state: 'none' | 'list' | 'from' = 'none';
  let list = '';
  let from = '';
  const flush = () => {
    if (state !== 'none') out.push([list, from]);
    list = '';
    from = '';
    state = 'none';
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
    } else if (depth === 0 && /[A-Za-z]/.test(ch) && !/[A-Za-z0-9_]/.test(text[i - 1] ?? ' ')) {
      const rest = text.slice(i);
      if (/^SELECT\b/i.test(rest)) {
        flush();
        state = 'list';
        i += 'SELECT'.length - 1;
        continue;
      }
      if (state === 'list' && /^FROM\b/i.test(rest)) {
        state = 'from';
        i += 'FROM'.length - 1;
        continue;
      }
      if (state === 'from' && KEYWORDS_AFTER_FROM.test(rest)) {
        flush();
      }
    }
    if (state === 'list') list += ch;
    else if (state === 'from') from += ch;
  }
  flush();
  return out;
};

/** `text` cut at depth-0 commas. */
const items = (text: string): string[] => {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  out.push(current);
  return out.map((item) => item.trim()).filter((item) => item.length > 0);
};

/** `UNIX_TIMESTAMP( … )` spans removed, parentheses balanced. */
const withoutUnixTimestamp = (text: string): string => {
  let out = text;
  for (;;) {
    const at = /UNIX_TIMESTAMP\s*\(/i.exec(out);
    if (!at) return out;
    let depth = 0;
    let end = at.index + at[0].length - 1;
    for (; end < out.length; end++) {
      if (out[end] === '(') depth++;
      else if (out[end] === ')' && --depth === 0) break;
    }
    out = out.slice(0, at.index) + ' 0 ' + out.slice(end + 1);
  }
};

/**
 * A scalar subquery in an item, cut to what it returns: `(SELECT MAX(created_at) FROM t WHERE
 * left_at IS NULL)` reads as `(MAX(created_at))`, so a time in its `WHERE` is not a time the
 * item returns.
 */
const subqueriesCut = (text: string): string => {
  let out = text;
  for (let from = 0; ;) {
    const at = /\(\s*SELECT\b/i.exec(out.slice(from));
    if (!at) return out;
    const start = from + at.index;
    let depth = 0;
    let end = start;
    for (; end < out.length; end++) {
      if (out[end] === '(') depth++;
      else if (out[end] === ')' && --depth === 0) break;
    }
    const inner = out.slice(start + 1, end);
    const returned = outerSelects(inner)
      .map(([list]) => subqueriesCut(list))
      .join(', ');
    out = `${out.slice(0, start)}(${returned})${out.slice(end + 1)}`;
    from = start + returned.length + 2;
  }
};

/** `alias -> table` (and `table -> table`) for a `FROM … JOIN …` clause. Unknown: `null`. */
const tablesOf = (from: string): Map<string, string | null> => {
  const out = new Map<string, string | null>();
  const reference =
    /(?:^|,|\bJOIN)\s*(`?[A-Za-z0-9_]+`?|\uE000\d+\uE000|\()\s*(?:AS\s+)?(`?[A-Za-z_][A-Za-z0-9_]*`?)?/gi;
  for (const match of from.matchAll(reference)) {
    const raw = match[1].replace(/`/g, '');
    const table = raw.startsWith('\uE000') || raw === '(' ? null : raw;
    const alias = match[2]?.replace(/`/g, '');
    const isKeyword =
      alias && /^(?:ON|USING|WHERE|LEFT|RIGHT|INNER|CROSS|JOIN|STRAIGHT_JOIN)$/i.test(alias);
    if (table) out.set(table, table);
    if (alias && !isKeyword) out.set(alias, table);
    if (!table && !alias) out.set(`\uE000anon${out.size}`, null);
  }
  return out;
};

const timeNamed = (text: string, names: ReadonlySet<string>): boolean =>
  [...text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)].some((m) => names.has(m[0]));

/** The name an `instantAs(...)` source gives its column: its second argument, or the first's last part. */
const instantName = (source: string): string | null => {
  const m = /instantAs\(\s*['"`]([A-Za-z0-9_.]+)['"`](?:\s*,\s*['"`]([A-Za-z0-9_]+)['"`])?/.exec(
    source
  );
  if (!m) return null;
  return m[2] ?? m[1].split('.').pop()!;
};

/** Every outermost select item of `statement` that can return a `timestamp` column raw. */
const judge = (
  statement: Statement,
  tables: Record<string, string[]>,
  names: ReadonlySet<string>
): Omit<RawInstant, 'file' | 'line'>[] => {
  const out: Omit<RawInstant, 'file' | 'line'>[] = [];
  const spell = (text: string) =>
    text
      .replace(MARKER, (_, n) => `\${${statement.exprs[Number(n)].source}}`)
      .replace(/\s+/g, ' ')
      .trim();
  for (const [list, from] of outerSelects(statement.text)) {
    const all = items(list.replace(/^\s*(?:DISTINCT|SQL_CALC_FOUND_ROWS)\s+/i, ''));
    const covered = new Set<string>();
    for (const item of all) {
      for (const m of item.matchAll(MARKER)) {
        const expr = statement.exprs[Number(m[1])];
        const name = expr.helper === 'instantAs' ? instantName(expr.source) : null;
        if (name) covered.add(name);
      }
      const as = /\bAS\s+`?([A-Za-z0-9_]+)`?\s*$/i.exec(item);
      const instantRead = [...item.matchAll(MARKER)].some(
        (m) => statement.exprs[Number(m[1])].helper === 'instantMs'
      );
      if (as && (instantRead || /UNIX_TIMESTAMP\s*\(/.test(item))) covered.add(as[1]);
    }
    const aliases = tablesOf(from);
    for (const item of all) {
      const markers = [...item.matchAll(MARKER)].map((m) => statement.exprs[Number(m[1])]);
      if (/^\uE000\d+\uE000$/.test(item)) {
        if (!markers[0].helper) out.push({ item: spell(item), reason: 'opaque' });
        continue;
      }
      const star = /^(?:`?([A-Za-z_][A-Za-z0-9_]*)`?\.)?\*$/.exec(item);
      if (star) {
        const scope = star[1]
          ? [aliases.has(star[1]) ? aliases.get(star[1])! : null]
          : [...new Set(aliases.values())];
        const needed = scope.flatMap((table) => (table ? (tables[table] ?? null) : null));
        if (needed.includes(null as never) || scope.length === 0) {
          out.push({ item: spell(item), reason: 'star' });
        } else if ((needed as string[]).some((column) => !covered.has(column))) {
          out.push({ item: spell(item), reason: 'star' });
        }
        continue;
      }
      const bare = withoutUnixTimestamp(
        subqueriesCut(item).replace(MARKER, (_, n) =>
          statement.exprs[Number(n)].helper === 'instantMs'
            ? ' 0 '
            : ` ${statement.exprs[Number(n)].source} `
        )
      )
        .replace(/\bAS\s+`?[A-Za-z0-9_]+`?\s*$/i, '')
        .replace(
          /(?:`?[A-Za-z_][A-Za-z0-9_]*`?\.)?`?[A-Za-z_][A-Za-z0-9_]*`?\s+IS\s+(?:NOT\s+)?NULL\b/gi,
          ' 0 '
        );
      // An interpolation that is not one helper call, standing where a column is named — the
      // item's start, or touching a `.` or a backtick: `m.${col}` as much as `${col} AS x`. Judged
      // after subqueries are cut to what they return, so a table name in a subquery's `FROM`, a
      // placeholder list in `IN (${list})` or a string literal is not one.
      const unresolved = [
        ...subqueriesCut(item).matchAll(/(^\s*|[.`])\uE000(\d+)\uE000|\uE000(\d+)\uE000(?=[.`])/g)
      ].some((m) => statement.exprs[Number(m[2] ?? m[3])].helper === null);
      if (timeNamed(bare.replace(/'[^']*'/g, ''), names)) {
        out.push({ item: spell(item), reason: 'raw' });
      } else if (unresolved) {
        out.push({ item: spell(item), reason: 'opaque' });
      }
    }
  }
  return out;
};

/** Every raw time column a file's top-level SELECTs return. */
export const rawInstants = (
  text: string,
  file: string,
  tables: Record<string, string[]>
): RawInstant[] => {
  const names = new Set(Object.values(tables).flat());
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: RawInstant[] = [];
  const visit = (node: ts.Node): void => {
    if ((isLiteral(node) || isPlus(node)) && !isPlus(node.parent)) {
      const statement = statementOf(node);
      if (/^\s*\(?\s*(?:SELECT|WITH)\b/i.test(statement.text)) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        for (const found of judge(statement, tables, names)) out.push({ file, line, ...found });
      }
      if (isLiteral(node)) return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return out;
};

/**
 * `sql` with every `, CAST(UNIX_TIMESTAMP(…) * 1000 AS SIGNED) AS …` after a `*` taken out, so
 * a stub routing on `SELECT * FROM t` still recognises a Repository read (MICA-512).
 */
export const withoutInstants = (sql: string): string =>
  String(sql).replace(
    /, CAST\(UNIX_TIMESTAMP\((?:\w+\.)?`\w+`\) \* 1000 AS SIGNED\) AS `\w+`/g,
    ''
  );

/** `sql` with every instant read (`CAST(UNIX_TIMESTAMP(…) * 1000 AS SIGNED)`) as `INSTANT`. */
export const instantsAsWord = (sql: string): string =>
  String(sql).replace(/CAST\(UNIX_TIMESTAMP\([^)]*\) \* 1000 AS SIGNED\)/g, 'INSTANT');
