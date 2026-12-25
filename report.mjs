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

const strings = String.raw`"{3}[\s\S]*?(?:"{3}|$)|'{3}[\s\S]*?(?:'{3}|$)|"(?:\\[\s\S]|[^"\\])*"?|\`(?:\\[\s\S]|[^\`\\])*\`?|`;
const quoted = strings + String.raw`'(?:\\.|[^'\\\n])*'?`;
const rustQuoted = String.raw`\b[bc]?r(?<hash>#*)"[\s\S]*?(?:"\k<hash>|$)|` + strings + String.raw`'(?:\\.[^'\n]*|[^'\\\n])'`;
const slashComment = String.raw`\/\*[\s\S]*?(?:\*\/|$)|\/\/.*`;

// Split code into words, symbols and exact strings. Leave out comments and spacing.
// Keep line breaks and indentation levels where they are part of the syntax.
function tokens(path, text) {
  const comment = /\.(?:pyi?|rb|exs?)$/i.test(path) ? '#.*' : /\.lua$/i.test(path) ? '--.*' : slashComment;
  const literal = /\.rs$/i.test(path) ? rustQuoted : quoted;
  const layout = /\.(?:pyi?|scala|kts?)$/i.test(path);
  const pattern = new RegExp(`(?<skip>${comment})|(?<space>\\s+)|${literal}|\\w+|[^\\s\\w]`, 'g');
  const code = [];
  const widths = [];
  let width = 0;
  for (const match of text.matchAll(pattern)) {
    const { skip, space } = match.groups;
    if (space?.includes('\n')) width = space.length - space.lastIndexOf('\n') - 1;
    if (skip !== undefined || space !== undefined) continue;
    if (layout && width >= 0) {
      code.push('\n');
      widths.push(width);
      width = -1;
    }
    code.push(match[0]);
  }
  const levels = [...new Set(widths)].sort((a, b) => a - b);
  return JSON.stringify([code, widths.map(value => levels.indexOf(value))]);
}

// sem also reports removed exports, attributes and indentation as non-structural.
// When in doubt, treat the change as a code change.
function isFormatting(change, path) {
  const { beforeContent: before, afterContent: after } = change;
  return change.changeType === 'modified' && change.structuralChange === false &&
    typeof before === 'string' && typeof after === 'string' && tokens(path, before) === tokens(path, after);
}

function omissions({ excluded, skipped, limited }, binary, hidden) {
  const notes = [];
  if (excluded) notes.push(countOf(excluded, 'filtered or unsupported file'));
  if (skipped + binary) notes.push(countOf(skipped + binary, 'unavailable or non-text file'));
  if (limited) notes.push(`${countOf(limited, 'file')} beyond the processing limits`);
  if (hidden) notes.push(`${countOf(hidden, 'change')} outside named entities`);
  return notes.length ? `\nOmitted: ${notes.join('; ')}.\n` : '';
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
    const textOnly = !renamed && isFormatting(change, file.filePath);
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
  body += omissions(input.stats, result.binaryChanges.length, hidden);
  if (input.stats.fileListCapped) body += '\nGitHub returned its maximum of 300 files. Additional files may be missing.\n';
  if (shown < named + cosmetic) body += `\nReport limit: showing ${shown} of ${named + cosmetic} entries.\n`;
  return body;
}
