import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterFiles } from '../diff.mjs';
import { formatReview, readOptions } from '../review.mjs';

const head = '2'.repeat(40);
const merge = '3'.repeat(40);
const target = { repo: 'sample/repo', number: 12, base: '1'.repeat(40), head };
const stats = { excluded: 0, skipped: 0, limited: 0, fileListCapped: false };
const at = (path, lines, ref = head) => `https://github.com/sample/repo/blob/${ref}/${path}#${lines}`;

function change(filePath, id, changeType = 'modified', rest = {}) {
  const parts = id.split('::');
  return { filePath, entityId: `${filePath}::${id}`, entityType: parts[0], entityName: parts.at(-1), changeType,
    startLine: 1, endLine: 2, beforeContent: 'a\nb', afterContent: 'a\nc\nd', structuralChange: true, ...rest };
}
const caller = (entity, file, line, rest = {}) =>
  ({ entity, file, line, kind: 'calls', type: 'function', test: false, touchedByChange: false, ...rest });
const proof = rest => ({ signatureChanges: [], untouchedCallers: [], affectedTests: [], cone: { dependentFiles: [] }, ...rest });

function report(changes, { certificate, complexity, view, sections, exclude, files } = {}) {
  const input = { merge, stats, files: files ?? [...new Set(changes.map(item => item.filePath))].map(filePath => ({ filePath })) };
  return formatReview(target, input, { changes, binaryChanges: [], certificate, complexity },
    readOptions(view, sections), filterFiles(exclude));
}

test('reads a view or an own set of sections', () => {
  assert.deepEqual([...readOptions().sections], ['signatures', 'code', 'tests']);
  assert.deepEqual([...readOptions('short').sections], ['signatures']);
  assert.equal(readOptions('full').sections.size, 6);
  assert.equal(readOptions('list').list, true);
  const own = readOptions('list', 'code,\n tests');
  assert.deepEqual([[...own.sections], own.list, own.certificate, own.complexity], [['code', 'tests'], false, false, false]);
  for (const args of [['long'], ['', 'code blame'], ['', '', 'yes'], ['toString']]) assert.throws(() => readOptions(...args));
});

test('separates code from tests and prints qualified names, sizes and line links', () => {
  const changes = [
    change('lib.py', 'class::Lab::run', 'modified', { startLine: 7, endLine: 9 }),
    change('src/l.rs', 'impl::Foo::go'),
    change('src/l.rs', 'module::tests::works'),
    change('lib.py', 'function::other@L12', 'modified', { entityName: 'other', startLine: 12, endLine: 12 }),
    change('lib.py', 'function::gone', 'deleted', { startLine: 1, oldStartLine: 4, oldEndLine: 5, afterContent: null }),
    change('a.py', 'function::same', 'modified', { structuralChange: false, beforeContent: 'x', afterContent: 'x\n# c' }),
    ...['tests/a.py', 'pkg/test_a.py', 'polls/tests.py', 'a_test.go', 'a.spec.ts', 'a.test.fixture.ts', 'src/ATest.java'].map(path => change(path, 'function::t'))
  ];
  const { body } = report(changes);
  assert.match(body, /5 changes in code · 8 in tests/);
  const [code, tests] = body.split('<summary>Tests (8)</summary>');
  assert.ok(code.includes(`- Modified [\` Lab.run \` L7](${at('lib.py', 'L7-L9')}) +2 −1\n`));
  assert.ok(code.includes('` Foo.go `') && code.includes('` other `'));
  assert.ok(code.includes(`- Removed [\` gone \` L4](${at('lib.py', 'L4-L5', merge)}) +0 −2\n`));
  assert.match(code, /<summary>Formatting and comments \(1\)<\/summary>[\s\S]*` same `/);
  assert.ok(tests.includes('` tests.works `') && tests.trimEnd().split('</details>').length === 2);
  assert.match(report(changes, { view: 'full' }).body, /### Tests\n/);
});

test('folds new definitions into the outer new one', () => {
  const { body } = report([
    change('a.py', 'class::New', 'added'), change('a.py', 'class::New::one', 'added', { entityType: 'function' }),
    change('a.py', 'class::New::two', 'added', { entityType: 'method' }),
    change('a.py', 'function::f', 'added'), change('a.py', 'function::f::g', 'added'), change('a.py', 'function::f::g::h', 'added'),
    change('a.py', 'class::Old'), change('a.py', 'class::Old::fresh', 'added'),
    change('a.go', 'type::T', 'added'), change('a.go', 'type::T::outside', 'added', { startLine: 8, endLine: 9 })
  ]);
  assert.match(body, /6 changes in code/);
  assert.match(body, /` T\.outside ` L8/);
  assert.match(body, /` New ` L1\]\(\S+\) with 2 methods/);
  assert.match(body, /` f ` L1\]\(\S+\) with 2 nested definitions/);
  assert.match(body, /` Old\.fresh `/);
});

