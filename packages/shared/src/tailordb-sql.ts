export const VECTOR_FUNCTION = "vector_similarity";
const AGGREGATE_FUNCTIONS: ReadonlySet<string> = new Set(["avg", "count", "max", "min", "sum"]);
const SUPPORTED_FUNCTIONS: ReadonlySet<string> = new Set([...AGGREGATE_FUNCTIONS, VECTOR_FUNCTION]);
// Words that precede a parenthesis without calling a function.
const SQL_KEYWORDS: ReadonlySet<string> = new Set([
  "and",
  "as",
  "between",
  "by",
  "conflict",
  "distinct",
  "else",
  "from",
  "having",
  "ilike",
  "in",
  "into",
  "like",
  "limit",
  "not",
  "offset",
  "on",
  "or",
  "returning",
  "select",
  "then",
  "using",
  "values",
  "when",
  "where",
]);
export const UNTYPED_LEFT_OPERATORS: ReadonlySet<string> = new Set([
  "!~",
  "!~*",
  "ilike",
  "in",
  "is",
  "is not",
  "like",
  "not ilike",
  "not in",
  "not like",
  "~",
  "~*",
]);
const UNTYPED_LEFT_PATTERN = new RegExp(
  String.raw`\$(\d+)\s*(?:${[...UNTYPED_LEFT_OPERATORS, "between", "not between"]
    .map((operator) => {
      const pattern = operator.replaceAll("*", String.raw`\*`).replaceAll(" ", String.raw`\s+`);
      return /\w$/.test(operator) ? String.raw`${pattern}\b` : pattern;
    })
    .join("|")})`,
  "gi",
);
// Each of these starts a clause that runs up to the next one.
const CLAUSE_KEYWORD =
  /\b(?:select|from|where|group\s+by|having|order\s+by|limit|offset|returning|set|values|on|for)\b/gi;
