import { createHash } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { collect } from './diff.mjs';
import { github, HttpError, isCurrent, publish, snapshot } from './github.mjs';
import { formatReport } from './report.mjs';
import { runSem } from './sem.mjs';

const env = process.env;
const warn = message => console.log(`::warning::PR Entity Diff: ${message}`);

async function main() {
  let stage = 'Read the workflow event';
  try {
    if (env.GITHUB_SERVER_URL !== 'https://github.com' || env.GITHUB_API_URL !== 'https://api.github.com' ||
        !['pull_request', 'pull_request_target'].includes(env.GITHUB_EVENT_NAME)) {
      warn('Use a pull_request or pull_request_target workflow on GitHub.com');
      return;
    }
    const event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
    const target = snapshot(env.GITHUB_REPOSITORY, event.number, event.pull_request);
    const api = github(env['INPUT_GITHUB-TOKEN']);
    const prPath = `/repos/${target.repo}/pulls/${target.number}`;
    stage = 'Read the current pull request';
    if (!isCurrent(await api(prPath), target)) {
      warn('Skipped because the pull request changed or closed');
      return;
    }
    stage = 'Collect changed files';
    const input = await collect(api, target, env.INPUT_EXCLUDE);
    stage = 'Run sem in Docker (check Linux, Docker, the pinned download and processing limits)';
    const result = await runSem(input.files);
    stage = 'Format the entity report';
    const report = formatReport(target, input, result);
    stage = 'Write the job summary';
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, report + '\n');
    stage = 'Update the pull request comment';
    const workflow = (env.GITHUB_WORKFLOW_REF ?? '').split('@')[0];
    const id = createHash('sha256').update(JSON.stringify([workflow, env.GITHUB_JOB])).digest('hex');
    const marker = `<!-- pr-entity-diff:${id} -->`;
    const status = await publish(api, target, marker, report);
    if (status === 'stale') warn('Skipped comment because the pull request changed or closed');
    if (status === 'comment-limit') warn('Comment search limit reached. See the job summary');
  } catch (error) {
    if (stage === 'Update the pull request comment' && error instanceof HttpError &&
        [401, 403, 404].includes(error.status)) {
      warn('Comment unavailable. Check pull-requests permissions and see the job summary');
      return;
    }
    const http = error instanceof HttpError ? ` (HTTP ${error.status})` : '';
    warn(`${stage} failed${http}`);
  }
}

await main();
