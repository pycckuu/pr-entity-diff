import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const entry = fileURLToPath(new URL('../index.mjs', import.meta.url));
const pr = { state: 'open', base: { sha: '1'.repeat(40) }, head: { sha: '2'.repeat(40) } };

// Answer GitHub requests in the child process. Refuse everything except the comparison.
const stub = status => `globalThis.fetch = async url => String(url).includes('/compare/')
  ? Response.json({ merge_base_commit: { sha: '${'3'.repeat(40)}' }, files: [{ filename: 'notes.md', status: 'added' }] })
  : new Response('{}', { status: ${status} });`;

async function run(t, exclude, status = 403) {
  const dir = await mkdtemp(join(tmpdir(), 'pr-entity-diff-test-'));
  t.after(() => rm(dir, { recursive: true }));
  const event = join(dir, 'event.json');
  const summary = join(dir, 'summary.md');
  await writeFile(event, JSON.stringify({ number: 12, pull_request: pr }));
  await writeFile(summary, '');
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(stub(status)), entry], { env: {
      PATH: process.env.PATH, GITHUB_SERVER_URL: 'https://github.com', GITHUB_API_URL: 'https://api.github.com',
      GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event, GITHUB_REPOSITORY: 'sample/repo',
      GITHUB_STEP_SUMMARY: summary, 'INPUT_GITHUB-TOKEN': 'test', INPUT_EXCLUDE: exclude
    } });
  return { stdout, summary: await readFile(summary, 'utf8') };
}

test('writes the job summary when the token cannot read or comment on the pull request', async t => {
  const { stdout, summary } = await run(t, '');
  assert.match(summary, /^## PR Entity Diff\n/);
  assert.match(stdout, /::warning::.*Comment unavailable/);
});

test('keeps the report in the job summary when the comment request fails', async t => {
  const { stdout, summary } = await run(t, '', 502);
  assert.match(stdout, /::warning::.*Update the pull request comment failed \(HTTP 502\)/);
  assert.equal(summary.match(/## PR Entity Diff/g).length, 1);
  assert.doesNotMatch(summary, /No report/);
});

test('names the exclude input when it is invalid', async t => {
  const { stdout, summary } = await run(t, '**/{a,b}.ts');
  assert.match(stdout, /::warning::.*exclude input.* failed/);
  assert.match(summary, /No report for this run\. .*exclude input/);
});
