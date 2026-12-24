import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
export function semInput(files) {
  return JSON.stringify(files.map(file => file.status === 'renamed'
    ? { ...file, status: 'modified', oldFilePath: null } : file));
}

function cleanEnv(dir) {
  const path = ['/usr/local/bin', '/usr/bin', '/bin'].join(delimiter);
  return { PATH: path, HOME: dir, TMPDIR: dir, DO_NOT_TRACK: '1', GIT_CEILING_DIRECTORIES: dir };
}

export async function runSem(files) {
  if (!files.length) return { changes: [], binaryChanges: [] };
  if (process.platform !== 'linux' || !Object.hasOwn(CHECKSUMS, process.arch)) {
    throw new Error('Use a Linux x64 or arm64 runner with Docker');
  }
  const [platform, expected] = CHECKSUMS[process.arch];
  const dir = await mkdtemp(join(tmpdir(), 'pr-entity-diff-'));
  const name = `pr-entity-diff-${randomUUID()}`;
  const options = { cwd: dir, env: cleanEnv(dir) };
  let dockerStarted = false;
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
    dockerStarted = true;
    const stdout = await execute('docker', [
      'run', '--rm', '--name', name, '--interactive', '--network', 'none', '--log-driver', 'none',
      '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--user', '65534:65534', '--memory', '512m', '--memory-swap', '512m', '--cpus', '2',
      '--pids-limit', '64', '--ulimit', 'nofile=256:256',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777',
      '--env', 'HOME=/tmp', '--env', 'DO_NOT_TRACK=1', '--env', 'SEM_CLOUD=0',
      '--workdir', '/tmp', '--mount', `type=bind,source=${binary},target=/sem,readonly`,
      '--entrypoint', '/sem', IMAGE, 'diff', '--stdin', '--format', 'json'
    ], { ...options, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 }, semInput(files));
    return JSON.parse(stdout.toString('utf8'));
  } finally {
    if (dockerStarted) {
      await execute('docker', ['rm', '-f', name], { ...options, timeout: 10_000 }).catch(() => {});
    }
    await rm(dir, { force: true, recursive: true });
  }
}
