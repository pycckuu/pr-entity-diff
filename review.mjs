import { diff } from 'node:util';
import {
  countOf, fileHeading, isLine, literal, MAX_REPORT_BYTES, MAX_ROWS, namedChanges, omissions, plain, sourceUrl
} from './report.mjs';

// The order here is the order in the comment.
const SECTIONS = ['signatures', 'callers', 'code', 'complexity', 'affected-tests', 'tests'];
const VIEWS = new Map([
  ['short', ['signatures']], ['standard', ['signatures', 'code', 'tests']], ['full', SECTIONS], ['list', []]
]);
const NEEDS_CERTIFICATE = ['signatures', 'callers', 'affected-tests'];
const MAX_CALLERS = 5;
const MAX_DIFF_LINES = 2000;
const COMPLEX = 10;
// sem cuts longer signatures.
const MAX_SIGNATURE = 240;
const CONTEXT = 40;

export function readOptions(view = '', sections = '', emptyComment = '') {
  const name = view.trim() || 'standard';
  const own = sections.split(/[\s,]+/).filter(Boolean);
  const empty = emptyComment.trim() || 'false';
  if (!VIEWS.has(name) || own.some(item => !SECTIONS.includes(item)) || !['true', 'false'].includes(empty)) {
    throw new Error('Invalid view, sections or empty-comment input');
  }
  const selected = new Set(own.length ? own : VIEWS.get(name));
  return {
    sections: selected,
    list: !own.length && name === 'list',
    openTests: !own.length && name === 'full',
    emptyComment: empty === 'true',
    certificate: NEEDS_CERTIFICATE.some(item => selected.has(item)),
    complexity: selected.has('complexity')
  };
}

const testPath = new RegExp([
  /(?:^|\/)(?:tests?|__tests__|specs?|e2e)\//, /(?:^|\/)(?:test_[^/]*|tests|conftest)\.py$/,
  /[._](?:test|spec)\.[^/]+$/, /(?:Tests?|Spec)\.(?:java|kt|cs|scala|swift|php)$/
].map(({ source }) => source).join('|'));

// Rust keeps unit tests in a module of the source file.
function isTest(path, id = '') {
  return testPath.test(path) || /::module::(?:.*::)?tests?(?:::|$)/.test(id);
}

// sem names an entity "path::type::Outer::inner". Unusual names can have another shape.
function qualifiedName({ entityId, entityName, filePath }) {
  if (typeof entityId !== 'string' || !entityId.startsWith(filePath + '::')) return entityName;
  const parts = entityId.slice(filePath.length + 2).replace(/@L\d+$/, '').split('::').slice(1);
  return parts.at(-1) === entityName ? parts.join('.') : entityName;
}

function link(name, line, url) {
  return isLine(line) ? `[${literal(name)} L${line}](${url})` : `[${literal(name)}](${url})`;
}

function size({ beforeContent, afterContent }) {
  const lines = text => typeof text === 'string' && text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : [];
  const before = lines(beforeContent);
  const after = lines(afterContent);
  if (!before.length || !after.length) return ` +${after.length} −${before.length}`;
  // The comparison needs much memory for long texts.
  if (before.length + after.length > MAX_DIFF_LINES) return '';
  const marks = diff(after, before).map(([mark]) => mark);
  return ` +${marks.filter(mark => mark === 1).length} −${marks.filter(mark => mark === -1).length}`;
}

// Put a new entity that is inside another new entity into the outer one.
// A Go method has the name of its type but can be outside of it.
function foldAdded(entities) {
  const added = new Map(entities.filter(item => item.change.changeType === 'added' && item.change.entityId)
    .map(item => [item.change.entityId, item]));
  const parent = ({ change }) => {
    const outer = added.get(change.entityId.slice(0, change.entityId.lastIndexOf('::')));
    return outer?.change.startLine <= change.startLine && outer.change.endLine >= change.endLine ? outer : undefined;
  };
  const inner = new Map();
  for (const item of added.values()) {
    let outer = parent(item);
    if (!outer) continue;
    const direct = outer;
    while (parent(outer)) outer = parent(outer);
    const method = direct === outer && outer.change.entityType === 'class' &&
      ['function', 'method'].includes(item.change.entityType);
    const fold = inner.get(outer) ?? { count: 0, methods: true };
    inner.set(outer, { count: fold.count + 1, methods: fold.methods && method });
    item.folded = true;
  }
  return inner;
}

