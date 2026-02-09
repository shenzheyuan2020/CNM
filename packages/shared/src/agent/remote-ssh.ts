import { spawn, type ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import { mkdirSync, createReadStream, createWriteStream, existsSync } from 'fs';
import { dirname, join, posix, relative, resolve, sep } from 'path';
import { homedir, platform } from 'os';
import { expandPath } from '../utils/paths.ts';
import type { RemoteSshWorkspaceConfig } from '../workspaces/types.ts';

// Check if running on Windows - ControlMaster uses Unix sockets which aren't supported on Windows
const isWindows = platform() === 'win32';

export type ActiveRemoteSshConfig = RemoteSshWorkspaceConfig & {
  enabled: true;
  host: string;
  rootPath: string;
};

export function getActiveRemoteSshConfig(
  config: RemoteSshWorkspaceConfig | null | undefined
): ActiveRemoteSshConfig | null {
  if (!config?.enabled) return null;
  const host = config.host?.trim();
  const rootPath = config.rootPath?.trim();
  if (!host || !rootPath) return null;
  return { ...config, enabled: true, host, rootPath };
}

export function getRemoteSshCacheRoot(workspaceRootPath: string, config: RemoteSshWorkspaceConfig): string {
  const id = createHash('sha256')
    .update(`${config.host}|${config.port ?? ''}|${config.rootPath}`)
    .digest('hex')
    .slice(0, 12);
  return join(workspaceRootPath, 'ssh-cache', id);
}

export function isWindowsAbsolutePath(filePath: string): boolean {
  // Drive letter (C:\ or C:/) or UNC path (\\server\share)
  return /^[a-zA-Z]:[\\/]/.test(filePath) || filePath.startsWith('\\\\');
}

export function isPosixAbsolutePath(filePath: string): boolean {
  return filePath.startsWith('/');
}

function normalizeRemoteRootPath(rootPath: string): string {
  const normalized = posix.normalize(toPosixPath(rootPath));
  const trimmed = normalized.replace(/\/+$/, '');
  return trimmed || '/';
}

function isLocalPathInsideRoot(rootPath: string, candidatePath: string): boolean {
  const resolvedRoot = resolve(rootPath);
  const resolvedCandidate = resolve(candidatePath);
  const relPath = relative(resolvedRoot, resolvedCandidate).replace(/[\\/]+/g, sep);
  return relPath === '' || (relPath !== '..' && !relPath.startsWith(`..${sep}`));
}

function safeJoinLocal(rootPath: string, ...parts: string[]): string {
  const joined = resolve(rootPath, ...parts);
  if (!isLocalPathInsideRoot(rootPath, joined)) {
    throw new Error(`Resolved path escapes SSH cache root: ${joined}`);
  }
  return joined;
}

function toPosixPath(pathLike: string): string {
  return pathLike.replace(/\\/g, '/');
}

function trimLeadingDotSlash(p: string): string {
  return p.replace(/^[.][\\/]/, '');
}

function shellEscapePosixSingleQuotes(value: string): string {
  // Wrap in single quotes and escape existing single quotes: ' -> '"'"'
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

// ============================================================================
// SSH ControlMaster Connection Pool
// ============================================================================

/**
 * Get the socket directory for SSH ControlMaster sockets.
 * Creates the directory if it doesn't exist.
 */
function getControlSocketDir(): string {
  const socketDir = join(homedir(), '.ssh', 'craft-sockets');
  if (!existsSync(socketDir)) {
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  }
  return socketDir;
}

/**
 * Generate a unique control socket path for a given SSH config.
 * Format: ~/.ssh/craft-sockets/{hash}-{user}@{host}:{port}
 */
function getControlSocketPath(config: ActiveRemoteSshConfig): string {
  const socketDir = getControlSocketDir();
  const port = config.port ?? 22;

  // Extract user from host if present (user@host format)
  const hostParts = config.host.split('@');
  const user = hostParts.length > 1 ? hostParts[0] : 'default';
  const hostname = hostParts.length > 1 ? hostParts[1] : config.host;

  // Create a short hash to ensure uniqueness and avoid path length issues
  const configHash = createHash('sha256')
    .update(`${config.host}|${port}|${config.identityFile ?? ''}|${config.proxyJump ?? ''}`)
    .digest('hex')
    .slice(0, 8);

  return join(socketDir, `${configHash}-${user}@${hostname}:${port}`);
}

// Track active master connections
const activeMasterConnections = new Map<string, {
  process: ChildProcess;
  socketPath: string;
  refCount: number;
  lastUsed: number;
}>();

/**
 * Simple SSH connection test for Windows (no ControlMaster support).
 * Supports password authentication by detecting prompts and sending password.
 */
async function testSshConnection(config: ActiveRemoteSshConfig, password?: string): Promise<{ success: boolean; error?: string }> {
  const args: string[] = [];

  // Don't use BatchMode if we have a password - we need to interact with prompts
  if (!password) {
    args.push('-o', 'BatchMode=yes');
  } else {
    // Force pseudo-terminal for password prompt
    args.push('-tt');
    args.push('-o', 'NumberOfPasswordPrompts=1');
  }

  const timeout = config.connectTimeout ?? 10;
  args.push('-o', `ConnectTimeout=${timeout}`);

  if (config.strictHostKeyChecking) {
    args.push('-o', `StrictHostKeyChecking=${config.strictHostKeyChecking}`);
  } else {
    // Default to accept-new for password auth to avoid host key prompts
    args.push('-o', 'StrictHostKeyChecking=accept-new');
  }

  if (config.port) {
    args.push('-p', String(config.port));
  }

  if (config.identityFile) {
    const keyPath = config.identityFile.startsWith('~')
      ? expandPath(config.identityFile)
      : config.identityFile;
    args.push('-i', keyPath);
  }

  if (config.proxyJump) {
    args.push('-J', config.proxyJump);
  }

  if (config.args?.length) {
    for (const arg of config.args) {
      args.push(arg.startsWith('~') ? expandPath(arg) : arg);
    }
  }

  args.push(config.host, 'echo', '__SSH_OK__');

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let passwordSent = false;

    const child = spawn('ssh', args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    child.stdout?.on('data', (data) => {
      const text = data.toString();
      stdout += text;

      // Check for password prompt in stdout (some systems output it here)
      if (password && !passwordSent && /password[:\s]*$/i.test(stdout)) {
        child.stdin?.write(password + '\n');
        passwordSent = true;
      }
    });

    child.stderr?.on('data', (data) => {
      const text = data.toString();
      stderr += text;

      // Check for password prompt in stderr
      if (password && !passwordSent && /password[:\s]*$/i.test(stderr)) {
        child.stdin?.write(password + '\n');
        passwordSent = true;
      }
    });

    child.on('error', (err) => {
      resolve({ success: false, error: err.message });
    });

    child.on('close', (code) => {
      if (code === 0 && stdout.includes('__SSH_OK__')) {
        resolve({ success: true });
      } else {
        // Clean up error message
        let error = stderr.trim() || `SSH connection failed with exit code ${code}`;
        // Remove password prompt from error message
        error = error.replace(/password[:\s]*$/i, '').trim();
        if (!error) {
          error = 'Authentication failed';
        }
        resolve({ success: false, error });
      }
    });

    setTimeout(() => {
      if (child.exitCode === null) {
        child.kill();
        resolve({ success: false, error: 'Connection timed out' });
      }
    }, (timeout + 5) * 1000);
  });
}

/**
 * Check if a ControlMaster connection is active for the given config.
 */
export function hasActiveMasterConnection(config: ActiveRemoteSshConfig): boolean {
  const socketPath = getControlSocketPath(config);
  return activeMasterConnections.has(socketPath) && existsSync(socketPath);
}

/**
 * Start a ControlMaster connection for the given config.
 * Returns true if the connection was established successfully.
 * Note: On Windows, ControlMaster is not supported (uses Unix sockets).
 * We skip the master connection and just return success.
 */
export async function startMasterConnection(
  config: ActiveRemoteSshConfig,
  password?: string
): Promise<{ success: boolean; error?: string }> {
  // Windows doesn't support Unix sockets, so ControlMaster won't work
  // Just do a simple connection test instead
  if (isWindows) {
    return testSshConnection(config);
  }

  const socketPath = getControlSocketPath(config);

  // Check if already connected
  if (activeMasterConnections.has(socketPath) && existsSync(socketPath)) {
    const conn = activeMasterConnections.get(socketPath)!;
    conn.refCount++;
    conn.lastUsed = Date.now();
    return { success: true };
  }

  // Build SSH args for master connection
  const args: string[] = [];

  // ControlMaster options
  args.push('-o', 'ControlMaster=yes');
  args.push('-o', `ControlPath=${socketPath}`);
  args.push('-o', 'ControlPersist=600'); // Keep connection alive for 10 minutes after last use

  // Don't allocate a TTY, run in background mode
  args.push('-N'); // Don't execute a remote command
  args.push('-f'); // Go to background after authentication

  // Connection timeout
  const timeout = config.connectTimeout ?? 10;
  args.push('-o', `ConnectTimeout=${timeout}`);

  // Host key checking
  if (config.strictHostKeyChecking) {
    args.push('-o', `StrictHostKeyChecking=${config.strictHostKeyChecking}`);
  }

  // Server alive interval (keepalive)
  const aliveInterval = config.serverAliveInterval ?? 60; // Default to 60s for master
  args.push('-o', `ServerAliveInterval=${aliveInterval}`);
  args.push('-o', 'ServerAliveCountMax=3');

  // Port
  if (config.port) {
    args.push('-p', String(config.port));
  }

  // Identity file
  if (config.identityFile) {
    const keyPath = config.identityFile.startsWith('~')
      ? expandPath(config.identityFile)
      : config.identityFile;
    args.push('-i', keyPath);
  }

  // Jump host
  if (config.proxyJump) {
    args.push('-J', config.proxyJump);
  }

  // If password is provided, we need to handle it differently
  // For now, we'll rely on ssh-agent or key-based auth for master connections
  // Password auth requires sshpass or expect, which adds complexity
  if (!password) {
    args.push('-o', 'BatchMode=yes');
  }

  // Additional custom args
  if (config.args?.length) {
    for (const arg of config.args) {
      args.push(arg.startsWith('~') ? expandPath(arg) : arg);
    }
  }

  args.push(config.host);

  return new Promise((resolve) => {
    let stderr = '';

    const child = spawn('ssh', args, {
      windowsHide: true,
      stdio: password ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe']
    });

    // If password provided, send it via stdin (requires PasswordAuthentication to be enabled)
    // Note: This is less secure than key-based auth. Consider using sshpass for production.
    if (password && child.stdin) {
      // This won't work directly with ssh - would need sshpass or expect
      // For now, just close stdin
      child.stdin.end();
    }

    child.stderr?.on('data', (data) => {
      stderr += data.toString();
    });

    child.on('error', (err) => {
      resolve({ success: false, error: err.message });
    });

    // -f causes ssh to background after auth, so it exits quickly on success
    child.on('close', (code) => {
      if (code === 0) {
        // Connection established, track it
        activeMasterConnections.set(socketPath, {
          process: child,
          socketPath,
          refCount: 1,
          lastUsed: Date.now(),
        });
        resolve({ success: true });
      } else {
        resolve({
          success: false,
          error: stderr.trim() || `SSH connection failed with exit code ${code}`
        });
      }
    });

    // Timeout after connectTimeout + 5 seconds
    setTimeout(() => {
      if (child.exitCode === null) {
        child.kill();
        resolve({ success: false, error: 'Connection timed out' });
      }
    }, (timeout + 5) * 1000);
  });
}

/**
 * Stop a ControlMaster connection.
 */
export async function stopMasterConnection(config: ActiveRemoteSshConfig): Promise<void> {
  const socketPath = getControlSocketPath(config);
  const conn = activeMasterConnections.get(socketPath);

  if (!conn) return;

  conn.refCount--;

  if (conn.refCount <= 0) {
    // Send exit command to master
    const args = ['-o', `ControlPath=${socketPath}`, '-O', 'exit', config.host];

    await new Promise<void>((resolve) => {
      const child = spawn('ssh', args, { windowsHide: true, stdio: 'ignore' });
      child.on('close', () => {
        activeMasterConnections.delete(socketPath);
        resolve();
      });
      child.on('error', () => {
        activeMasterConnections.delete(socketPath);
        resolve();
      });
    });
  }
}

/**
 * Check if a ControlMaster connection is alive.
 */
export async function checkMasterConnection(config: ActiveRemoteSshConfig): Promise<boolean> {
  const socketPath = getControlSocketPath(config);

  if (!existsSync(socketPath)) {
    activeMasterConnections.delete(socketPath);
    return false;
  }

  return new Promise((resolve) => {
    const args = ['-o', `ControlPath=${socketPath}`, '-O', 'check', config.host];
    const child = spawn('ssh', args, { windowsHide: true, stdio: 'ignore' });

    child.on('close', (code) => {
      if (code !== 0) {
        activeMasterConnections.delete(socketPath);
      }
      resolve(code === 0);
    });

    child.on('error', () => {
      activeMasterConnections.delete(socketPath);
      resolve(false);
    });
  });
}

/**
 * Stop all active master connections.
 */
export async function stopAllMasterConnections(): Promise<void> {
  const promises: Promise<void>[] = [];

  for (const [socketPath, conn] of activeMasterConnections) {
    const hostMatch = socketPath.match(/@([^:]+):/);
    const host = hostMatch?.[1];
    if (host) {
      promises.push(new Promise<void>((resolve) => {
        const args = ['-o', `ControlPath=${socketPath}`, '-O', 'exit', host];
        const child = spawn('ssh', args, { windowsHide: true, stdio: 'ignore' });
        child.on('close', () => resolve());
        child.on('error', () => resolve());
      }));
    }
    activeMasterConnections.delete(socketPath);
  }

  await Promise.all(promises);
}

// ============================================================================
// SSH Command Building
// ============================================================================

function buildSshSpawnArgs(config: ActiveRemoteSshConfig, useControlMaster = true): string[] {
  const args: string[] = [];

  // Windows doesn't support Unix sockets, so skip ControlMaster entirely
  if (!isWindows) {
    // Check if we have an active master connection
    const socketPath = getControlSocketPath(config);
    const hasMaster = useControlMaster && activeMasterConnections.has(socketPath) && existsSync(socketPath);

    if (hasMaster) {
      // Use existing master connection (much faster, no re-auth needed)
      args.push('-o', `ControlPath=${socketPath}`);
      args.push('-o', 'ControlMaster=no'); // Use existing master, don't create new
    } else if (useControlMaster) {
      // No master connection, set up for auto-multiplexing
      args.push('-o', 'ControlMaster=auto');
      args.push('-o', `ControlPath=${socketPath}`);
      args.push('-o', 'ControlPersist=300'); // Keep alive for 5 minutes
    }
  }

  // Avoid interactive prompts (password/passphrase). This app currently can't handle them.
  // If key-based auth isn't configured, SSH should fail fast instead of hanging.
  args.push('-o', 'BatchMode=yes');

  // Connection timeout (default: 10 seconds)
  const timeout = config.connectTimeout ?? 10;
  args.push('-o', `ConnectTimeout=${timeout}`);

  // Host key checking behavior
  if (config.strictHostKeyChecking) {
    args.push('-o', `StrictHostKeyChecking=${config.strictHostKeyChecking}`);
  }

  // Server alive interval (keepalive)
  if (config.serverAliveInterval && config.serverAliveInterval > 0) {
    args.push('-o', `ServerAliveInterval=${config.serverAliveInterval}`);
    args.push('-o', 'ServerAliveCountMax=3');
  }

  // Port
  if (config.port) {
    args.push('-p', String(config.port));
  }

  // Identity file (private key)
  if (config.identityFile) {
    const keyPath = config.identityFile.startsWith('~')
      ? expandPath(config.identityFile)
      : config.identityFile;
    args.push('-i', keyPath);
  }

  // Jump host (ProxyJump)
  if (config.proxyJump) {
    args.push('-J', config.proxyJump);
  }

  // Additional custom args
  if (config.args?.length) {
    for (const arg of config.args) {
      args.push(arg.startsWith('~') ? expandPath(arg) : arg);
    }
  }

  return args;
}

export async function sshExec(
  config: ActiveRemoteSshConfig,
  remoteCommand: string,
  options?: { stdinFilePath?: string }
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const args = [...buildSshSpawnArgs(config), config.host, remoteCommand];

  return await new Promise((resolve, reject) => {
    const child = spawn('ssh', args, { windowsHide: true });

    let stdout = '';
    let stderr = '';

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });

    child.on('error', reject);

    if (options?.stdinFilePath) {
      const stream = createReadStream(options.stdinFilePath);
      stream.on('error', reject);
      stream.pipe(child.stdin);
    } else {
      child.stdin.end();
    }

    child.on('close', (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

async function runSsh(
  config: ActiveRemoteSshConfig,
  remoteCommand: string,
  options?: { stdinFilePath?: string }
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return await sshExec(config, remoteCommand, options);
}

export async function sshPullFileToLocal(
  config: ActiveRemoteSshConfig,
  remotePath: string,
  localPath: string
): Promise<void> {
  mkdirSync(dirname(localPath), { recursive: true });
  const cmd = `cat ${shellEscapePosixSingleQuotes(remotePath)}`;
  const args = [...buildSshSpawnArgs(config), config.host, cmd];

  await new Promise<void>((resolve, reject) => {
    const child = spawn('ssh', args, { windowsHide: true });
    const out = createWriteStream(localPath);

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; });

    let exitCode: number | null = null;
    let finished = false;

    const done = () => {
      if (exitCode === null || !finished) return;
      if (exitCode === 0) {
        resolve();
      } else {
        reject(new Error(stderr.trim() || `ssh cat failed (exit ${exitCode})`));
      }
    };

    child.on('error', reject);
    out.on('error', reject);
    out.on('finish', () => {
      finished = true;
      done();
    });

    child.on('close', (code) => {
      exitCode = code ?? 1;
      done();
    });

    child.stdout.pipe(out);
  });
}

export async function sshEnsureRemoteDir(config: ActiveRemoteSshConfig, remoteDirPath: string): Promise<void> {
  const cmd = `mkdir -p ${shellEscapePosixSingleQuotes(remoteDirPath)}`;
  const { exitCode, stderr } = await runSsh(config, cmd);
  if (exitCode !== 0) {
    throw new Error(stderr.trim() || `ssh mkdir failed (exit ${exitCode})`);
  }
}

export async function sshPushLocalFile(
  config: ActiveRemoteSshConfig,
  localPath: string,
  remotePath: string
): Promise<void> {
  const remoteDir = remotePath.replace(/\/[^/]*$/, '') || '/';
  await sshEnsureRemoteDir(config, remoteDir);
  const cmd = `cat > ${shellEscapePosixSingleQuotes(remotePath)}`;
  const { exitCode, stderr } = await runSsh(config, cmd, { stdinFilePath: localPath });
  if (exitCode !== 0) {
    throw new Error(stderr.trim() || `ssh write failed (exit ${exitCode})`);
  }
}

export function resolveRemoteAndLocalPath(
  workspaceRootPath: string,
  config: ActiveRemoteSshConfig,
  inputPath: string,
  remoteCwd?: string
): { remotePath: string; localPath: string; cacheRoot: string } | null {
  const cacheRoot = getRemoteSshCacheRoot(workspaceRootPath, config);
  const rootPrefix = normalizeRemoteRootPath(config.rootPath);

  // If tool already points into cacheRoot, derive remote path from it (even on Windows).
  // This is important because models may reference cached file paths directly.
  try {
    const resolvedCacheRoot = resolve(cacheRoot);
    const resolvedInput = resolve(inputPath);
    const relFromCache = relative(resolvedCacheRoot, resolvedInput).replace(/[\\/]+/g, '/');
    const relFromCacheTrimmed = trimLeadingDotSlash(relFromCache);
    const isInCache = relFromCacheTrimmed !== '' && relFromCacheTrimmed !== '..' && !relFromCacheTrimmed.startsWith('../');

    if (isInCache) {
      const relPosix = toPosixPath(relFromCacheTrimmed);
      const remotePath = relPosix.startsWith('__abs__/')
        ? posix.normalize(`/${relPosix.slice('__abs__/'.length)}`)
        : posix.normalize(posix.join(rootPrefix, relPosix));

      return {
        cacheRoot,
        localPath: resolvedInput,
        remotePath,
      };
    }
  } catch {
    // Ignore - fall through to remote/local mapping logic below
  }

  // Windows absolute path outside the cache root: treat as local, don't map.
  if (isWindowsAbsolutePath(inputPath)) {
    return null;
  }

  let remotePath: string;

  // POSIX absolute path
  if (isPosixAbsolutePath(inputPath)) {
    remotePath = posix.normalize(toPosixPath(inputPath));
  } else {
    // Relative path: resolve under remoteCwd (or remote root if not set)
    const cleanRel = toPosixPath(trimLeadingDotSlash(inputPath));
    const trimmedCwd = remoteCwd?.trim();

    let baseRemote: string;
    if (!trimmedCwd || isWindowsAbsolutePath(trimmedCwd)) {
      baseRemote = rootPrefix;
    } else if (isPosixAbsolutePath(trimmedCwd)) {
      baseRemote = posix.normalize(toPosixPath(trimmedCwd));
    } else {
      const cleanCwdRel = toPosixPath(trimLeadingDotSlash(trimmedCwd));
      baseRemote = posix.join(rootPrefix, cleanCwdRel);
    }

    remotePath = posix.normalize(posix.join(baseRemote, cleanRel));
  }

  // Map remotePath to local cache path.
  // IMPORTANT: Use posix.relative() to determine containment (avoids '..' traversal).
  const relFromRoot = posix.relative(rootPrefix, remotePath);
  const isUnderRoot = relFromRoot === '' || (relFromRoot !== '..' && !relFromRoot.startsWith('../'));

  let localPath: string;
  if (isUnderRoot) {
    localPath = relFromRoot ? safeJoinLocal(cacheRoot, ...relFromRoot.split('/')) : cacheRoot;
  } else {
    const absRel = remotePath.replace(/^\/+/, '');
    localPath = absRel
      ? safeJoinLocal(cacheRoot, '__abs__', ...absRel.split('/'))
      : safeJoinLocal(cacheRoot, '__abs__');
  }

  return { cacheRoot, localPath, remotePath };
}

export function buildSshHereDocBashCommand(
  config: ActiveRemoteSshConfig,
  originalCommand: string,
  toolUseId: string,
  remoteCwd?: string
): string {
  const marker = `__CRAFT_SSH_${toolUseId.replace(/[^a-zA-Z0-9]+/g, '_')}__`;
  const sshArgs = buildSshSpawnArgs(config)
    .map((a) => shellEscapePosixSingleQuotes(a))
    .join(' ');
  const host = shellEscapePosixSingleQuotes(config.host);
  const rootPrefix = config.rootPath.replace(/\/+$/, '');

  const trimmedCwd = remoteCwd?.trim();
  let effectiveRemoteCwd: string;
  if (!trimmedCwd || isWindowsAbsolutePath(trimmedCwd)) {
    effectiveRemoteCwd = rootPrefix;
  } else if (isPosixAbsolutePath(trimmedCwd)) {
    effectiveRemoteCwd = trimmedCwd;
  } else {
    const cleanRel = toPosixPath(trimLeadingDotSlash(trimmedCwd));
    effectiveRemoteCwd = `${rootPrefix}/${cleanRel}`;
  }

  const remoteRoot = shellEscapePosixSingleQuotes(effectiveRemoteCwd);

  const header = `ssh -T ${sshArgs ? `${sshArgs} ` : ''}${host} sh -s <<'${marker}'`;
  const body = [
    'set -e',
    `cd ${remoteRoot}`,
    originalCommand,
  ].join('\n');

  return `${header}\n${body}\n${marker}`;
}