const CHECKED_STATEMENT = /^[\s(]*(?:select|insert|update|delete|with)\b/i;
const AGGREGATE_CALL = String.raw`\b(?:${[...AGGREGATE_FUNCTIONS].join("|")})\s*\(`;
const ORDER_BY_ITEM =
  /^(?:(?:_|[a-z_]\w*)(?:\s*\.\s*(?:_|[a-z_]\w*))?|vector_similarity\s*\([^()]*\))(?:\s+(?:asc|desc))?(?:\s+nulls\s+(?:first|last))?$/i;
const IS_OPERAND = /\bis\s+(?:not\s+)?(\$\d+|\w+|\S)/gi;
const CONFLICT_WITHOUT_TARGET = /\bon\s+conflict(?!\s*\()/i;
const ROW_VALUE_FOLLOWER = /\s*(?:[<>=!]|(?:not\s+)?in\b)/iy;

/** The constructs TailorDB rejects, as messages name them. */
export const UNSUPPORTED_SQL = {
  aggregateExpression: "an aggregate as part of an expression in the select list",
  asNameParenthesis: "`AS` and a name followed by `(`",
  case: "`CASE`",
  cast: "a `::` cast",
  conflict: "`ON CONFLICT` on several columns",
  conflictTarget: "`ON CONFLICT` without a target column",
  distinct: "`SELECT DISTINCT`",
  isOther: "`IS` other than `IS NULL` or `IS NOT NULL`",
  nulls: "`NULLS FIRST` or `NULLS LAST`",
  orderBy:
    "an `ORDER BY` item other than a column, a select-list alias, or `vector_similarity(column, value)`",
  parenthesizedLimit: "a parenthesized `LIMIT` or `OFFSET`",
  rowValue: "a row value such as `(a, b)`",
  scalarParameter: "a parameter in the select list, in `RETURNING`, or in an aggregate's argument",
  subquery: "a subquery",
  union: "`UNION`",
  untypedLeft: "a parameter on the left of `IS NULL`, `IN`, `BETWEEN`, `LIKE`, or `~`",
  updateFrom: "`FROM` in an `UPDATE`",
  using: "`USING`",
  vector: "`vector_similarity` other than `ORDER BY vector_similarity(column, value)`",
  with: "`WITH`",
};

export type UnsupportedSqlConstruct = keyof typeof UNSUPPORTED_SQL;

/** What the check reads a quoted name as, so a call on one is rejected as this function name. */
export const QUOTED_NAME = "_";

/** What TailorDB rejects in SQL: a construct by its key, or a function by its lowercase name. */
export type RejectedSql = { construct: UnsupportedSqlConstruct } | { function: string };

/** The SQL to let through the statement check. */
export interface AllowedSql {
  allow?: readonly UnsupportedSqlConstruct[];
  /** Function names, matched in any case. */
  allowFunctions?: readonly string[];
}

const TEXT_CONSTRUCTS: readonly [RegExp, UnsupportedSqlConstruct][] = [
  [/\bselect\s+distinct\b/i, "distinct"],
  [/^\s*with\b/i, "with"],
  [/\bunion\b/i, "union"],
  [/\(\s*select\b/i, "subquery"],
  [/\bnulls\s+(first|last)\b/i, "nulls"],
  [/\bon\s+conflict\s*\([^)]*,/i, "conflict"],
  [/\bcase\b/i, "case"],
  [/\busing\b/i, "using"],
  [/\b(?:limit|offset)\s*\(/i, "parenthesizedLimit"],
  [/\bas\s+\w*\s+\(/i, "asNameParenthesis"],
];

/** How the value behind a `$n` placeholder reaches the SQL: a parameter, a literal, or SQL text. */
export type SqlValueKind = "parameter" | "literal" | "sql";

/** Where text sits: in a query's select list, `ORDER BY`, or another clause, or outside a query. */
export type ClausePlacement = "orderBy" | "selectList" | "elsewhere" | "outsideQuery";

/** What the text alone does not say about the SQL it stands for. */
export interface SqlTextContext {
  /** The kind of the value behind the `$n` placeholder. */
  placeholderKind: (index: number) => SqlValueKind;
  /** Where the text before the first clause keyword sits. */
  unclausedPlacement: () => ClausePlacement;
}

const STATEMENT: SqlTextContext = {
  placeholderKind: () => "parameter",
  unclausedPlacement: () => "outsideQuery",
};

export function functionConstruct(name: string): string {
  return `the \`${name.toLowerCase()}\` function`;
}

export function isSupportedFunction(name: string): boolean {
  return SUPPORTED_FUNCTIONS.has(name.toLowerCase());
}

export function isAggregateFunction(name: string): boolean {
  return AGGREGATE_FUNCTIONS.has(name.toLowerCase());
}

export function unsupportedSqlMessage(construct: string): string {
  return `TailorDB does not accept ${construct}, so this query fails at runtime.`;
}

/** The rejected SQL as messages name it. */
export function rejectedSqlText(rejected: RejectedSql): string {
  if (!("function" in rejected)) return UNSUPPORTED_SQL[rejected.construct];
  return rejected.function === QUOTED_NAME
    ? "a quoted name followed by `(`"
    : functionConstruct(rejected.function);
}

function blankSql(sql: string): string {
  return sql
    .replaceAll(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"/g, (blanked) =>
      blanked.startsWith('"') ? ` ${QUOTED_NAME} ` : " ",
    )
    .replaceAll(/\binto\s+\w+(?=\s*\()/gi, "into");
}

function isRawValue(text: string, context: SqlTextContext): boolean {
  const placeholder = /^\$(\d+)$/.exec(text);
  if (placeholder !== null) return context.placeholderKind(Number(placeholder[1])) !== "sql";
  return /^(?:[+-]?\d+(?:\.\d+)?|true|false|null|)$/i.test(text);
}

function vectorMisuse(text: string, context: SqlTextContext, placed: Clause[]): boolean {
  for (const match of text.matchAll(/\b(vector_similarity)\s*\(([^()]*)\)/gi)) {
    const placement = placed.findLast((clause) => clause.start <= match.index)?.placement;
    if (placement === "outsideQuery") continue;
    const [, value, ...extra] = (match[2] ?? "").split(",");
    if (
      match[1] !== VECTOR_FUNCTION ||
      placement !== "orderBy" ||
      value === undefined ||
      extra.length > 0 ||
      !isRawValue(value.trim(), context)
    ) {
      return true;
    }
  }
  return false;
}

function hasPlaceholder(text: string, context: SqlTextContext, kind: SqlValueKind): boolean {
  return [...text.matchAll(/\$(\d+)/g)].some(
    ([, index = ""]) => context.placeholderKind(Number(index)) === kind,
  );
}

/** The index of the `)` that closes the `(` at `open`, or the text's length when none does. */
function closingParenthesis(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === "(") depth++;
    else if (text[index] === ")" && --depth === 0) return index;
  }
  return text.length;
}

/** The items of a comma-separated list, split at commas outside parentheses. */
function listItems(text: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "(") depth++;
    else if (text[index] === ")") depth--;
    else if (text[index] === "," && depth === 0) {
      items.push(text.slice(start, index));
      start = index + 1;
    }
  }
  items.push(text.slice(start));
  return items.map((item) => item.trim());
}

interface Clause {
  placement: ClausePlacement;
  /** The index in the text where the clause's body starts, after its keyword. */
  start: number;
  body: string;
}

/** Each clause with where it sits; the context places the text before the first keyword. */
function clauses(text: string, context: SqlTextContext): Clause[] {
  const placed: Clause[] = [];
  let keyword: string | null = null;
  let start = 0;
  const place = (end: number) => {
    const body = text.slice(start, end);
    if (keyword === null) {
      placed.push({ placement: context.unclausedPlacement(), start, body });
    } else if (/^(?:select|returning)$/i.test(keyword)) {
      placed.push({ placement: "selectList", start, body });
    } else {
      const placement = /^order\s+by$/i.test(keyword) ? "orderBy" : "elsewhere";
      placed.push({ placement, start, body });
    }
  };
  for (const match of text.matchAll(CLAUSE_KEYWORD)) {
    place(match.index);
    keyword = match[0];
    start = match.index + match[0].length;
  }
  place(text.length);
  return placed;
}

/** Whether a select-list item holds an aggregate other than as the whole item, alias aside. */
function isAggregateInExpression(item: string): boolean {
  if (!new RegExp(AGGREGATE_CALL, "i").test(item)) return false;
  const leading = new RegExp(`^${AGGREGATE_CALL}`, "i").exec(item);
  if (leading === null) return true;
  const rest = item.slice(closingParenthesis(item, leading[0].length - 1) + 1);
  return !/^\s*(?:as\s+(?:_|\w+))?\s*$/i.test(rest);
}

function aggregateArguments(text: string): string[] {
  return [...text.matchAll(new RegExp(AGGREGATE_CALL, "gi"))].map((match) => {
    const open = match.index + match[0].length - 1;
    return text.slice(open + 1, closingParenthesis(text, open));
  });
}

function isOtherOperand(text: string, context: SqlTextContext): boolean {
  return [...text.matchAll(IS_OPERAND)].some(([, operand = ""]) =>
    operand.startsWith("$")
      ? hasPlaceholder(operand, context, "parameter")
      : operand.toLowerCase() !== "null",
  );
}

type Check = readonly [UnsupportedSqlConstruct, () => boolean];

function clauseChecks(text: string, context: SqlTextContext, placed: Clause[]): Check[] {
  const bodies = (placement: ClausePlacement) =>
    placed.flatMap((clause) => (clause.placement === placement ? [clause.body] : []));
  const selectList = bodies("selectList");
  return [
    [
      "orderBy",
      () =>
        bodies("orderBy")
          .flatMap(listItems)
          .some((item) => !hasPlaceholder(item, context, "sql") && !ORDER_BY_ITEM.test(item)),
    ],
    ["aggregateExpression", () => selectList.flatMap(listItems).some(isAggregateInExpression)],
    [
      "scalarParameter",
      () =>
        [...selectList, ...aggregateArguments(text)].some((body) =>
          hasPlaceholder(body, context, "parameter"),
        ),
    ],
  ];
}

/** Whether a `FROM` follows an `UPDATE` in the same parentheses, `IS [NOT] DISTINCT FROM` aside. */
function hasUpdateFrom(text: string): boolean {
  const levelHasUpdate = [false];
  for (const [token] of text.matchAll(/[()]|\bupdate\b|(?<!\bdistinct\s+)\bfrom\b/gi)) {
    if (token === "(") levelHasUpdate.push(false);
    else if (token === ")") levelHasUpdate.pop();
    else if (/^update$/i.test(token)) levelHasUpdate[levelHasUpdate.length - 1] = true;
    else if (levelHasUpdate.at(-1)) return true;
  }
  return false;
}

function hasUntypedLeft(text: string, context: SqlTextContext): boolean {
  return [...text.matchAll(UNTYPED_LEFT_PATTERN)].some(
    ([, index = ""]) => context.placeholderKind(Number(index)) === "parameter",
  );
}

/** The lowercase name of the first function called that TailorDB rejects and is not allowed. */
function rejectedFunction(text: string, allowFunctions: readonly string[]): string | null {
  const allowed = new Set(allowFunctions.map((name) => name.toLowerCase()));
  for (const match of text.matchAll(/\b([a-z_]\w*)\s*\(/gi)) {
    const lower = (match[1] ?? "").toLowerCase();
    // An alias list such as `AS "u" (a)`, which `asNameParenthesis` covers.
    if (lower === QUOTED_NAME && /\bas\s+$/i.test(text.slice(0, match.index))) continue;
    if (!SQL_KEYWORDS.has(lower) && !isSupportedFunction(lower) && !allowed.has(lower)) {
      return lower;
    }
  }
  return null;
}

/** Whether a parenthesized list sits beside a comparison operator or before `IN`. */
function hasRowValue(text: string): boolean {
  for (const match of text.matchAll(/\(/g)) {
    let before = match.index - 1;
    while (before >= 0 && /\s/.test(text[before] ?? "")) before--;
    let nameStart = before;
    while (nameStart >= 0 && /\w/.test(text[nameStart] ?? "")) nameStart--;
    const name = text.slice(nameStart + 1, before + 1).toLowerCase();
    if (name !== "" && !SQL_KEYWORDS.has(name)) continue;
    const close = closingParenthesis(text, match.index);
    ROW_VALUE_FOLLOWER.lastIndex = close + 1;
    const besideOperator = "<>=".includes(text[before] ?? "_") || ROW_VALUE_FOLLOWER.test(text);
    if (besideOperator && listItems(text.slice(match.index + 1, close)).length > 1) return true;
  }
  return false;
}

function blankedConstruct(
  text: string,
  context: SqlTextContext,
  allowed: AllowedSql,
): RejectedSql | null {
  const firstRejected = (checks: readonly Check[]): RejectedSql | null => {
    const found = checks.find(
      ([construct, check]) => !allowed.allow?.includes(construct) && check(),
    );
    return found === undefined ? null : { construct: found[0] };
  };
  let placed: Clause[] | undefined;
  const placedClauses = () => (placed ??= clauses(text, context));
  const rejectedName = () => {
    const name = rejectedFunction(text, allowed.allowFunctions ?? []);
    return name === null ? null : { function: name };
  };
  return (
    firstRejected([
      ...TEXT_CONSTRUCTS.map(([pattern, construct]): Check => [
        construct,
        () => pattern.test(text),
      ]),
      ["updateFrom", () => hasUpdateFrom(text)],
      ["untypedLeft", () => hasUntypedLeft(text, context)],
      ["vector", () => vectorMisuse(text, context, placedClauses())],
    ]) ??
    rejectedName() ??
    firstRejected([
      ["rowValue", () => hasRowValue(text)],
      ["cast", () => text.includes("::")],
      ["isOther", () => isOtherOperand(text, context)],
      ["conflictTarget", () => CONFLICT_WITHOUT_TARGET.test(text)],
      ...clauseChecks(text, context, placedClauses()),
    ])
  );
}

/**
 * The first construct TailorDB rejects in SQL text, a whole statement or a fragment of one.
 * @param sql - SQL text with `$n` placeholders
 * @param context - What the placeholders and the text's position stand for
 * @returns The construct as messages name it, or `null` when the text has none
 */
export function unsupportedSqlConstruct(sql: string, context: SqlTextContext): string | null {
  const rejected = blankedConstruct(blankSql(sql), context, {});
  return rejected === null ? null : rejectedSqlText(rejected);
}

/**
 * The first SQL TailorDB rejects in a statement about to run, whose `$n` placeholders are all
 * parameters. Only `SELECT`, `INSERT`, `UPDATE`, `DELETE`, and `WITH` statements are checked.
 * @param sql - The statement
 * @param allowed - Constructs and functions to let through
 * @returns The rejected SQL, or `null` when the statement has none or is not checked
 */
export function unsupportedStatementConstruct(
  sql: string,
  allowed: AllowedSql,
): RejectedSql | null {
  const text = blankSql(sql);
  return CHECKED_STATEMENT.test(text) ? blankedConstruct(text, STATEMENT, allowed) : null;
}
