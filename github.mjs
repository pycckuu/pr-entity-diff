import { createHash } from 'node:crypto';

export const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
export const repoName = value => typeof value === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(value) && !/\/\.{1,2}$/.test(value);

export class HttpError extends Error {
  constructor(status) {
    super(`GitHub API returned HTTP ${status}`);
    this.status = status;
  }
}

export async function boundedBody(response, limit) {
  const buffers = [];
  let size = 0;
  if (!response.body) return Buffer.alloc(0);
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('Response exceeded the size limit');
    buffers.push(chunk);
  }
  return Buffer.concat(buffers, size);
}

export function github(token) {
  if (!token) throw new Error('Missing GitHub token');
  let requests = 0;
  return async (path, method = 'GET', body) => {
    if (++requests > 600) throw new Error('GitHub API request limit reached');
    const url = new URL(path, 'https://api.github.com');
    if (url.origin !== 'https://api.github.com') throw new Error('Unexpected API host');
    const response = await fetch(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'x-github-api-version': '2022-11-28'
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(response.status);
    }
    const result = await boundedBody(response, 24 * 1024 * 1024);
    return JSON.parse(result.toString('utf8'));
  };
}

export function snapshot(repo, number, pr) {
  if (!repoName(repo) || !Number.isSafeInteger(number) || number < 1 ||
      !sha(pr.base?.sha) || !sha(pr.head?.sha)) {
    throw new Error('Invalid pull request snapshot');
  }
  return { repo, number, base: pr.base.sha, head: pr.head.sha };
}

export function isCurrent(pr, target) {
  return pr.state === 'open' && pr.base?.sha === target.base && pr.head?.sha === target.head;
}

export function commentMarker(workflowRef = '', job = '') {
  const delimiter = workflowRef.indexOf('@refs/');
  const workflow = delimiter < 0 ? workflowRef : workflowRef.slice(0, delimiter);
  const id = createHash('sha256').update(JSON.stringify([workflow, job])).digest('hex');
  return `<!-- pr-entity-diff:${id} -->`;
}

export const BOT_ID = 41898282;

export async function publish(api, target, marker, report, create = true) {
  const { repo, number } = target;
  let owned;
  for (let page = 1; page <= 20; page++) {
    const comments = await api(`/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(comments)) throw new Error('Invalid comment list');
    owned = comments.find(comment => comment.user?.id === BOT_ID && comment.user.type === 'Bot' &&
      typeof comment.body === 'string' && comment.body.startsWith(marker + '\n') &&
      Number.isSafeInteger(comment.id) && comment.id > 0);
    if (owned || comments.length < 100) break;
    if (page === 20) return 'comment-limit';
  }
  if (!owned && !create) return 'empty';
  if (!isCurrent(await api(`/repos/${repo}/pulls/${number}`), target)) return 'stale';
  const body = marker + '\n' + report;
  if (owned?.body === body) return 'unchanged';
  if (owned) {
    await api(`/repos/${repo}/issues/comments/${owned.id}`, 'PATCH', { body });
  } else {
    await api(`/repos/${repo}/issues/${number}/comments`, 'POST', { body });
  }
  return owned ? 'updated' : 'created';
}
