import { describe, expect, it } from 'vitest';
import {
  compileProjection,
  DEFAULT_PROJECTION_LIMITS,
  isProjectionError,
  type ProjectionError,
  type ProjectionLimit,
  type ProjectionSyntax,
  project,
} from '../../src/apivault/projection.js';

const STORE = {
  store: {
    book: [
      { category: 'reference', author: 'Nigel Rees', title: 'Sayings of the Century', price: 8.95 },
      { category: 'fiction', author: 'Evelyn Waugh', title: 'Sword of Honour', price: 12.99 },
      { category: 'fiction', author: 'Herman Melville', title: 'Moby Dick', isbn: '0-553-21311-3', price: 8.99 },
      { category: 'fiction', author: 'J. R. R. Tolkien', title: 'The Lord of the Rings', isbn: '0-395', price: 22.99 },
    ],
    bicycle: { color: 'red', price: 399 },
  },
  'odd key': { 'with.dot': 1 },
};

/** Parse a JSON text, as the gateway does for an upstream body. */
const json = (text: string): unknown => JSON.parse(text);

function errorOf(fn: () => unknown): ProjectionError {
  try {
    fn();
  } catch (error) {
    if (isProjectionError(error)) return error;
    throw error;
  }
  throw new Error('expected a ProjectionError');
}

function timed<T>(fn: () => T): { ms: number; value: T | undefined; error: unknown } {
  const start = performance.now();
  try {
    const value = fn();
    return { ms: performance.now() - start, value, error: undefined };
  } catch (error) {
    return { ms: performance.now() - start, value: undefined, error };
  }
}

/** A value nested `depth` levels: `{a: {a: ... {a: 1}}}`, built without recursion. */
function deepObject(depth: number): unknown {
  let value: unknown = 1;
  for (let i = 0; i < depth; i++) value = { a: value };
  return value;
}

/** A wide and fairly deep tree: every node has `fanout` children named a..; leaves are numbers. */
function bushyTree(levels: number, fanout: number): unknown {
  let level: unknown = 1;
  for (let i = 0; i < levels; i++) {
    const node: Record<string, unknown> = {};
    for (let j = 0; j < fanout; j++) node[String.fromCharCode(97 + j)] = level;
    level = node;
  }
  return level;
}

