export const FOOTER = '\n<sub>Made by [PR Entity Diff](https://github.com/marketplace/actions/pr-entity-diff), ' +
  'a free GitHub Action. Analysis by [sem](https://github.com/Ataraxy-Labs/sem).</sub>\n';

const labels = new Map([
  ['added', 'Added'], ['modified', 'Modified'], ['deleted', 'Removed'],
  ['renamed', 'Renamed'], ['moved', 'Moved'], ['reordered', 'Reordered']
]);
const placeholders = new Set(['chunk', 'orphan', 'module-level', 'binary', 'file', 'text']);
export const MAX_ROWS = 160;
export const MAX_REPORT_BYTES = 56_000;

export function countOf(value, label) {
  return `${value} ${label}${value === 1 ? '' : 's'}`;
}

// Text that cannot end a code span or a code block, or mention a user.
export function plain(value) {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '�').replaceAll('`', 'ˋ').replaceAll('@', '＠');
}

export function literal(value) {
  const clean = plain(value);
  const short = clean.length > 200 ? clean.slice(0, 199).toWellFormed() + '…' : clean;
  return '` ' + short + ' `';
}

function encodePath(path) {
  return path.split('/').map(part => encodeURIComponent(part.toWellFormed())
    .replace(/[!'()*]/g, character => '%' + character.charCodeAt(0).toString(16))).join('/');
}

export const isLine = value => Number.isSafeInteger(value) && value > 0;

export function sourceUrl(target, ref, path, start, end) {
  const range = isLine(end) && end > start ? `-L${end}` : '';
  return `https://github.com/${target.repo}/blob/${ref}/${encodePath(path)}` + (isLine(start) ? `#L${start}${range}` : '');
}

// Text that can span lines, where indentation or a comment marker may be content:
// raw strings, heredocs, sigils, continued lines, Unicode escapes and unusual line breaks.
const multiline = /`|"{3}|'{3}|<<|\[=*\[|@\$?"|\b[bc]?r#*"|'\\?"'|~[a-z]|%[a-z]?[({[<|]|\?>|\\[ \t]*\r?$|\\u|\u0085/im;

function trimEnd(line) {
  let end = line.length;
  while (end > 0 && ' \t'.includes(line[end - 1])) end--;
  return line.slice(0, end);
}

const hashComments = new Set(['.py', '.pyi', '.rb', '.ex', '.exs']);
const singleQuoted = new Set(['.rb', '.php', '.ex', '.exs']);

// Remove lines that hold only a comment. Leave a block comment that shares a line with code or contains another.
function withoutComments(extension, text) {
  if (hashComments.has(extension)) return text.replace(/^#.*/gm, '');
  if (extension === '.lua') return text.replace(/^--.*/gm, '');
  return text.replace(/^(?:\/\/.*|\/\*(?:(?!\*\/|\/\*)[\s\S])*\*\/)$/gm, '');
}

function isAmbiguous(extension, text) {
  if (multiline.test(text) || extension === '.scala') return true;
  // A line of JSX text can look like a comment.
  return /^\.(?:[cm]?jsx?|tsx|es6)$/.test(extension) && /<\/|\/>/.test(text) && /^[ \t]*\/[/*]/m.test(text);
}

// Return the code lines. Return null when the text is ambiguous.
function codeLines(path, text) {
  const extension = path.slice(path.lastIndexOf('.')).toLowerCase();
  if (isAmbiguous(extension, text)) return null;
  const lines = text.split(/\r?\n/).map(trimEnd);
  const code = withoutComments(extension, lines.map(line => line.slice(Math.max(0, line.search(/[^ \t]/)))).join('\n'))
    .split('\n').filter(Boolean);
  // An odd quote can open a string that continues on the next line.
  const odd = (line, quote) => line.replace(/\\./g, '').split(quote).length % 2 === 0;
  if (code.some(line => odd(line, '"') || (singleQuoted.has(extension) && odd(line, "'")))) return null;
  if (!hashComments.has(extension) && extension !== '.lua' && code.some(line => /\/\*|\*\//.test(line))) return null;
  // Indentation is code in Python.
  return JSON.stringify(extension.startsWith('.py') ? lines.filter(line => line && !/^[ \t]*#/.test(line)) : code);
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

export function omissions({ excluded, skipped, limited }, binary, hidden) {
  const notes = [];
  if (excluded) notes.push(countOf(excluded, 'filtered or unsupported file'));
  if (skipped + binary) notes.push(countOf(skipped + binary, 'unavailable or non-text file'));
  if (limited) notes.push(`${countOf(limited, 'file')} beyond the processing limits`);
  if (hidden) notes.push(`${countOf(hidden, 'change')} outside named entities`);
  return notes.length ? `\nOmitted: ${notes.join('; ')}.\n` : '';
}

// Keep changes to named entities, with what a report needs to print them.
export function namedChanges(target, input, result) {
  if (!Array.isArray(result.changes) || !Array.isArray(result.binaryChanges)) {
    throw new Error('Invalid sem report');
  }
  const paths = new Map(input.files.map(file => [file.filePath, file]));
  const named = [];
  let hidden = 0;
  for (const change of result.changes) {
    const file = paths.get(change.filePath);
    if (!file || !labels.has(change.changeType) || typeof change.entityName !== 'string' ||
        !change.entityName || typeof change.entityType !== 'string' || placeholders.has(change.entityType)) {
      hidden++;
      continue;
    }
    const renamed = typeof change.oldEntityName === 'string' && change.oldEntityName &&
      change.oldEntityName !== change.entityName;
    const removed = change.changeType === 'deleted';
    const path = removed ? (file.oldFilePath ?? file.filePath) : file.filePath;
    const line = removed ? (change.oldStartLine ?? change.startLine) : change.startLine;
    named.push({
      change, file, path, line, removed,
      url: sourceUrl(target, removed ? input.merge : target.head, path, line,
        removed ? (change.oldEndLine ?? change.endLine) : change.endLine),
      label: renamed ? 'Renamed' : labels.get(change.changeType),
      oldName: renamed ? change.oldEntityName : '',
      textOnly: !renamed && isFormatting(change, file.filePath)
    });
  }
  return { named, hidden };
}

export function fileHeading(file) {
  return (file.oldFilePath ? literal(file.oldFilePath) + ' → ' : '') + literal(file.filePath);
}

export function formatReport(target, input, result) {
  const { named: changes, hidden } = namedChanges(target, input, result);
  const groups = [new Map(), new Map()];
  let cosmetic = 0;
  for (const { change, file, line, url, label, oldName, textOnly } of changes) {
    const link = isLine(line) ? ` ([line ${line}](${url}))` : '';
    const name = (oldName ? literal(oldName) + ' → ' : '') + literal(change.entityName);
    const group = groups[Number(textOnly)];
    if (!group.has(file)) group.set(file, []);
    group.get(file).push(`- ${label} ${literal(change.entityType)} ${name}${link}\n`);
    if (textOnly) cosmetic++;
  }
  const named = changes.length - cosmetic;
  let body = `## PR Entity Diff\n\nHead ${literal(target.head.slice(0, 12))} · ${countOf(named, 'named change')} · ${countOf(cosmetic, 'formatting or comment change')}\n`;
  if (!named && !cosmetic) body += '\nNo changes to named entities found in the files analyzed.\n';
  let shown = 0;
  for (const [index, group] of groups.entries()) {
    if (!group.size) continue;
    body += index === 0 ? '\n### Named changes\n' : '\n### Formatting and comments\n';
    for (const [file, rows] of group) {
      let heading = `\n${fileHeading(file)}\n\n`;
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
  return { body, empty: !changes.length };
}