test('shows a changed signature as a diff', () => {
  const signature = (before, after, path = 'a.ts', rest = {}) => report([change(path, 'function::f', 'modified', { oldStartLine: 9, ...rest })],
    { view: 'short', files: [{ filePath: path, oldFilePath: 'old.ts' }], certificate: proof({ signatureChanges: [
      { file: path, line: 1, entity: 'f', before, after, callers: [caller('g', 'b.ts', 3)] }] }) }).body;
  const shown = (before, after, path, lines = [before, after]) => assert.ok(signature(before, after, path).includes(
    `L1](${at(path ?? 'a.ts', 'L1-L2')}) in \` ${path ?? 'a.ts'} \` ([before](${at('old.ts', 'L9', merge)}))\n` +
    `  \`\`\`diff\n  - ${lines[0]}\n  + ${lines[1]}\n  \`\`\`\n  - Used by unchanged code: [\` g \` L3]`), signature(before, after, path));
  const hidden = (...args) => assert.match(signature(...args), /Nothing to list/);
  shown('f(a: A, b: B)', 'f(b: B, a: A, c = /,/)');
  shown('pub(crate) fn f(a: u8)', 'pub fn f(a: u8)', 'a.rs');
  shown('def f(end=")", s: bool=False): return 1', 'def f(end=")", s: bool=True): return 2', 'a.py',
    ['def f(end=")", s: bool=False)', 'def f(end=")", s: bool=True)']);
  shown('const f = memo(({ a }: P) => { x() })', 'const f = memo(({ a }: Q) => { y() })', 'a.tsx',
    ['const f = memo(({', 'const f = memo(({'].map((text, index) => `${text} a }: ${'PQ'[index]})`));
  const long = 'parameter, '.repeat(15);
  shown(`f(${long}old, ${long}x)`, `f(${long}new, ${long}x)`, 'a.ts', ['old', 'new'].map(text =>
    `…parameter, parameter, parameter, parameter, ${text}, parameter, parameter, parameter, parameter,…`));
  hidden('def f(p="[", c=1): return c', 'def f(p="[", c=1): return p', 'a.py');
  hidden('const f = wrap(async (a) => { x() })', 'const f = wrap(async (a) => { y() })');
  hidden('const f = wrap(1)', 'const f = wrap(2)');
  hidden("('x', 1)", "('x', 2)", 'a.py');
  hidden('f(a, b)', 'f(a, /* c */ b)', 'a.ts', { structuralChange: false, beforeContent: 'x', afterContent: '// c\nx' });
  shown('const f = memo((g: () => void, n: number) => { x() })', 'const f = memo((g: () => void, n: string) => { x() })', 'a.tsx',
    ['const f = memo((g: () => void, n: number)', 'const f = memo((g: () => void, n: string)']);
  shown('const f = async(g: () => void, n: A) =>', 'const f = async(g: () => void, n: B) =>');
  hidden('const f = memo(function X({ a }: P) { return a })', 'const f = memo(function X({ a }: P) { return a.map(i => i) })', 'a.tsx');
  shown('def f(a="@", b="\u200b", c=1)', 'def f(a="＠", b="\u200c", c=2)', 'a.py',
    ['def f(a="＠", b="\\u{200b}", c=1)', 'def f(a="\\u{ff20}", b="\\u{200c}", c=2)']);
  for (const args of [['func (s *S) f(a int, b int)', 'func (s *S) f(', 'a.go'], ['f(): Promise<void>', 'f(): Promise<'],
    ['f(): number', 'f()', 'a.ts', { afterContent: 'f(): { ok: boolean } { return x }' }]]) {
    const cut = signature(...args);
    assert.match(cut, /The text of the signature changed\. Compare it/);
    assert.doesNotMatch(cut, /```/);
  }
});

test('lists unchanged code that uses a changed or removed entity', () => {
  const changes = [change('a.py', 'function::f', 'modified', { startLine: 5 }), change('a.py', 'function::new', 'added', { startLine: 5 }),
    change('a.py', 'function::gone', 'deleted', { oldStartLine: 5, oldEndLine: 6 }), change('tests/a.py', 'function::t'),
    change('a.py', 'function::over@L20', 'modified', { entityName: 'over', startLine: 20 }),
    change('old.py', 'function::moved', 'deleted', { oldStartLine: 2 }), change('new.py', 'function::moved', 'added', { startLine: 30 }),
    change('tests/a.py', 'function::gone', 'added'), change('new.py', 'class::Other::gone', 'added', { startLine: 40 }),
    change('new.py', 'function::lost', 'deleted', { oldStartLine: 7 })];
  const files = ['a.py', 'tests/a.py', 'old.py'].map(filePath => ({ filePath })).concat({ filePath: 'new.py', oldFilePath: 'before.py' });
  const callers = [caller('one', 'b.py', 3), caller('one', 'b.py', 3), caller('touched', 'b.py', 9, { touchedByChange: true }),
    caller('tested', 'b.py', 9, { test: true }), caller('spec', 'tests/b.py', 9), caller('imported', 'b.py', 9, { kind: 'imports' }),
    caller('base', 'b.py', 9, { kind: 'dispatch' }), caller('exported', 'b.py', 9, { kind: 'typeref', type: 'export' }),
    ...[1, 2, 3, 4, 5].map(line => caller('near', 'a.py', line))];
  const untouchedCallers = [{ file: 'a.py', line: 5, entity: 'f', change: 'modified', callers },
    { file: 'a.py', line: 5, entity: 'gone', change: 'deleted', callers: [caller('last', 'c.py', 8)] },
    { file: 'a.py', line: 20, entity: 'over', change: 'modified', callers: [caller('overload', 'c.py', 8)] },
    { file: 'old.py', line: 2, entity: 'moved', change: 'deleted', callers: [caller('mover', 'c.py', 8)] },
    { file: 'before.py', line: 7, entity: 'lost', change: 'deleted', callers: [caller('last', 'c.py', 8)] },
    { file: 'tests/a.py', line: 1, entity: 't', change: 'modified', callers }, { file: 'other.py', line: 1, entity: 'x', change: 'modified', callers }];
  const { body } = report(changes, { certificate: proof({ untouchedCallers }), view: 'full', complexity: [], files });
  assert.ok(body.includes(`- Removed: [\` lost \` L7](${at('before.py', 'L7', merge)}) in \` before.py \`\n  - Unchanged`));
  assert.ok(body.includes(`Removed: [\` gone \` L5](${at('a.py', 'L5-L6', merge)}) in \` a.py \`\n  - Unchanged code used it: [\` last \` L8](${at('c.py', 'L8', merge)}) in \` c.py \`\n`));
  assert.ok(body.includes(`← [\` one \` L3](${at('b.py', 'L3')}) in \` b.py \`, [\` near \` L1](${at('a.py', 'L1')}), `));
  assert.match(body, /` near ` L4\]\(\S+\) and 1 more\n/);
  assert.match(body, /can miss some or name a wrong one/);
  for (const name of ['touched', 'tested', 'spec', 'imported', 'exported', 'base', 'overload', 'mover', 'other.py']) assert.ok(!body.includes(name), name);
});