describe('JSONPath subset', () => {
  const cases: Array<[string, unknown]> = [
    ['$', [STORE]],
    ['$.store.bicycle.color', ['red']],
    ["$['store']['bicycle']['color']", ['red']],
    ['$["odd key"]["with.dot"]', [1]],
    ['$.store.book[0].title', ['Sayings of the Century']],
    ['$.store.book[-1].title', ['The Lord of the Rings']],
    ['$.store.book[9].title', []],
    ['$.store.book[*].author', ['Nigel Rees', 'Evelyn Waugh', 'Herman Melville', 'J. R. R. Tolkien']],
    ['$.store.bicycle.*', ['red', 399]],
    ['$.store.book[1:3].price', [12.99, 8.99]],
    ['$.store.book[:2].price', [8.95, 12.99]],
    ['$.store.book[-2:].price', [8.99, 22.99]],
    ['$.store.book[::2].price', [8.95, 8.99]],
    ['$.store.book[::-1].price', [22.99, 8.99, 12.99, 8.95]],
    ['$.store.book[1:1].price', []],
    ['$.store.book[::0].price', []],
    ['$..author', ['Nigel Rees', 'Evelyn Waugh', 'Herman Melville', 'J. R. R. Tolkien']],
    ['$.store..price', [8.95, 12.99, 8.99, 22.99, 399]],
    ['$..book[2].title', ['Moby Dick']],
    ['$..book[?(@.isbn)].title', ['Moby Dick', 'The Lord of the Rings']],
    ['$..book[?(!@.isbn)].title', ['Sayings of the Century', 'Sword of Honour']],
    ['$.store.book[?(@.price < 10)].title', ['Sayings of the Century', 'Moby Dick']],
    ['$.store.book[?(@.price <= 8.99)].title', ['Sayings of the Century', 'Moby Dick']],
    ['$.store.book[?(@.price > 20)].title', ['The Lord of the Rings']],
    ['$.store.book[?(@.price >= 22.99)].title', ['The Lord of the Rings']],
    ["$.store.book[?(@.category == 'reference')].author", ['Nigel Rees']],
    ['$.store.book[?(@.category != "fiction")].author', ['Nigel Rees']],
    ["$.store.book[?(@.category == 'fiction' && @.price < 10)].title", ['Moby Dick']],
    [
      "$.store.book[?(@.price > 20 || @.category == 'reference')].title",
      ['Sayings of the Century', 'The Lord of the Rings'],
    ],
    [
      "$.store.book[?((@.price > 20 || @.price < 9) && @.category == 'fiction')].title",
      ['Moby Dick', 'The Lord of the Rings'],
    ],
    ['$.store.book[?@.price == 8.95].title', ['Sayings of the Century']],
    ['$.store.book[?(@.missing == null)].title', []],
    ['$.store.book[?(@.missing != 1)].title', STORE.store.book.map((b) => b.title)],
    ["$.store.book[?(@['title'] == 'Moby Dick')].price", [8.99]],
    ['$.store[?(@.color == "red")].price', [399]],
    ['$.store.book[0].nope.deeper', []],
    ['$.store.bicycle[0]', []],
  ];
  it.each(cases)('%s', (expression, expected) => {
    expect(project(STORE, 'jsonpath', expression)).toEqual(expected);
  });

  it('compares arrays and objects in filters by value', () => {
    const data = { items: [{ tags: ['a', 'b'] }, { tags: ['a'] }, { tags: null }] };
    expect(project(data, 'jsonpath', "$.items[?(@.tags[0] == 'a' && @.tags[1] == 'b')].tags")).toEqual([['a', 'b']]);
    expect(project(data, 'jsonpath', '$.items[?(@.tags == null)]')).toEqual([{ tags: null }]);
    expect(project([1, 'b', true, null], 'jsonpath', '$[?(@ == true)]')).toEqual([true]);
    expect(project([3, 'x', 1], 'jsonpath', '$[?(@ < 2)]')).toEqual([1]);
    expect(project(['b', 'a', 3], 'jsonpath', "$[?(@ < 'b')]")).toEqual(['a']);
  });

  it.each([
    ['store', 0],
    ['$.', 2],
    ['$store', 1],
    ['$.store[', 8],
    ['$.store[?(@.a = 1)]', 14],
    ["$.store['unterminated]", 8],
    ['$.store[?(1)]', 10],
    ['$.store[?(@.a == )]', 17],
    ['$..', 3],
    ['$.a[1.5]', 5],
  ])('refuses %s as invalid_projection at its position', (expression, position) => {
    const error = errorOf(() => compileProjection('jsonpath', expression));
    expect(error.code).toBe('invalid_projection');
    expect(error.position).toBe(position);
  });
});

