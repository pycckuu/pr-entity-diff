// Run the real download, checksum, Docker and sem path. Needs Linux and Docker.
// The action turns failures into warnings, so this script calls its modules directly.
import assert from 'node:assert/strict';
import { formatReport } from '../report.mjs';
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
assert.equal(formatReport({ repo: 'sample/repo', number: 1, head }, { files, merge, stats }, await runSem(files)), expected);

// About 29 MiB of parser output. The report must survive and count every entity.
const many = Array.from({ length: 80 }, (_, file) => ({ filePath: `m${file}.py`, oldFilePath: null, status: 'added',
  beforeContent: null, afterContent: Array.from({ length: 1000 }, (_, i) => `def f${i}(): return ${i}\n`).join('') }));
assert.match(formatReport({ repo: 'sample/repo', number: 1, head }, { files: many, merge, stats }, await runSem(many)),
  /showing 160 of 80000 entries/);

const [platform] = CHECKSUMS[process.arch];
CHECKSUMS[process.arch] = [platform, '0'.repeat(64)];
await assert.rejects(runSem(files), /checksum mismatch/);
console.log(`sem ${platform}: report and checksum rejection are correct`);