const script = /\.[cm]?[jt]sx?$/;
const withoutStrings = text => text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, part => '_'.repeat(part.length));

// Remove the code that sem can include after a declaration.
function declaration(path, signature) {
  const text = signature.replace(/[ \t\r\n]+/g, ' ').trim();
  if (/\.pyi?$/.test(path)) {
    // def f(a): return 1
    let depth = 0;
    const end = [...withoutStrings(text).matchAll(/[([{:}\])]/g)].find(({ 0: character }) => {
      if (character === ':') return depth === 0;
      depth += '([{'.includes(character) ? 1 : -1;
      return false;
    });
    return text.slice(0, end?.index);
  }
  // const f = wrapper((a) => { … })
  const wrapper = script.test(path) && text.match(/^[^=(]*=\s*(?!(?:async|function)\()[\w$.]+(?:<[^()]*>)?\(/);
  if (!wrapper) return text;
  const start = wrapper[0].length;
  let depth = 0;
  let isFunction = false;
  for (const { 0: mark, index } of withoutStrings(text).slice(start).matchAll(/=>|\bfunction\b|[([{}\])]/g)) {
    // The parameters can also contain arrows and braces.
    if (depth === 0 && (mark === '=>' || (mark === '{' && isFunction))) return text.slice(0, start + index).trim();
    if (mark === 'function') isFunction ||= depth === 0;
    else if (mark !== '=>') depth += '([{'.includes(mark) ? 1 : -1;
    if (depth < 0) return text.slice(0, start).trim();
  }
  return text;
}

// For some signatures on several lines, sem gives only the first line. It also stops at the "{" of a return type.
function isCut(path, signature, content) {
  const text = signature.trim();
  const count = pattern => (withoutStrings(text).match(pattern) ?? []).length;
  return text.length < MAX_SIGNATURE && (count(/[([{]/g) > count(/[)\]}]/g) || /[<,|&:]$/.test(text) ||
    (script.test(path) && text.endsWith(')') && /^\s*:\s*\{/.test(content?.split(text, 2)[1] ?? '')));
}

// Show characters that have no visible form, and the two that plain() uses as replacements.
const visible = text => plain(text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u00a0ˋ＠]/gu, character =>
  `\\u{${character.codePointAt(0).toString(16)}}`));

// Leave out only text that is the same on both sides.
function signatureDiff(before, after) {
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < Math.min(before.length, after.length) - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  const line = text => {
    const from = text.lastIndexOf(' ', Math.max(0, start - CONTEXT)) + 1;
    const next = text.indexOf(' ', text.length - end + CONTEXT);
    const to = next < 0 ? text.length : next;
    return visible((from ? '…' : '') + text.slice(from, to).toWellFormed() + (to < text.length ? '…' : ''));
  };
  return `  \`\`\`diff\n  - ${line(before)}\n  + ${line(after)}\n  \`\`\`\n`;
}

export function formatReview(target, input, result, options, include) {
  const { named, hidden } = namedChanges(target, input, result);
  const { certificate, complexity } = result;
  // Without files to analyze, sem does not run.
  const missing = input.files.length > 0 && options.certificate && !certificate;
  const missingComplexity = input.files.length > 0 && options.complexity && !complexity;
  // Without the data for the requested sections, show at least the changes.
  const sections = new Set([...options.sections, ...(missing || missingComplexity ? ['code', 'tests'] : [])]);

  const positions = new Map();
  for (const item of named) {
    item.name = qualifiedName(item.change);
    item.test = isTest(item.path, item.change.entityId);
    positions.set(JSON.stringify([item.path, item.line, item.change.entityName, item.removed]), item);
  }
  // Only changes that passed the file filters can match.
  const find = (file, line, name, removed = false) => positions.get(JSON.stringify([file, line, name, removed]));

  function users(callers, { change }) {
    // sem can connect a call to the wrong overload. It marks repeated names with their line.
    if (/@L\d+$/.test(change.entityId)) return [];
    const unique = new Map();
    for (const caller of Array.isArray(callers) ? callers : []) {
      // A "dispatch" is a method of the base class, not a call.
      if (caller.test || caller.touchedByChange || ['imports', 'dispatch'].includes(caller.kind) || caller.type === 'export' ||
          typeof caller.file !== 'string' || typeof caller.entity !== 'string' || !include(caller.file) || isTest(caller.file)) continue;
      unique.set(JSON.stringify([caller.file, caller.line, caller.entity]), caller);
    }
    return [...unique.values()];
  }
  function userLinks(callers, item) {
    // For removed code, sem gives the lines of the previous version.
    const ref = item.removed ? input.merge : target.head;
    const links = callers.slice(0, MAX_CALLERS).map(({ entity, file, line }) =>
      link(entity, line, sourceUrl(target, ref, file, line)) + (file === item.path ? '' : ` in ${literal(file)}`));
    const more = callers.length - links.length;
    return links.join(', ') + (more ? ` and ${more} more` : '');
  }

  const added = new Set(named.filter(({ change, test }) => !test && ['added', 'moved'].includes(change.changeType)).map(({ name }) => name));
  const signatures = [];
  const callers = [];
  for (const { file, line, entity, change, callers: found } of certificate?.untouchedCallers ?? []) {
    const item = find(file, line, entity, change === 'deleted');
    const unchanged = item && !item.test ? users(found, item) : [];
    if (!unchanged.length) continue;
    if (item.removed) {
      // The same name in another place is moved code.
      if (added.has(item.name)) continue;
      signatures.push(`- Removed: ${link(item.name, item.line, item.url)} in ${literal(item.path)}\n` +
        `  - Unchanged code used it: ${userLinks(unchanged, item)}\n`);
    } else {
      callers.push(`- ${link(item.name, item.line, item.url)} ← ${userLinks(unchanged, item)}\n`);
    }
  }
  for (const { file, line, entity, before, after, callers: found } of certificate?.signatureChanges ?? []) {
    const item = find(file, line, entity);
    // For a decorated Python function, sem can return the decorator. A real signature has the name in it.
    if (!item || item.test || item.textOnly || typeof before !== 'string' || typeof after !== 'string' ||
        !before.includes(item.oldName || entity) || !after.includes(entity)) continue;
    const texts = [before, after].map(text => declaration(item.path, text));
    if (texts[0] === texts[1]) continue;
    const cut = isCut(item.path, before, item.change.beforeContent) || isCut(item.path, after, item.change.afterContent);
    const unchanged = users(found, item);
    const { oldStartLine, oldEndLine } = item.change;
    const old = !isLine(oldStartLine) ? ''
      : ` ([before](${sourceUrl(target, input.merge, item.file.oldFilePath ?? item.path, oldStartLine, oldEndLine)}))`;
    signatures.push(`- ${link(item.name, item.line, item.url)} in ${literal(item.path)}${old}\n` +
      (cut ? '  - The text of the signature changed. Compare it with the version before.\n' : signatureDiff(...texts)) +
      (unchanged.length ? `  - Used by unchanged code: ${userLinks(unchanged, item)}\n` : ''));
  }

  const complex = (Array.isArray(complexity) ? complexity : []).flatMap(({ file, line, name, new: isNew, cyclomatic }) => {
    const item = isNew === true && typeof name === 'string' && find(file, line, name.split(/::|\./).at(-1));
    const value = cyclomatic?.[1];
    return item && !item.test && value > COMPLEX ? [{ item, value }] : [];
  }).sort((one, other) => other.value - one.value);

  const inner = foldAdded(named);
  const rows = named.filter(item => !item.folded);
  const count = test => rows.filter(item => item.test === test).length;
  const strings = list => (Array.isArray(list) ? list : []).filter(path => typeof path === 'string' && include(path));
  const changed = new Set(input.files.map(({ filePath }) => filePath));
  const reached = strings(certificate?.cone.dependentFiles).filter(path => !changed.has(path));
  // sem also names each test file that the pull request changes.
  const tests = new Set([...strings(certificate?.affectedTests), ...reached.filter(path => isTest(path))]);
  const affected = [...tests].filter(path => !changed.has(path));
  const dependents = reached.filter(path => !tests.has(path));

  // An empty list is not proof, so do not print a zero.
  const reach = [[dependents.length, 'other code file'], [affected.length, 'other test file']]
    .filter(([number]) => number).map(([number, label]) => countOf(number, label)).join(' and ');
  const verb = dependents.length + affected.length === 1 ? 'depends' : 'depend';

  function row(item) {
    const fold = inner.get(item);
    const nested = !fold ? '' : ` with ${countOf(fold.count, fold.methods ? 'method' : 'nested definition')}`;
    const old = item.oldName ? literal(item.oldName) + ' → ' : '';
    return `- ${item.label} ${old}${link(item.name, item.line, item.url)}${nested}${size(item.change)}\n`;
  }
  const incomplete = '\nStatic analysis finds the users of the code. It can miss some or name a wrong one.\n';
  const text = line => ({ line });
  const entity = item => ({ item });
  const blocks = [
    { name: 'signatures', title: 'Check these', rows: signatures.map(text), note: incomplete,
      intro: reach && `\n${reach} ${verb} on this pull request.\n` },
    { name: 'callers', title: 'Used by unchanged code', rows: callers.map(text), note: incomplete },
    { name: 'code', title: 'Code', rows: rows.filter(item => !item.test && !item.textOnly).map(entity) },
    { name: 'code', title: 'Formatting and comments', folded: true, rows: rows.filter(item => !item.test && item.textOnly).map(entity) },
    { name: 'complexity', title: 'Complex new code', rows: complex.map(({ item, value }) =>
      text(`- ${link(item.name, item.line, item.url)} has cyclomatic complexity ${value}\n`)) },
    { name: 'affected-tests', title: 'Other test files that depend on this pull request', folded: true,
      rows: affected.map(path => text(`- [${literal(path)}](${sourceUrl(target, target.head, path)})\n`)) },
    { name: 'tests', title: 'Tests', folded: !options.openTests, rows: rows.filter(item => item.test).map(entity) }
  ].filter(({ name }) => sections.has(name));

  let body = `## PR Entity Diff\n\n${countOf(count(false), 'change')} in code · ${count(true)} in tests · ` +
    `head ${literal(target.head.slice(0, 12))}\n`;
  if (missing) body += '\nSignatures and callers are not available for this run.\n';
  if (missingComplexity) body += '\nComplexity is not available for this run.\n';
  const total = blocks.reduce((sum, block) => sum + block.rows.length, 0);
  let shown = 0;
  for (const { name, title, folded, intro = '', note = '', rows: list } of blocks) {
    if (name === 'signatures' && certificate) body += intro;
    if (!list.length) continue;
    const end = note + (folded ? '\n</details>\n' : '');
    let start = folded ? `\n<details><summary>${title} (${list.length})</summary>\n` : `\n### ${title}\n`;
    let file;
    let printed = 0;
    for (const { item, line } of list) {
      if (printed >= MAX_ROWS) break;
      const heading = item && item.file !== file ? `\n**${fileHeading(item.file)}**\n\n` : !item && !printed ? '\n' : '';
      const next = start + heading + (line ?? row(item));
      if (Buffer.byteLength(body + next + end) > MAX_REPORT_BYTES) break;
      body += next;
      start = '';
      file = item?.file;
      printed++;
    }
    if (printed) body += end;
    shown += printed;
  }
  if (!total) body += '\nNothing to list in the selected sections.\n';
  body += omissions(input.stats, result.binaryChanges.length, hidden);
  if (input.stats.fileListCapped) body += '\nGitHub returned its maximum of 300 files. Additional files may be missing.\n';
  if (shown < total) body += `\nReport limit: showing ${shown} of ${total} entries.\n`;
  return { body, empty: !total };
}