test('counts the reach and applies the exclude input to it', () => {
  const certificate = proof({ affectedTests: ['tests/a.py', 'old/tests/b.py', 'tests/changed.py'],
    signatureChanges: [{ file: 'old/a.py', line: 1, entity: 'f', before: 'f(a)', after: 'f(b)', callers: [] }],
    untouchedCallers: [{ file: 'a.py', line: 1, entity: 'f', change: 'modified', callers: [caller('hidden', 'old/z.py', 1)] }],
    cone: { dependentFiles: ['b.py', 'old/b.py', 'tests/a.py', 'pkg/test_b.py'] } });
  const { body } = report([change('a.py', 'function::f'), change('tests/changed.py', 'function::t')],
    { certificate, complexity: [], view: 'full', exclude: 'old/**' });
  assert.match(body, /1 other code file and 2 other test files depend on this pull request\./);
  assert.ok(body.includes(`- [\` tests/a.py \`](https://github.com/sample/repo/blob/${head}/tests/a.py)`));
  assert.ok(!body.includes('old/') && !body.includes('[` tests/changed.py'));
});

test('lists only new code with high complexity', () => {
  const entry = (name, line, value, isNew) => ({ file: 'a.py', name, line, cyclomatic: [null, value], new: isNew });
  const { body } = report([change('a.py', 'class::A', 'added'), change('a.py', 'class::A::big', 'added', { startLine: 3 }),
    change('a.py', 'function::ten', 'added', { startLine: 30 }), change('a.py', 'function::old', 'modified', { startLine: 40 })],
  { sections: 'complexity', complexity: [entry('A.big', 3, 11, true), entry('ten', 30, 10, true), entry('old', 40, 50)] });
  assert.match(body, /- \[` A\.big ` L3\]\(\S+\) has cyclomatic complexity 11\n/);
  assert.equal(body.match(/has cyclomatic/g).length, 1);
});

