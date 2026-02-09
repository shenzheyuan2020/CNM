/**
 * Remote Agent Manager
 *
 * Manages Claude Code CLI running on remote machines via SSH.
 * Instead of executing commands remotely, this spawns the actual Claude Code agent
 * on the remote machine and communicates with it via SSH stdin/stdout.
 *
 * Architecture:
 * - Local UI <-> SSH Tunnel <-> Remote Claude Code CLI <-> Remote Files
 *
 * Benefits:
 * - No file syncing needed - agent has direct access to remote files
 * - Lower latency for file operations
 * - Uses remote machine's resources for processing
 */

import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { platform } from 'os';
import { expandPath } from '../utils/paths.ts';
import type { RemoteSshWorkspaceConfig } from '../workspaces/types.ts';

export type ActiveRemoteSshConfig = RemoteSshWorkspaceConfig & {
  enabled: true;
  host: string;
  rootPath: string;
};

export interface RemoteAgentMessage {
  type: 'text' | 'tool_use' | 'tool_result' | 'error' | 'status' | 'done';
  content?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolResult?: string;
  error?: string;
}

export interface RemoteAgentConfig {
  sshConfig: ActiveRemoteSshConfig;
  workingDirectory: string;
  model?: string;
  claudeCodePath?: string; // Path to claude on remote machine, defaults to 'claude'
  password?: string;
}

type RemoteAgentState = 'disconnected' | 'connecting' | 'connected' | 'error';

export class RemoteAgentManager extends EventEmitter {
  private sshProcess: ChildProcess | null = null;
  private state: RemoteAgentState = 'disconnected';
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 3;
  private messageBuffer = '';
  private config: RemoteAgentConfig | null = null;

  constructor() {
    super();
  }

  getState(): RemoteAgentState {
    return this.state;
  }

  isConnected(): boolean {
    return this.state === 'connected' && this.sshProcess !== null;
  }

  /**
   * Connect to remote machine and start Claude Code CLI
   */
  async connect(config: RemoteAgentConfig): Promise<{ success: boolean; error?: string }> {
    this.config = config;
    this.state = 'connecting';
    this.emit('stateChange', this.state);

    try {
      const result = await this.startRemoteAgent(config);
      if (result.success) {
        this.state = 'connected';
        this.reconnectAttempts = 0;
        this.emit('stateChange', this.state);
        this.emit('connected');
      } else {
        this.state = 'error';
        this.emit('stateChange', this.state);
        this.emit('error', result.error);
      }
      return result;
    } catch (error) {
      this.state = 'error';
      this.emit('stateChange', this.state);
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.emit('error', errorMsg);
      return { success: false, error: errorMsg };
    }
  }

