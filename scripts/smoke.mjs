// Run the real download, checksum, Docker and sem path. Needs Linux and Docker.
// The action turns failures into warnings, so this script calls its modules directly.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { filterFiles } from '../diff.mjs';
import { formatReport } from '../report.mjs';
import { formatReview, readOptions } from '../review.mjs';
import { CHECKSUMS, runSem } from '../sem.mjs';

const head = '2'.repeat(40);
const merge = '3'.repeat(40);
const stats = { excluded: 0, skipped: 0, limited: 0, fileListCapped: false };
const files = [
  { filePath: 'new.py', oldFilePath: 'old.py', status: 'renamed',
    beforeContent: 'def keep(x):\n    return x + 123\n\ndef drop(n):\n    return n / 493\n\ndef same():\n    return 1\n',
    afterContent: 'def keep(x):\n    return x + 124\n\ndef same():\n    return 1\n' },
  { filePath: 'api.ts', oldFilePath: null, status: 'modified',
    beforeContent: 'export function open() {\n  return 1;\n}\n\nfunction neat(y) {\n  return y * 17;\n}\n',
    afterContent: 'function open() {\n  return 1;\n}\n\nfunction neat(y) {\n    return y * 17;\n}\n' }
];
const link = (ref, path, start, end) => `([line ${start}](https://github.com/sample/repo/blob/${ref}/${path}#L${start}-L${end}))`;
const expected = `## PR Entity Diff

Head \` ${head.slice(0, 12)} \` · 3 named changes · 1 formatting or comment change

### Named changes

\` old.py \` → \` new.py \`

- Modified \` function \` \` keep \` ${link(head, 'new.py', 1, 2)}
- Removed \` function \` \` drop \` ${link(merge, 'old.py', 4, 5)}

\` api.ts \`

- Modified \` function \` \` open \` ${link(head, 'api.ts', 1, 3)}

### Formatting and comments

\` api.ts \`

- Modified \` function \` \` neat \` ${link(head, 'api.ts', 5, 7)}
`;
assert.equal(formatReport({ repo: 'sample/repo', number: 1, head }, { files, merge, stats }, await runSem(files)).body, expected);

// About 29 MiB of parser output. The report must survive and count every entity.
const many = Array.from({ length: 80 }, (_, file) => ({ filePath: `m${file}.py`, oldFilePath: null, status: 'added',
  beforeContent: null, afterContent: Array.from({ length: 1000 }, (_, i) => `def f${i}(): return ${i}\n`).join('') }));
assert.match(formatReport({ repo: 'sample/repo', number: 1, head }, { files: many, merge, stats }, await runSem(many)).body,
  /showing 160 of 80000 entries/);

// Compare two commits of a real repository with sem certify.
const origin = mkdtempSync(join(tmpdir(), 'pr-entity-diff-smoke-'));
const git = (...args) => execFileSync('git', ['-C', origin, '-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', ...args],
  { encoding: 'utf8' }).trim();
const commit = contents => {
  for (const [path, content] of Object.entries(contents)) {
    mkdirSync(dirname(join(origin, path)), { recursive: true });
    writeFileSync(join(origin, path), content);
  }
  git('add', '--all');
  git('commit', '--quiet', '--message', 'smoke');
  return git('rev-parse', 'HEAD');
};
try {
  git('init', '--quiet');
  // Commit the files as they are. Git does not send this file with a fetch.
  mkdirSync(join(origin, '.git/info'), { recursive: true });
  writeFileSync(join(origin, '.git/info/attributes'), '* -working-tree-encoding\n');
  const lib = { before: 'def price(net):\n    return net * 2\n\ndef old_rate():\n    return 21\n',
    after: 'def price(net, rate):\n    return net * rate\n\ndef choose(x):\n' +
      Array.from({ length: 12 }, (_, i) => `    if x == ${i}:\n        return ${i * 7}\n`).join('') };
  const base = commit({
    'lib.py': lib.before,
    'shop.py': 'from lib import price, old_rate\n\ndef total(items):\n    return sum(price(i) for i in items) + old_rate()\n',
    'tests/test_lib.py': 'from lib import price\n\ndef test_price():\n    assert price(1) == 2\n',
    // These rules must not hide a file from the analysis.
    '.gitattributes': '/tests export-ignore\nshop.py working-tree-encoding=UTF-16\n'
  });
  const tip = commit({ 'lib.py': lib.after });
  const changed = [{ filePath: 'lib.py', oldFilePath: null, status: 'modified', beforeContent: lib.before, afterContent: lib.after }];
  const source = { url: `file://${origin}`, base, head: tip, certificate: true, complexity: true };
  const full = await runSem(changed, source);
  const at = (ref, lines) => `https://github.com/sample/repo/blob/${ref}/${lines}`;
  const { body } = formatReview({ repo: 'sample/repo', number: 1, head: tip }, { files: changed, merge: base, stats }, full,
    readOptions('full'), filterFiles());
  for (const text of [
    '1 other code file and 1 other test file depend on this pull request.',
    `- Removed: [\` old_rate \` L4](${at(base, 'lib.py#L4-L5')}) in \` lib.py \`\n  - Unchanged code used it: [\` total \` L3](${at(base, 'shop.py#L3')}) in \` shop.py \``,
    `- [\` price \` L1](${at(tip, 'lib.py#L1-L2')}) in \` lib.py \` ([before](${at(base, 'lib.py#L1-L2')}))\n  \`\`\`diff\n  - def price(net)\n  + def price(net, rate)\n  \`\`\`\n  - Used by unchanged code: [\` total \` L3]`,
    'has cyclomatic complexity 13',
    `- [\` tests/test_lib.py \`](${at(tip, 'tests/test_lib.py')})`
  ]) assert.ok(body.includes(text), `${text}\n---\n${body}`);
  // A failure in this part must not lose the report.
  const partial = await runSem(changed, { ...source, head: '0'.repeat(40) });
  assert.deepEqual([partial.changes.length > 0, partial.certificate, partial.complexity], [true, undefined, undefined]);
} finally {
  rmSync(origin, { recursive: true });
}

const [platform] = CHECKSUMS[process.arch];
CHECKSUMS[process.arch] = [platform, '0'.repeat(64)];
await assert.rejects(runSem(files), /checksum mismatch/);
console.log(`sem ${platform}: reports and checksum rejection are correct`);