describe('JMESPath subset', () => {
  const people = json(`{
    "people": [
      {"name": "a", "age": 30, "tags": ["x"], "address": {"city": "Hanoi"}},
      {"name": "b", "age": 25, "tags": [], "address": {"city": "Paris"}},
      {"name": "c", "age": 41, "tags": ["x", "y"]}
    ],
    "nested": [[1, 2], [3, [4]], 5],
    "obj": {"k1": {"v": 1}, "k2": {"v": 2}, "k3": {"w": 3}},
    "flag": true,
    "empty": [],
    "text": "hello world"
  }`);
  const cases: Array<[string, unknown]> = [
    ['people[0].name', 'a'],
    ['people[-1].name', 'c'],
    ['people[5].name', null],
    ['"people"[1]."name"', 'b'],
    ['people[*].name', ['a', 'b', 'c']],
    ['people[*].address.city', ['Hanoi', 'Paris']],
    ['people[:2].name', ['a', 'b']],
    ['people[::-1].name', ['c', 'b', 'a']],
    ['people[1:].age', [25, 41]],
    ['obj.*.v', [1, 2]],
    ['nested[]', [1, 2, 3, [4], 5]],
    ['nested[][]', [1, 2, 3, 4, 5]],
    ['people[*].tags[]', ['x', 'x', 'y']],
    ['people[?age > `29`].name', ['a', 'c']],
    ['people[?age >= `30` && age < `41`].name', ['a']],
    ['people[?age < `26` || name == `"c"`].name', ['b', 'c']],
    ["people[?name != 'a'].name", ['b', 'c']],
    ['people[?!address].name', ['c']],
    ['people[?tags].name', ['a', 'c']],
    ['people[?address.city == `"Paris"`] | [0].age', 25],
    ['people[0].[name, age]', ['a', 30]],
    [
      'people[*].{n: name, c: address.city}',
      [
        { n: 'a', c: 'Hanoi' },
        { n: 'b', c: 'Paris' },
        { n: 'c', c: null },
      ],
    ],
    ['{first: people[0].name, count: length(people)}', { first: 'a', count: 3 }],
    ['[flag, empty]', [true, []]],
    ['people | length(@)', 3],
    ['length(text)', 11],
    ['length(obj)', 3],
    ['keys(obj)', ['k1', 'k2', 'k3']],
    ['contains(people[*].name, `"b"`)', true],
    ["contains(text, 'world')", true],
    ["starts_with(text, 'hell')", true],
    ['to_string(people[0].age)', '30'],
    ['to_string(people[0].tags)', '["x"]'],
    ["to_string('s')", 's'],
    ['sort_by(people, &age)[*].name', ['b', 'a', 'c']],
    ['sort_by(people, &name)[-1].age', 41],
    ['missing || `"fallback"`', 'fallback'],
    ['flag && text', 'hello world'],
    ['empty && text', []],
    ['!empty', true],
    ['`{"a": [1, 2]}`.a[1]', 2],
    ["'raw literal'", 'raw literal'],
    ['@.flag', true],
    ['people[0].age == `30`', true],
    ['people[0] == people[0]', true],
    ['people[0].name < `"b"`', null],
    ['missing.deeper[0].x', null],
    ['flag[0]', null],
    ['text.*', null],
    ['people[*].missing', []],
  ];
  it.each(cases)('%s', (expression, expected) => {
    expect(project(people, 'jmespath', expression)).toEqual(expected);
  });

  it.each([
    ['people[', 7],
    ['people[0', 8],
    ['a = b', 2],
    ['foo(bar)', 3],
    ['"quoted"(x)', 0],
    ['{a b}', 3],
    ['[a,]', 3],
    ['`{bad json`', 0],
    ["'unterminated", 0],
    ['a.', 2],
    ['a[::0]', 5],
    ['a $ b', 2],
    ['&a', 0],
    ['[&a]', 1],
  ])('refuses %s as invalid_projection at its position', (expression, position) => {
    const error = errorOf(() => project(people, 'jmespath', expression));
    expect(error.code).toBe('invalid_projection');
    expect(error.position).toBe(position);
  });

  it('refuses function calls on the wrong types with the call position', () => {
    for (const expression of ['length(flag)', 'keys(people)', 'starts_with(text, `1`)', 'sort_by(people, &tags)']) {
      const error = errorOf(() => project(people, 'jmespath', expression));
      expect(error.code).toBe('invalid_projection');
      expect(typeof error.position).toBe('number');
    }
    expect(errorOf(() => project(people, 'jmespath', 'length(text, text)')).message).toContain('expects 1 argument');
  });

  it('is deterministic and reusable once compiled', () => {
    const compiled = compileProjection('jmespath', 'people[?age > `20`].{n: name}');
    const first = JSON.stringify(compiled.evaluate(people));
    for (let i = 0; i < 5; i++) expect(JSON.stringify(compiled.evaluate(people))).toBe(first);
  });
});

describe('prototype pollution is inert', () => {
  const hostile = json(
    '{"__proto__": {"polluted": true}, "constructor": {"prototype": {"polluted": true}}, "list": [{"__proto__": {"x": 1}}]}',
  );
  const syntaxes: ProjectionSyntax[] = ['jsonpath', 'jmespath'];

  it('reads __proto__ and constructor as plain own data', () => {
    expect(project(hostile, 'jsonpath', '$.__proto__.polluted')).toEqual([true]);
    expect(project(hostile, 'jsonpath', "$['constructor']['prototype'].polluted")).toEqual([true]);
    expect(project(hostile, 'jmespath', '"__proto__".polluted')).toBe(true);
    expect(project(hostile, 'jmespath', 'list[*]."__proto__".x')).toEqual([1]);
    // Inherited members are never reached.
    expect(project({ a: 1 }, 'jsonpath', '$.constructor')).toEqual([]);
    expect(project({ a: 1 }, 'jsonpath', '$.toString')).toEqual([]);
    expect(project({ a: 1 }, 'jmespath', 'constructor')).toBeNull();
    expect(project({ a: 1 }, 'jmespath', '"__proto__"')).toBeNull();
    expect(project([1], 'jmespath', 'length')).toBeNull();
  });

  it('builds results that cannot reach a prototype', () => {
    const result = project(hostile, 'jmespath', '{"__proto__": "__proto__", constructor: constructor}') as Record<
      string,
      unknown
    >;
    expect(Object.getPrototypeOf(result)).toBeNull();
    expect(Object.keys(result)).toEqual(['__proto__', 'constructor']);
    expect(JSON.stringify(result)).toBe(
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}',
    );
    const literal = project({}, 'jmespath', '`{"__proto__": {"polluted": true}}`') as object;
    expect(Object.hasOwn(literal, '__proto__')).toBe(true);
    for (const syntax of syntaxes) project(hostile, syntax, syntax === 'jsonpath' ? '$..polluted' : '*.*');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');
  });
});

