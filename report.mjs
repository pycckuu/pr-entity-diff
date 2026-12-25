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

// Text that can span lines, where indentation or a comment marker may be content:
// raw strings, heredocs, sigils, continued lines and unusual line breaks.
const multiline = /`|"{3}|'{3}|<<|\[=*\[|@\$?"|\br#*"|'\\?"'|~[a-z]|%[a-z]?[({[<|]|\?>|\\\r?$|\r(?!\n)|[\u0085\u2028\u2029]/im;

function trimEnd(line) {
  let end = line.length;
  while (end > 0 && ' \t'.includes(line[end - 1])) end--;
  return line.slice(0, end);
}

// Remove lines that hold only a comment. Return null when code shares a line with a block comment
// or when block comments could be nested.
function withoutComments(rows, marker) {
  const code = [];
  let open = false;
  for (const row of rows) {
    const block = open || (marker === '//' && row.content.startsWith('/*'));
    if (!block) {
      if (!row.content.startsWith(marker)) code.push(row);
      continue;
    }
    const body = open ? row.content : row.content.slice(2);
    const end = body.indexOf('*/');
    if (body.includes('/*') || (end >= 0 && end !== body.length - 2)) return null;
    open = end < 0;
  }
  return code;
}

// Return the code lines, with indentation levels for Python. Return null when the text is ambiguous.
function codeLines(path, text) {
  const extension = path.slice(path.lastIndexOf('.')).toLowerCase();
  if (multiline.test(text) || extension === '.scala') return null;
  const marker = ['.py', '.pyi', '.rb', '.ex', '.exs'].includes(extension) ? '#' : extension === '.lua' ? '--' : '//';
  const rows = text.split(/\r?\n/).map(line => {
    const width = line.search(/[^ \t]/);
    return { width, indent: line.slice(0, width), content: trimEnd(line.slice(width)) };
  }).filter(row => row.width >= 0);
  const code = withoutComments(rows, marker);
  // An odd quote can open a string that continues on the next line.
  const quote = ['.rb', '.php', '.ex', '.exs'].includes(extension) ? /["']/g : /"/g;
  if (!code || code.some(({ content }) => content.replace(/\\./g, '').match(quote)?.length % 2)) return null;
  const lines = code.map(row => row.content);
  if (!extension.startsWith('.py')) return JSON.stringify(lines);
  if (code.some(row => row.indent.includes('\t'))) return null;
  const levels = [...new Set(code.map(row => row.width))].sort((a, b) => a - b);
  return JSON.stringify([lines, code.map(row => levels.indexOf(row.width))]);
}

// sem also reports removed exports, attributes, line breaks and spaces as non-structural.
// Call a change formatting only when every code line is the same. When in doubt, it is a code change.
function isFormatting(change, path) {
  const { beforeContent: before, afterContent: after } = change;
  if (change.changeType !== 'modified' || change.structuralChange !== false ||
      typeof before !== 'string' || typeof after !== 'string') return false;
  const lines = codeLines(path, before);
  return lines !== null && lines === codeLines(path, after);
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
