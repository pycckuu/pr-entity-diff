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
const stub = status => `globalThis.fetch = async (url, { method }) => {
  if (method === 'POST') console.log('POST ' + url);
  if (String(url).includes('/compare/')) {
    return Response.json({ merge_base_commit: { sha: '${'3'.repeat(40)}' }, files: [{ filename: 'notes.md', status: 'added' }] });
  }
  return Response.json(String(url).includes('/comments?') ? [] : ${JSON.stringify(pr)}, { status: ${status} });
}`;

async function run(t, inputs, status = 403) {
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
      GITHUB_STEP_SUMMARY: summary, 'INPUT_GITHUB-TOKEN': 'test', 'INPUT_EMPTY-COMMENT': 'true', ...inputs
    } });
  return { stdout, summary: await readFile(summary, 'utf8') };
}

test('writes the job summary when the token cannot read or comment on the pull request', async t => {
  const { stdout, summary } = await run(t, {});
  assert.match(summary, /^## PR Entity Diff\n[\s\S]*Nothing to list[\s\S]*marketplace\/actions\/pr-entity-diff/);
  assert.match(stdout, /::warning::.*Comment unavailable/);
});

test('keeps the report in the job summary when the comment request fails', async t => {
  const { stdout, summary } = await run(t, {}, 502);
  assert.match(stdout, /::warning::.*Update the pull request comment failed \(HTTP 502\)/);
  assert.equal(summary.match(/## PR Entity Diff/g).length, 1);
  assert.doesNotMatch(summary, /No report/);
});

test('names the exclude input when it is invalid', async t => {
  const { stdout, summary } = await run(t, { INPUT_EXCLUDE: '**/{a,b}.ts' });
  assert.match(stdout, /::warning::.*exclude input.* failed/);
  assert.match(summary, /No report for this run\. .*exclude input/);
});

test('names the view inputs when one is invalid', async t => {
  for (const inputs of [{ INPUT_VIEW: 'long' }, { INPUT_SECTIONS: 'code, blame' }, { 'INPUT_EMPTY-COMMENT': 'yes' }]) {
    const { stdout, summary } = await run(t, inputs);
    assert.match(stdout, /::warning::.*view, sections and empty-comment inputs.* failed/);
    assert.match(summary, /No report for this run\.[\s\S]*marketplace\/actions\/pr-entity-diff/);
  }
});

test('creates no comment when there is nothing to list', async t => {
  const { stdout, summary } = await run(t, { 'INPUT_EMPTY-COMMENT': '' }, 200);
  assert.doesNotMatch(stdout, /::warning::/);
  assert.match(summary, /Nothing to list/);
  assert.doesNotMatch(summary, /not available/);
  assert.doesNotMatch(stdout, /POST/);
  assert.match((await run(t, { 'INPUT_EMPTY-COMMENT': 'true' }, 200)).stdout, /POST \S+\/issues\/12\/comments/);
});

test('keeps the plain list as a view', async t => {
  const { summary } = await run(t, { INPUT_VIEW: 'list' });
  assert.match(summary, /0 named changes · 0 formatting or comment changes\n\nNo changes to named entities/);
});
