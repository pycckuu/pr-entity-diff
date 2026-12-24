import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { collect, filterFiles, MAX_FILES, MAX_SOURCE_REQUESTS } from '../diff.mjs';
import { BOT_ID, commentMarker, publish } from '../github.mjs';
import { formatReport } from '../report.mjs';
import { verifyArchive } from '../sem.mjs';

const base = '1'.repeat(40);
const head = '2'.repeat(40);
const merge = '3'.repeat(40);
const tree = '4'.repeat(40);
const blobBefore = '5'.repeat(40);
const blobAfter = '6'.repeat(40);
const target = { repo: 'sample/repo', number: 12, base, head };
const stats = { excluded: 0, skipped: 0, limited: 0, fileListCapped: false };
const compare = `/repos/sample/repo/compare/${base}...${head}?per_page=1`;
const git = '/repos/sample/repo/git';
const marker = '<!-- pr-entity-diff:test -->';
const open = { state: 'open', base: { sha: base }, head: { sha: head } };

function regular(path, sha, content = 'abc') {
  return { path, sha, type: 'blob', mode: '100644', size: Buffer.byteLength(content) };
}

function mock(routes) {
  return async (url, method, data) => {
    const key = method ? method + ' ' + url : url;
    assert.ok(Object.hasOwn(routes, key), `Unexpected request ${key}`);
    const value = routes[key];
    return typeof value === 'function' ? value(data) : value;
  };
}

test('filters generated and unsupported files and accepts extra globs', () => {
  const match = filterFiles('fixtures/**\n**/*.local.ts\n');
  for (const path of ['Cargo.lock', 'pnpm-lock.yaml', 'test/x.min.js', 'src/foo.pb.go',
    'vendor/lib.rs', 'src/generated/file.ts', 'readme.md', 'fixtures/one.ts', 'src/bar.local.ts']) {
    assert.equal(match(path), false, path);
  }
  for (const path of ['src/file.ts', 'lib.py', 'bin.rs', 'api.go']) assert.equal(match(path), true, path);
  assert.throws(() => filterFiles('**/{a,b}.ts'), /Invalid exclude/);
});

test('reads renamed and deleted files from the merge base using the old path', async () => {
  const api = mock({
    [compare]: { merge_base_commit: { sha: merge }, files: [
      { filename: 'app/app/app.py', previous_filename: 'old.py', status: 'renamed' },
      { filename: 'gone.py', status: 'removed' },
      { filename: 'symlink.py', status: 'added' }
    ] },
    [`${git}/trees/${merge}`]: {
      tree: [regular('old.py', blobBefore), regular('gone.py', blobBefore)]
    },
    [`${git}/trees/${head}`]: { tree: [
      { path: 'app', sha: tree, type: 'tree' },
      { ...regular('symlink.py', blobAfter), mode: '120000' }
    ] },
    [`${git}/trees/${tree}`]: { tree: [{ path: 'app', sha: '7'.repeat(40), type: 'tree' }] },
    [`${git}/trees/${'7'.repeat(40)}`]: { tree: [regular('app.py', blobAfter)] },
    [`${git}/blobs/${blobBefore}`]: { encoding: 'base64', content: 'YWJj' },
    [`${git}/blobs/${blobAfter}`]: { encoding: 'base64', content: 'ZGVm' }
  });
  const result = await collect(api, target);
  assert.equal(result.merge, merge);
  assert.deepEqual(result.files, [
    { filePath: 'app/app/app.py', oldFilePath: 'old.py', status: 'renamed',
      beforeContent: 'abc', afterContent: 'def' },
    { filePath: 'gone.py', oldFilePath: null, status: 'deleted', beforeContent: 'abc', afterContent: null }
  ]);
  assert.equal(result.stats.skipped, 1);
});

test('discloses missing files and bounds a large PR', async () => {
  const filenames = Array.from({ length: 300 }, (_, index) => `file-${index}.ts`);
  let reads = 0;
  const api = mock({
    [compare]: { merge_base_commit: { sha: merge }, files: filenames.map(filename => ({ filename, status: 'added' })) },
    [`${git}/trees/${head}`]: { tree: filenames.map(filename => regular(filename, blobAfter)) },
    [`${git}/blobs/${blobAfter}`]: () => {
      reads++;
      return { encoding: 'base64', content: 'YWJj' };
    }
  });
  const result = await collect(api, target);
  assert.equal(reads, 1);
  assert.equal(result.stats.limited, 300 - MAX_FILES);
  assert.equal(result.stats.fileListCapped, true);
  const changes = result.files.flatMap(file => [1, 2, 3].map(line => ({
    filePath: file.filePath, entityName: 'item', changeType: 'added', entityType: 'function', startLine: line
  })));
  const report = formatReport(target, result, { changes, binaryChanges: [] });
  assert.match(report, /showing 160 of 240/);
  assert.match(report, /maximum of 300 files/);
  assert.match(report, /220 files beyond the processing limits/);
});