test('still lists the changes when sem certify gives no result', () => {
  const { body, empty } = report([change('a.py', 'function::f'), change('tests/a.py', 'function::t')], { view: 'short' });
  assert.match(body, /Signatures and callers are not available for this run\./);
  assert.match(body, /` f `[\s\S]*` t `/);
  assert.equal(empty, false);
  assert.match(report([change('a.py', 'function::f')], { sections: 'complexity' }).body, /Complexity is not available[\s\S]*` f `/);
});

test('reports nothing to list only when the selected sections are empty', () => {
  const quiet = report([change('a.py', 'function::f')], { view: 'short', certificate: proof() });
  assert.match(quiet.body, /Nothing to list/);
  assert.doesNotMatch(quiet.body, /depend|reach/);
  assert.equal(quiet.empty, true);
  assert.equal(report([change('tests/a.py', 'function::f')], { certificate: proof() }).empty, false);
});

test('keeps hostile names, paths and signatures inside code', () => {
  const evil = 'x`</details>\n<img>@someone';
  const path = 'a](x)<b>`@someone.py';
  const changes = [change(path, 'function::f', 'added', { entityId: null, entityName: evil }), change('a.py', 'function::f')];
  const { body } = report(changes, { certificate: proof({ signatureChanges: [{ file: 'a.py', line: 1, entity: 'f',
    before: 'f(a)', after: `f(a, ${evil})`, callers: [caller(evil, path, 1)] }], affectedTests: [`tests/${path}`] }), view: 'full', complexity: [] });
  const outside = body.replace(/ {2}```diff\n[^`]*\n {2}```\n/g, '').replace(/` [^`\n]* `/g, '');
  assert.match(outside, /Check these[\s\S]*Used by/);
  assert.doesNotMatch(outside, /@someone|<img>|<b>/);
  assert.equal(body.split('\n').filter(line => line.startsWith('</details>')).length, outside.match(/<details>/g).length);
  assert.ok(!body.includes('@someone'));
});

test('limits a large report and closes every fold', () => {
  const many = (file, count) => Array.from({ length: count }, (_, index) =>
    change(file, `function::${'n'.repeat(150)}${index}`, 'added', { startLine: index + 1 }));
  const { body } = report([...many('a.py', 40_000), ...many('tests/a.py', 40_000)], { certificate: proof() });
  assert.ok(Buffer.byteLength(body) < 60_000);
  assert.match(body, /Report limit: showing \d+ of 80000 entries/);
  assert.equal(body.split('<details>').length, body.split('</details>').length);
});
