import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { boundedBody } from './github.mjs';

export const VERSION = 'v0.30.1';
export const CHECKSUMS = {
  x64: ['linux-x86_64', 'a673a8448d24294ea63c2a366dbc425beeb63b7653322094f6b4d4345406ffb9'],
  arm64: ['linux-arm64', '336193dfe156d05eaa9b06c41f69d8798221e29351bc9373f5279c914a9af36e']
};
const IMAGE = 'docker.io/library/ubuntu@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09';

export function verifyArchive(bytes, expected) {
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error('sem checksum mismatch');
  }
}

function execute(command, args, options, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      maxBuffer: 24 * 1024 * 1024,
      encoding: 'buffer',
      killSignal: 'SIGKILL',
      ...options
    }, (error, stdout) => {
      if (error) reject(new Error(`${command} failed or exceeded its time or output limit`));
      else resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// sem drops or relabels entities when a file is renamed. Compare both versions under the new path.
function semInput(files) {
  return JSON.stringify(files.map(file => file.status === 'renamed'
    ? { ...file, status: 'modified', oldFilePath: null } : file));
}

function cleanEnv(dir) {
  const path = ['/usr/local/bin', '/usr/bin', '/bin'].join(delimiter);
  return { PATH: path, HOME: dir, TMPDIR: dir, DO_NOT_TRACK: '1', GIT_CEILING_DIRECTORIES: dir,
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
}

async function container(flags, args, options, input) {
  const name = `pr-entity-diff-${randomUUID()}`;
  try {
    const stdout = await execute('docker', [
      'run', '--rm', '--name', name, '--interactive', '--network', 'none', '--log-driver', 'none',
      '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--cpus', '2',
      '--env', 'HOME=/tmp', '--env', 'DO_NOT_TRACK=1', '--env', 'SEM_CLOUD=0', ...flags, IMAGE, ...args
    ], { maxBuffer: 64 * 1024 * 1024, ...options }, input);
    return JSON.parse(stdout.toString('utf8'));
  } finally {
    // Stopping the client does not stop the container. This must also run after a time limit.
    await execute('docker', ['rm', '-f', name], { cwd: options.cwd, env: options.env, timeout: 10_000 }).catch(() => {});
  }
}

// sem certify asks git for two things only: check a commit and print its files.
const GIT_STAND_IN = `#!/bin/sh
case "$1" in
  rev-parse) echo "\${3%^*}" ;;
  archive) exec cat "/repo/$3.tar" ;;
  *) exit 1 ;;
esac
`;

const MAX_TREE_BYTES = 480 * 1024 * 1024;
const isList = value => Array.isArray(value);

// Compare the whole repository at two commits. The caller treats missing results as "not available".
async function certify({ url, token, base, head, certificate, complexity }, binary, options) {
  // The suggested job limit is 8 minutes. Leave time to write the comment.
  const time = Math.max(1, Math.min(180_000, 390_000 - Math.ceil(performance.now())));
  const limited = { ...options, signal: AbortSignal.timeout(time) };
  const repo = join(options.cwd, 'repo');
  const standIn = join(options.cwd, 'git');
  const git = (args, env) => execute('git', args, { ...limited, env: { ...options.env, ...env } });
  const found = {};
  try {
    await writeFile(standIn, GIT_STAND_IN);
    await chmod(standIn, 0o555);
    await git(['init', '--quiet', repo]);
    // The pull request controls .gitattributes. Do not let it hide or change files, or start a filter.
    await mkdir(join(repo, '.git/info'), { recursive: true });
    await writeFile(join(repo, '.git/info/attributes'), '* -export-ignore -export-subst -filter -working-tree-encoding -text -ident\n');
    // Pass the token in the environment of this one command: not in arguments and not in a file.
    await git(['-C', repo, 'fetch', '--quiet', '--depth=1', '--no-tags', url, base, head], token && {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:' + token).toString('base64'),
      GIT_CONFIG_KEY_1: 'http.followRedirects',
      GIT_CONFIG_VALUE_1: 'false'
    });
    for (const commit of [base, head]) {
      // Both trees must fit in the memory disk of the container.
      const sizes = String(await git(['-C', repo, 'ls-tree', '-r', '--format=%(objectsize)', commit])).split('\n');
      if (sizes.reduce((sum, size) => sum + (Number(size) || 0), 0) > MAX_TREE_BYTES) throw new Error('Large repository');
      await git(['-C', repo, 'archive', '--format=tar', `--output=${join(repo, commit)}.tar`, commit]);
    }
    const run = (...mode) => container([
      // git data must belong to the user that reads it.
      '--user', `${process.getuid()}:${process.getgid()}`, '--memory', '4g', '--memory-swap', '4g',
      '--pids-limit', '128', '--ulimit', 'nofile=1024:1024',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=1g,mode=1777', '--workdir', '/repo',
      '--mount', `type=bind,source=${binary},target=/sem,readonly`,
      '--mount', `type=bind,source=${standIn},target=/usr/bin/git,readonly`,
      '--mount', `type=bind,source=${repo},target=/repo,readonly`, '--entrypoint', '/sem'
    ], ['certify', `${base}..${head}`, '--json', ...mode], limited);
    if (certificate) {
      const result = await run();
      if ([result.signatureChanges, result.untouchedCallers, result.affectedTests, result.cone?.dependentFiles].every(isList)) {
        found.certificate = result;
      }
    }
    if (complexity) {
      const result = await run('--arch');
      if (isList(result.complexity)) found.complexity = result.complexity;
    }
  } catch {
    console.log('sem certify failed or reached its time, memory or output limit');
  }
  return found;
}

export async function runSem(files, source) {
  if (!files.length) return { changes: [], binaryChanges: [] };
  if (process.platform !== 'linux' || !Object.hasOwn(CHECKSUMS, process.arch)) {
    throw new Error('Use a Linux x64 or arm64 runner with Docker');
  }
  const [platform, expected] = CHECKSUMS[process.arch];
  const dir = await mkdtemp(join(tmpdir(), 'pr-entity-diff-'));
  const options = { cwd: dir, env: cleanEnv(dir) };
  try {
    const url = `https://github.com/Ataraxy-Labs/sem/releases/download/${VERSION}/sem-${platform}.tar.gz`;
    const response = await fetch(url, { signal: AbortSignal.timeout(45_000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Could not download sem');
    }
    const archive = await boundedBody(response, 24 * 1024 * 1024);
    verifyArchive(archive, expected);
    const archivePath = join(dir, 'sem.tar.gz');
    await writeFile(archivePath, archive);
    const binary = join(dir, 'sem');
    await execute('tar', ['-xzf', archivePath, '--', 'sem'], { ...options, timeout: 15_000 });
    await chmod(binary, 0o555);
    const result = await container([
      '--user', '65534:65534', '--memory', '512m', '--memory-swap', '512m',
      '--pids-limit', '64', '--ulimit', 'nofile=256:256',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777', '--workdir', '/tmp',
      '--mount', `type=bind,source=${binary},target=/sem,readonly`, '--entrypoint', '/sem'
    ], ['diff', '--stdin', '--format', 'json'], { ...options, timeout: 120_000 }, semInput(files));
    return source ? { ...result, ...await certify(source, binary, options) } : result;
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}