test('marks files omitted at the source API request limit', async () => {
  const filenames = Array.from({ length: 75 }, (_, index) => `file-${index}.ts`);
  const hash = value => String(value).padStart(40, 'a');
  let reads = 0;
  const api = async path => {
    if (path === compare) {
      return { merge_base_commit: { sha: merge }, files: filenames.map(filename => ({ filename, status: 'modified' })) };
    }
    reads++;
    if (path === `${git}/trees/${merge}`) return { tree: filenames.map((name, i) => regular(name, hash(i))) };
    if (path === `${git}/trees/${head}`) return { tree: filenames.map((name, i) => regular(name, hash(i + 100))) };
    assert.match(path, /\/git\/blobs\//);
    return { encoding: 'base64', content: 'YWJj' };
  };
  const result = await collect(api, target);
  assert.equal(reads, MAX_SOURCE_REQUESTS);
  assert.equal(result.files.length, (MAX_SOURCE_REQUESTS - 2) / 2);
  assert.equal(result.stats.limited, filenames.length - result.files.length);
});

test('scopes comment markers to the workflow file and job across branches', () => {
  const workflow = 'sample/repo/.github/workflows/report';
  const original = commentMarker(workflow + '@one.yml@refs/heads/main', 'job');
  assert.equal(original, commentMarker(workflow + '@one.yml@refs/heads/topic@refs/test', 'job'));
  assert.notEqual(original, commentMarker(workflow + '@two.yml@refs/heads/main', 'job'));
  assert.notEqual(original, commentMarker(workflow + '@one.yml@refs/heads/main', 'other-job'));
});

test('renders names as literals and builds safe source links', () => {
  const path = 'folder/[link](x)@someone<>.ts';
  const input = {
    merge, stats, files: [{ filePath: path, oldFilePath: 'prev.ts' }, { filePath: 'gone.ts' }]
  };
  const report = formatReport(target, input, { binaryChanges: [], changes: [
    { filePath: path, entityName: 'new\n`![a](x)<img>@someone\u202e', changeType: 'moved',
      oldEntityName: 'old', entityType: 'function', startLine: 10, endLine: 12 },
    { filePath: 'gone.ts', entityName: 'gone', changeType: 'deleted', entityType: 'class', oldStartLine: 3 },
    { filePath: path, entityName: 'tidy', changeType: 'modified', entityType: 'function', structuralChange: false },
    { filePath: path, entityName: 'ignored', changeType: 'added', entityType: 'chunk' }
  ] });
  assert.match(report, /Renamed .*old.*new/);
  assert.match(report, /Formatting and comments\n[\s\S]*tidy/);
  assert.ok(report.includes(`/blob/${head}/folder/%5Blink%5D%28x%29%40someone%3C%3E.ts#L10-L12`));
  assert.ok(report.includes(`/blob/${merge}/gone.ts#L3`));
  for (const raw of ['@someone', '\n`![a]', '\u202e', 'ignored']) assert.ok(!report.includes(raw), raw);
});

test('only updates its own bot comment and checks the current PR head', async () => {
  const comments = '/repos/sample/repo/issues/12/comments';
  const good = { user: { type: 'Bot', id: BOT_ID }, id: 33, body: marker + '\nold' };
  const human = { ...good, id: 12, user: { type: 'User', id: 42 } };
  const anotherBot = { ...good, id: 55, user: { type: 'Bot', id: 30 } };
  const api = mock({
    [comments + '?per_page=100&page=1']: [human, anotherBot, good],
    '/repos/sample/repo/pulls/12': open,
    'PATCH /repos/sample/repo/issues/comments/33': ({ body }) => assert.equal(body, marker + '\nreport')
  });
  assert.equal(await publish(api, target, marker, 'report'), 'updated');
  const stale = mock({
    [comments + '?per_page=100&page=1']: [human, anotherBot, good],
    '/repos/sample/repo/pulls/12': { ...open, head: { sha: base } }
  });
  assert.equal(await publish(stale, target, marker, 'report'), 'stale');
  const create = mock({
    [comments + '?per_page=100&page=1']: [human, anotherBot],
    '/repos/sample/repo/pulls/12': open,
    ['POST ' + comments]: ({ body }) => assert.equal(body, marker + '\nreport')
  });
  assert.equal(await publish(create, target, marker, 'report'), 'created');
});

test('rejects a bad sem archive checksum', () => {
  const bytes = Buffer.from('archive');
  const expected = createHash('sha256').update(bytes).digest('hex');
  assert.doesNotThrow(() => verifyArchive(bytes, expected));
  assert.throws(() => verifyArchive(Buffer.from('different'), expected), /checksum mismatch/);
});
