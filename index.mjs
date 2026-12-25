import { appendFile, readFile } from 'node:fs/promises';
import { collect, filterFiles } from './diff.mjs';
import { commentMarker, github, HttpError, publish, snapshot } from './github.mjs';
import { FOOTER, formatReport } from './report.mjs';
import { formatReview, readOptions } from './review.mjs';
import { runSem } from './sem.mjs';

const env = process.env;
const warn = message => console.log(`::warning::PR Entity Diff: ${message}`);
const summarize = async text => {
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, text + '\n');
};

async function main() {
  let stage = 'Read the workflow event';
  let reported = false;
  try {
    if (env.GITHUB_SERVER_URL !== 'https://github.com' || env.GITHUB_API_URL !== 'https://api.github.com' ||
        !['pull_request', 'pull_request_target'].includes(env.GITHUB_EVENT_NAME)) {
      warn('Use a pull_request or pull_request_target workflow on GitHub.com');
      return;
    }
    const event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
    const target = snapshot(env.GITHUB_REPOSITORY, event.number, event.pull_request);
    const api = github(env['INPUT_GITHUB-TOKEN']);
    stage = 'Read the exclude input (see Exclude paths in the README)';
    const include = filterFiles(env.INPUT_EXCLUDE);
    stage = 'Read the view, sections and empty-comment inputs (see Choose a view in the README)';
    const view = readOptions(env.INPUT_VIEW, env.INPUT_SECTIONS, env['INPUT_EMPTY-COMMENT']);
    stage = 'Collect changed files';
    const input = await collect(api, target, include);
    stage = 'Run sem in Docker (check Linux, Docker, the pinned download and processing limits)';
    const result = await runSem(input.files, (view.certificate || view.complexity) && {
      url: `https://github.com/${target.repo}.git`, token: env['INPUT_GITHUB-TOKEN'],
      base: input.merge, head: target.head, certificate: view.certificate, complexity: view.complexity
    });
    stage = 'Format the entity report';
    const { body, empty } = view.list ? formatReport(target, input, result)
      : formatReview(target, input, result, view, include);
    const report = body + FOOTER;
    stage = 'Write the job summary';
    await summarize(report);
    reported = true;
    stage = 'Update the pull request comment';
    const marker = commentMarker(env.GITHUB_WORKFLOW_REF, env.GITHUB_JOB);
    const status = await publish(api, target, marker, report, !empty || view.emptyComment);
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
    if (!reported) await summarize(`## PR Entity Diff\n\nNo report for this run. ${stage} failed${http}.\n${FOOTER}`).catch(() => {});
  }
}

await main();