  /**
   * Start the remote Claude Code CLI via SSH
   */
  private async startRemoteAgent(config: RemoteAgentConfig): Promise<{ success: boolean; error?: string }> {
    const { sshConfig, workingDirectory, model, claudeCodePath, password } = config;

    const args = this.buildSshArgs(sshConfig, password);

    // Build the remote command to start Claude Code in JSON mode
    const claudePath = claudeCodePath || 'claude';
    const remoteCommand = [
      `cd ${this.shellEscape(workingDirectory)}`,
      `${claudePath} --json`,
      model ? `--model ${model}` : '',
    ].filter(Boolean).join(' && ');

    args.push(sshConfig.host, remoteCommand);

    return new Promise((resolve) => {
      let stderr = '';
      let connected = false;
      let passwordSent = false;

      this.sshProcess = spawn('ssh', args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });

      // Handle stdout - messages from remote Claude Code
      this.sshProcess.stdout?.on('data', (data) => {
        const text = data.toString();

        // Check for password prompt
        if (password && !passwordSent && /password[:\s]*$/i.test(text)) {
          this.sshProcess?.stdin?.write(password + '\n');
          passwordSent = true;
          return;
        }

        if (!connected) {
          connected = true;
          resolve({ success: true });
        }

        this.handleRemoteOutput(text);
      });

      // Handle stderr
      this.sshProcess.stderr?.on('data', (data) => {
        const text = data.toString();
        stderr += text;

        // Check for password prompt in stderr
        if (password && !passwordSent && /password[:\s]*$/i.test(stderr)) {
          this.sshProcess?.stdin?.write(password + '\n');
          passwordSent = true;
        }
      });

      this.sshProcess.on('error', (err) => {
        if (!connected) {
          resolve({ success: false, error: err.message });
        }
        this.handleDisconnect(err.message);
      });

      this.sshProcess.on('close', (code) => {
        if (!connected) {
          resolve({
            success: false,
            error: stderr.trim() || `SSH connection closed with code ${code}`
          });
        }
        this.handleDisconnect(`Connection closed with code ${code}`);
      });

      // Timeout for initial connection
      const timeout = (sshConfig.connectTimeout ?? 30) * 1000;
      setTimeout(() => {
        if (!connected && this.sshProcess) {
          this.sshProcess.kill();
          resolve({ success: false, error: 'Connection timed out' });
        }
      }, timeout);
    });
  }

  /**
   * Build SSH command arguments
   */
  private buildSshArgs(config: ActiveRemoteSshConfig, password?: string): string[] {
    const args: string[] = [];

    // Force pseudo-terminal for interactive mode
    args.push('-tt');

    // Don't use BatchMode if we have a password
    if (!password) {
      args.push('-o', 'BatchMode=yes');
    }

    const timeout = config.connectTimeout ?? 30;
    args.push('-o', `ConnectTimeout=${timeout}`);

    // Keep connection alive
    const aliveInterval = config.serverAliveInterval ?? 60;
    args.push('-o', `ServerAliveInterval=${aliveInterval}`);
    args.push('-o', 'ServerAliveCountMax=3');

    if (config.strictHostKeyChecking) {
      args.push('-o', `StrictHostKeyChecking=${config.strictHostKeyChecking}`);
    } else {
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

    return args;
  }

  /**
   * Handle output from remote Claude Code
   */
  private handleRemoteOutput(text: string): void {
    this.messageBuffer += text;

    // Try to parse complete JSON messages (one per line)
    const lines = this.messageBuffer.split('\n');
    this.messageBuffer = lines.pop() || ''; // Keep incomplete line in buffer

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const message = JSON.parse(trimmed) as RemoteAgentMessage;
        this.emit('message', message);
      } catch {
        // Not JSON, emit as text
        this.emit('message', { type: 'text', content: trimmed });
      }
    }
  }

  /**
   * Handle disconnection
   */
  private handleDisconnect(reason: string): void {
    const wasConnected = this.state === 'connected';
    this.state = 'disconnected';
    this.sshProcess = null;
    this.emit('stateChange', this.state);
    this.emit('disconnected', reason);

    // Auto-reconnect if was connected and haven't exceeded attempts
    if (wasConnected && this.config && this.reconnectAttempts < this.maxReconnectAttempts) {
      this.reconnectAttempts++;
      this.emit('reconnecting', this.reconnectAttempts);
      setTimeout(() => {
        if (this.config) {
          void this.connect(this.config);
        }
      }, 2000 * this.reconnectAttempts); // Exponential backoff
    }
  }

  /**
   * Send a message to the remote Claude Code
   */
  async sendMessage(content: string): Promise<boolean> {
    if (!this.sshProcess?.stdin) {
      return false;
    }

    try {
      // Send as JSON message
      const message = JSON.stringify({ type: 'user', content });
      this.sshProcess.stdin.write(message + '\n');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Send raw input to the remote agent
   */
  sendRaw(data: string): boolean {
    if (!this.sshProcess?.stdin) {
      return false;
    }

    try {
      this.sshProcess.stdin.write(data);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Disconnect from remote agent
   */
  disconnect(): void {
    this.reconnectAttempts = this.maxReconnectAttempts; // Prevent auto-reconnect

    if (this.sshProcess) {
      // Send exit command
      this.sshProcess.stdin?.write('/exit\n');

      // Force kill after timeout
      setTimeout(() => {
        if (this.sshProcess) {
          this.sshProcess.kill('SIGTERM');
          setTimeout(() => {
            if (this.sshProcess) {
              this.sshProcess.kill('SIGKILL');
            }
          }, 1000);
        }
      }, 2000);
    }

    this.state = 'disconnected';
    this.config = null;
    this.emit('stateChange', this.state);
  }

  /**
   * Shell escape a string for use in remote command
   */
  private shellEscape(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
  }
}

// Singleton instance
let remoteAgentManager: RemoteAgentManager | null = null;

export function getRemoteAgentManager(): RemoteAgentManager {
  if (!remoteAgentManager) {
    remoteAgentManager = new RemoteAgentManager();
  }
  return remoteAgentManager;
}

/**
 * Check if Claude Code CLI is available on remote machine
 */
export async function checkRemoteClaudeCode(
  sshConfig: ActiveRemoteSshConfig,
  password?: string
): Promise<{ available: boolean; version?: string; error?: string }> {
  const args: string[] = [];

  if (!password) {
    args.push('-o', 'BatchMode=yes');
  } else {
    args.push('-tt');
  }

  const timeout = sshConfig.connectTimeout ?? 10;
  args.push('-o', `ConnectTimeout=${timeout}`);

  if (sshConfig.strictHostKeyChecking) {
    args.push('-o', `StrictHostKeyChecking=${sshConfig.strictHostKeyChecking}`);
  } else {
    args.push('-o', 'StrictHostKeyChecking=accept-new');
  }

  if (sshConfig.port) {
    args.push('-p', String(sshConfig.port));
  }

  if (sshConfig.identityFile) {
    const keyPath = sshConfig.identityFile.startsWith('~')
      ? expandPath(sshConfig.identityFile)
      : sshConfig.identityFile;
    args.push('-i', keyPath);
  }

  if (sshConfig.proxyJump) {
    args.push('-J', sshConfig.proxyJump);
  }

  args.push(sshConfig.host, 'claude --version 2>/dev/null || echo "__NOT_FOUND__"');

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

      if (password && !passwordSent && /password[:\s]*$/i.test(text)) {
        child.stdin?.write(password + '\n');
        passwordSent = true;
        return;
      }

      stdout += text;
    });

    child.stderr?.on('data', (data) => {
      const text = data.toString();
      stderr += text;

      if (password && !passwordSent && /password[:\s]*$/i.test(stderr)) {
        child.stdin?.write(password + '\n');
        passwordSent = true;
      }
    });

    child.on('error', (err) => {
      resolve({ available: false, error: err.message });
    });

    child.on('close', (code) => {
      if (code !== 0) {
        resolve({ available: false, error: stderr.trim() || `Exit code ${code}` });
        return;
      }

      const output = stdout.trim();
      if (output.includes('__NOT_FOUND__')) {
        resolve({ available: false, error: 'Claude Code CLI not found on remote machine' });
      } else {
        // Extract version from output like "claude 1.2.3"
        const versionMatch = output.match(/claude\s+(\S+)/i);
        resolve({
          available: true,
          version: versionMatch?.[1] || output
        });
      }
    });

    setTimeout(() => {
      if (child.exitCode === null) {
        child.kill();
        resolve({ available: false, error: 'Connection timed out' });
      }
    }, (timeout + 5) * 1000);
  });
}