describe('budgets on hostile input', () => {
  // Unbounded work on these inputs takes seconds; the bound leaves room for a loaded test host.
  const LIMIT_MS = 250;

  function expectTooComplex(fn: () => unknown, limit: ProjectionLimit) {
    project({}, 'jmespath', '@'); // warm the engine so the timing measures the refusal alone
    const { ms, error } = timed(fn);
    expect(isProjectionError(error)).toBe(true);
    expect((error as ProjectionError).code).toBe('projection_too_complex');
    expect((error as ProjectionError).limit).toBe(limit);
    expect(ms).toBeLessThan(LIMIT_MS);
  }

  it('refuses a long expression before reading it', () => {
    const long = `$${'.a'.repeat(DEFAULT_PROJECTION_LIMITS.maxExpressionLength)}`;
    expectTooComplex(() => compileProjection('jsonpath', long), 'expression_length');
    expectTooComplex(() => compileProjection('jmespath', 'a'.repeat(10_000)), 'expression_length');
  });

  it('refuses an expression with too many parts or too much nesting', () => {
    expectTooComplex(
      () => compileProjection('jsonpath', `$[?${Array.from({ length: 100 }, () => '@.a').join('&&')}]`),
      'expression_nodes',
    );
    expectTooComplex(
      () => compileProjection('jmespath', Array.from({ length: 256 }, () => 'a').join('.')),
      'expression_nodes',
    );
    expectTooComplex(() => compileProjection('jmespath', `${'('.repeat(100)}a${')'.repeat(100)}`), 'nesting');
    expectTooComplex(() => compileProjection('jsonpath', `$[?${'('.repeat(100)}@.a${')'.repeat(100)}]`), 'nesting');
    expectTooComplex(() => compileProjection('jmespath', `${'!'.repeat(200)}a`), 'nesting');
  });

  it('stops recursive descent into a deeply nested value at the depth limit', () => {
    const deep = deepObject(50_000);
    expectTooComplex(() => project(deep, 'jsonpath', '$..a'), 'depth');
    expectTooComplex(() => project(deep, 'jmespath', 'to_string(@)'), 'depth');
  });

  it('stops repeated recursive descent over a large value at the work budget', () => {
    const tree = bushyTree(6, 8); // about 300k nodes
    expectTooComplex(() => project(tree, 'jsonpath', '$..*..*..*'), 'visits');
    expectTooComplex(() => project(tree, 'jsonpath', '$..a..a..a..a'), 'visits');
  });

  it('stops pathological filters at the work budget', () => {
    const rows = Array.from({ length: 50_000 }, (_, i) => ({ a: i, b: { c: [i, i] } }));
    const clause = '@.b.c[1] == @.a';
    const filter = `$[?(${Array.from({ length: 20 }, () => clause).join(' || ')} && @.a < 0)]`;
    expect(filter.length).toBeLessThanOrEqual(DEFAULT_PROJECTION_LIMITS.maxExpressionLength);
    expectTooComplex(() => project(rows, 'jsonpath', filter), 'visits');
    const jmes = `[?${Array.from({ length: 20 }, () => 'b.c[1] == a').join(' || ')} && a < \`0\`]`;
    expectTooComplex(() => project(rows, 'jmespath', jmes), 'visits');
  });

  it('refuses a result that expands past the output cap', () => {
    // Each multiselect doubles the serialized size while creating only two references.
    const doubling = `[@, @]${' | [@, @]'.repeat(40)}`;
    expectTooComplex(() => project({ data: 'x'.repeat(1000) }, 'jmespath', doubling), 'output');
    expectTooComplex(() => project({ s: 'y'.repeat(1000) }, 'jmespath', 's', { maxOutputBytes: 100 }), 'output');
  });

  it('refuses deep equality on deep values at the depth limit', () => {
    const left = deepObject(10_000);
    const data = { x: left, y: deepObject(10_000) };
    expectTooComplex(() => project(data, 'jmespath', 'x == y'), 'depth');
  });

  it('accepts a large but legitimate result', () => {
    const rows = Array.from({ length: 50_000 }, (_, i) => ({ id: i, name: `row ${i}` }));
    const ids = project(rows, 'jmespath', '[*].id') as number[];
    expect(ids).toHaveLength(50_000);
    expect(project(rows, 'jsonpath', '$[-1].name')).toEqual(['row 49999']);
  });

  it('rejects invalid limit overrides', () => {
    expect(() => compileProjection('jmespath', 'a', { maxVisits: 0 })).toThrow(RangeError);
  });
});
