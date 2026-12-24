const labels = new Map([
  ['added', 'Added'], ['modified', 'Modified'], ['deleted', 'Removed'],
  ['renamed', 'Renamed'], ['moved', 'Moved'], ['reordered', 'Reordered']
]);
const placeholders = new Set(['chunk', 'orphan', 'module-level', 'binary', 'file', 'text']);
const MAX_ROWS = 160;
const MAX_REPORT_BYTES = 56_000;

function countOf(value, label) {
  return `${value} ${label}${value === 1 ? '' : 's'}`;
}

function literal(value) {
  const clean = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '�')
    .replaceAll('`', 'ˋ').replaceAll('@', '＠');
  const short = clean.length > 200 ? clean.slice(0, 199).toWellFormed() + '…' : clean;
  return '` ' + short + ' `';
}

function encodePath(path) {
  return path.split('/').map(part => encodeURIComponent(part.toWellFormed())
    .replace(/[!'()*]/g, character => '%' + character.charCodeAt(0).toString(16))).join('/');
}

function lineLink(target, ref, path, start, end) {
  if (!Number.isSafeInteger(start) || start < 1) return '';
  const range = Number.isSafeInteger(end) && end > start ? `-L${end}` : '';
  return ` ([line ${start}](https://github.com/${target.repo}/blob/${ref}/${encodePath(path)}#L${start}${range}))`;
}

// sem also reports removed exports, attributes and indentation as non-structural.
// Call a change formatting only when the code matches without comments and spacing.
function sameCode(path, before, after) {
  if (typeof before !== 'string' || typeof after !== 'string') return false;
  const comments = /\.(?:pyi?|rb|exs?)$/i.test(path) ? /#.*/g
    : /\.lua$/i.test(path) ? /--.*/g : /\/\*[\s\S]*?(?:\*\/|$)|\/\/.*/g;
  const indented = /\.(?:pyi?|scala)$/i.test(path);
  const normalize = text => {
    const lines = text.replace(comments, '').split('\n').filter(line => line.trim());
    const widths = indented ? lines.map(line => line.search(/\S/)) : [];
    const levels = [...new Set(widths)].sort((a, b) => a - b);
    const code = lines.join('\n').trim().replace(/\s+/g, ' ').replace(/(?<!\w) | (?!\w)/g, '');
    return widths.map(width => levels.indexOf(width)).join() + '\n' + code;
  };
  return normalize(before) === normalize(after);
}

export function formatReport(target, input, result) {
  if (!Array.isArray(result.changes) || !Array.isArray(result.binaryChanges)) {
    throw new Error('Invalid sem report');
  }
  const paths = new Map(input.files.map(file => [file.filePath, file]));
  const groups = [new Map(), new Map()];
  let hidden = 0;
  let named = 0;
  let cosmetic = 0;
  for (const change of result.changes) {
    const file = paths.get(change.filePath);
    if (!file || !labels.has(change.changeType) || typeof change.entityName !== 'string' ||
        !change.entityName || typeof change.entityType !== 'string' || placeholders.has(change.entityType)) {
      hidden++;
      continue;
    }
    const renamed = typeof change.oldEntityName === 'string' && change.oldEntityName &&
      change.oldEntityName !== change.entityName;
    const textOnly = !renamed && change.changeType === 'modified' && change.structuralChange === false &&
      sameCode(file.filePath, change.beforeContent, change.afterContent);
    const removed = change.changeType === 'deleted';
    const path = removed ? (file.oldFilePath ?? file.filePath) : file.filePath;
    const link = lineLink(target, removed ? input.merge : target.head, path,
      removed ? (change.oldStartLine ?? change.startLine) : change.startLine,
      removed ? (change.oldEndLine ?? change.endLine) : change.endLine);
    const label = renamed ? 'Renamed' : labels.get(change.changeType);
    const name = renamed ? literal(change.oldEntityName) + ' → ' + literal(change.entityName) : literal(change.entityName);
    const row = `- ${label} ${literal(change.entityType)} ${name}${link}\n`;
    const group = groups[Number(textOnly)];
    if (!group.has(file)) group.set(file, []);
    group.get(file).push(row);
    if (textOnly) cosmetic++;
    else named++;
  }
  let body = `## PR Entity Diff\n\nHead ${literal(target.head.slice(0, 12))} · ${countOf(named, 'named change')} · ${countOf(cosmetic, 'formatting or comment change')}\n`;
  if (!named && !cosmetic) body += '\nNo changes to named entities found in the files analyzed.\n';
  let shown = 0;
  for (const [index, group] of groups.entries()) {
    if (!group.size) continue;
    body += index === 0 ? '\n### Named changes\n' : '\n### Formatting and comments\n';
    for (const [file, rows] of group) {
      let heading = '\n' + (file.oldFilePath ? literal(file.oldFilePath) + ' → ' : '') +
        literal(file.filePath) + '\n\n';
      for (const row of rows) {
        if (shown >= MAX_ROWS || Buffer.byteLength(body + heading + row) > MAX_REPORT_BYTES) break;
        body += heading + row;
        heading = '';
        shown++;
      }
    }
  }
  const { excluded, skipped, limited, fileListCapped } = input.stats;
  const notes = [];
  if (excluded) notes.push(`${countOf(excluded, 'filtered or unsupported file')}`);
  if (skipped || result.binaryChanges.length) notes.push(`${countOf(skipped + result.binaryChanges.length, 'unavailable or non-text file')}`);
  if (limited) notes.push(`${countOf(limited, 'file')} beyond the processing limits`);
  if (hidden) notes.push(`${countOf(hidden, 'change')} outside named entities`);
  if (notes.length) body += `\nOmitted: ${notes.join('; ')}.\n`;
  if (fileListCapped) body += '\nGitHub returned its maximum of 300 files. Additional files may be missing.\n';
  if (shown < named + cosmetic) body += `\nReport limit: showing ${shown} of ${named + cosmetic} entries.\n`;
  return body;
}
