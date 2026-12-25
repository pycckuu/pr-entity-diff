import { posix } from 'node:path';
import { HttpError, sha } from './github.mjs';

export const MAX_FILES = 80;
export const MAX_FILE_BYTES = 192 * 1024;
const MAX_INPUT_BYTES = 4 * 1024 * 1024;
export const MAX_SOURCE_REQUESTS = 120;
const extensions = new Set((
  '.ts .tsx .mts .cts .js .jsx .mjs .cjs .es6 .py .pyi .go .rs .java .c .h .cpp .cc .cxx ' +
  '.hpp .hh .hxx .rb .cs .php .swift .kt .kts .dart .scala .zig .lua .ex .exs'
).split(' '));
const generated = /(?:^|\/)(?:vendor|node_modules|dist|build|generated|__generated__)(?:\/|$)|(?:\.min|\.gen|\.generated|\.g)\.[^/]+$|(?:_generated\.go|\.pb\.go|_pb2\.py|\.designer\.cs|\.lock(?:\.json)?|(?:^|\/)go\.sum)$/i;

function validPath(path) {
  return typeof path === 'string' && path.length <= 2048 &&
    path.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes('\0'));
}

export function filterFiles(spec = '') {
  if (spec.length > 4096) throw new Error('Exclude input is too long');
  const patterns = spec.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (patterns.length > 32 || patterns.some(pattern => /[^\p{L}\p{N} .*?_/@+\-]/u.test(pattern) ||
      pattern.length > 128 || (pattern.match(/\*/g) ?? []).length > 8)) {
    throw new Error('Invalid exclude glob');
  }
  return path => extensions.has(posix.extname(path).toLowerCase()) &&
    !generated.test(path) && !patterns.some(pattern => posix.matchesGlob(path, pattern));
}

// Go defines this marker: https://go.dev/s/generatedcode
// Look for it only in the comments above the package clause.
function generatedGo(path, content) {
  const header = content.match(/^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/)[0];
  return /\.go$/i.test(path) && /(?:^\uFEFF?|\n)\/\/ Code generated [^\n]* DO NOT EDIT\.\r?(?:\n|$)/.test(header);
}

// Read both versions and build the parser input. Return null for generated code.
async function fileChanges(read, before, after) {
  const beforeContent = before ? await read(before.ref, before.path) : null;
  const afterContent = after ? await read(after.ref, after.path) : null;
  if ([[before, beforeContent], [after, afterContent]]
    .every(([side, content]) => !side || generatedGo(side.path, content))) return null;
  if (!before) return [{ filePath: after.path, status: 'added', oldFilePath: null, beforeContent, afterContent }];
  if (!after) return [{ filePath: before.path, status: 'deleted', oldFilePath: null, beforeContent, afterContent }];
  if (before.path === after.path) {
    return [{ filePath: after.path, status: 'modified', oldFilePath: null, beforeContent, afterContent }];
  }
  // Parse both languages at their own paths when a rename changes the extension.
  if (posix.extname(before.path) !== posix.extname(after.path)) {
    return [
      { filePath: before.path, status: 'deleted', beforeContent, afterContent: null },
      { filePath: after.path, status: 'added', beforeContent: null, afterContent }
    ];
  }
  return [{ filePath: after.path, status: 'renamed', oldFilePath: before.path, beforeContent, afterContent }];
}

class SkippedFile extends Error {}
class SourceLimit extends Error {}

function reader(api, repo) {
  const trees = new Map();
  const blobs = new Map();
  let requests = 0;
  let entries = 0;
  function get(path) {
    if (requests >= MAX_SOURCE_REQUESTS) throw new SourceLimit();
    requests++;
    return api(`/repos/${repo}/git/${path}`);
  }
  async function fileAt(ref, path) {
    const parts = path.split('/');
    if (parts.length > 24) throw new SkippedFile();
    let tree = ref;
    for (const [index, part] of parts.entries()) {
      if (!trees.has(tree)) {
        const result = await get(`trees/${tree}`);
        if (!Array.isArray(result.tree) || result.truncated ||
            entries + result.tree.length > 150_000) {
          trees.set(tree, null);
        } else {
          entries += result.tree.length;
          trees.set(tree, new Map(result.tree.map(({ path, sha, type, mode, size }) =>
            [path, { sha, type, mode, size }])));
        }
      }
      const entry = trees.get(tree)?.get(part);
      if (!entry || !sha(entry.sha)) throw new SkippedFile();
      if (index === parts.length - 1 && entry.type === 'blob') {
        return entry;
      }
      if (entry.type !== 'tree') throw new SkippedFile();
      tree = entry.sha;
    }
    throw new SkippedFile();
  }
  return async (ref, path) => {
    const entry = await fileAt(ref, path);
    if (!['100644', '100755'].includes(entry.mode) || !Number.isSafeInteger(entry.size) ||
        entry.size < 0 || entry.size > MAX_FILE_BYTES) throw new SkippedFile();
    if (blobs.has(entry.sha)) return blobs.get(entry.sha);
    const blob = await get(`blobs/${entry.sha}`);
    if (blob.encoding !== 'base64' || typeof blob.content !== 'string') throw new SkippedFile();
    const data = Buffer.from(blob.content, 'base64');
    if (data.length !== entry.size || data.includes(0)) throw new SkippedFile();
    try {
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
      blobs.set(entry.sha, content);
      return content;
    } catch {
      throw new SkippedFile();
    }
  };
}

export async function collect(api, target, include = filterFiles()) {
  const { repo, base, head } = target;
  const comparison = await api(`/repos/${repo}/compare/${base}...${head}?per_page=1`);
  const merge = comparison.merge_base_commit?.sha;
  if (!sha(merge) || !Array.isArray(comparison.files)) throw new Error('Invalid GitHub comparison');
  const read = reader(api, repo);
  const files = [];
  const stats = { excluded: 0, skipped: 0, limited: 0, fileListCapped: comparison.files.length >= 300 };
  let inputBytes = 2;
  for (const file of comparison.files.slice(0, 300)) {
    const path = file.filename;
    const renamed = file.status === 'renamed';
    const old = renamed ? file.previous_filename : path;
    if (!validPath(path) || !validPath(old)) {
      stats.skipped++;
      continue;
    }
    const before = !['added', 'copied'].includes(file.status) && include(old);
    const after = file.status !== 'removed' && include(path);
    if (!before && !after) {
      stats.excluded++;
      continue;
    }
    if (files.length >= MAX_FILES || inputBytes >= MAX_INPUT_BYTES) {
      stats.limited++;
      continue;
    }
    if (!['added', 'copied', 'removed', 'modified', 'renamed', 'changed'].includes(file.status)) {
      stats.skipped++;
      continue;
    }
    try {
      const changes = await fileChanges(read, before && { ref: merge, path: old }, after && { ref: head, path });
      if (!changes) {
        stats.excluded++;
        continue;
      }
      const bytes = Buffer.byteLength(JSON.stringify(changes)) - 1;
      if (files.length + changes.length > MAX_FILES || inputBytes + bytes > MAX_INPUT_BYTES) {
        stats.limited++;
        continue;
      }
      files.push(...changes);
      inputBytes += bytes;
    } catch (error) {
      if (error instanceof SourceLimit) {
        stats.limited++;
        continue;
      }
      if (!(error instanceof SkippedFile) && !(error instanceof HttpError && error.status === 404)) throw error;
      stats.skipped++;
    }
  }
  return { files, merge, stats };
}
