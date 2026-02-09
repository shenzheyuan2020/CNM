/**
 * Workspace Types
 *
 * Workspaces are the top-level organizational unit. Everything (sources, sessions)
 * is scoped to a workspace.
 *
 * Directory structure:
 * ~/.craft-agent/workspaces/{slug}/
 *   ├── config.json      - Workspace settings
 *   ├── sources/         - Data sources (MCP, API, local)
 *   └── sessions/        - Conversation sessions
 */

import type { PermissionMode } from '../agent/mode-manager.ts';
import type { ThinkingLevel } from '../agent/thinking-levels.ts';

/**
 * Remote SSH workspace configuration.
 *
 * When enabled, the app can route file operations and commands through SSH
 * (implemented at the agent/tool layer; see packages/shared/src/agent).
 */
export interface RemoteSshWorkspaceConfig {
  /**
   * Enable remote SSH mode for this workspace.
   */
  enabled: boolean;

  /**
   * SSH host string passed to `ssh` / `scp`.
   * Examples: `my-host`, `user@my-host`, `10.0.0.8`.
   * Supports aliases from `~/.ssh/config`.
   */
  host: string;

  /**
   * Remote working directory root (absolute path recommended).
   * All file paths are resolved relative to this directory unless absolute.
   * Example: `/home/user/my-repo`.
   */
  rootPath: string;

  /**
   * Optional SSH port.
   */
  port?: number;

  /**
   * Optional path to SSH private key file.
   * Example: `~/.ssh/id_ed25519`.
   * Will be passed as `-i <path>` to ssh commands.
   */
  identityFile?: string;

  /**
   * Optional jump host (bastion/proxy) for SSH connections.
   * Example: `jump-user@bastion.example.com` or `bastion` (if defined in ~/.ssh/config).
   * Will be passed as `-J <host>` to ssh commands.
   */
  proxyJump?: string;

  /**
   * Connection timeout in seconds (default: 10).
   * How long to wait for the initial connection before giving up.
   */
  connectTimeout?: number;

  /**
   * Server alive interval in seconds (default: 0 = disabled).
   * When set, sends keepalive packets every N seconds to prevent connection drops.
   * Recommended: 60 for long-running operations.
   */
  serverAliveInterval?: number;

  /**
   * How to handle unknown host keys.
   * - 'ask': Fail if host key is unknown (default, most secure)
   * - 'accept-new': Automatically accept new host keys but reject changed ones
   * - 'no': Accept any host key (least secure, use with caution)
   */
  strictHostKeyChecking?: 'ask' | 'accept-new' | 'no';

  /**
   * Agent execution mode.
   * - 'local': Agent runs locally, SSH is used only for file operations (default)
   * - 'remote': Agent runs on the remote machine via SSH tunnel
   *
   * Remote mode requires Claude Code CLI to be installed on the remote machine.
   * Benefits of remote mode:
   * - No file syncing needed - agent has direct access to remote files
   * - Lower latency for file operations
   * - Uses remote machine's resources
   */
  agentMode?: 'local' | 'remote';

  /**
   * Path to Claude Code CLI on remote machine (only used in remote mode).
   * Defaults to 'claude' (assumes it's in PATH).
   * Example: '/home/user/.local/bin/claude' or '~/.npm-global/bin/claude'
   */
  remoteClaudePath?: string;

  /**
   * Optional extra args appended to `ssh` / `scp` invocations.
   * Example: `["-i", "~/.ssh/id_ed25519"]`.
   */
  args?: string[];
}

/**
 * Local MCP server configuration
 * Controls whether stdio-based (local subprocess) MCP servers can be spawned.
 */
export interface LocalMcpConfig {
  /**
   * Whether local (stdio) MCP servers are enabled for this workspace.
   * When false, only HTTP-based MCP servers will be used.
   * Default: true (can be overridden by CRAFT_LOCAL_MCP_ENABLED env var)
   */
  enabled: boolean;
}

/**
 * Workspace configuration (stored in config.json)
 */
export interface WorkspaceConfig {
  id: string;
  name: string;
  slug: string; // Folder name (URL-safe)

  /**
   * Default settings for new sessions in this workspace
   */
  defaults?: {
    model?: string;
    enabledSourceSlugs?: string[]; // Sources to enable by default
    permissionMode?: PermissionMode; // Default permission mode ('safe', 'ask', 'allow-all')
    cyclablePermissionModes?: PermissionMode[]; // Which modes can be cycled with SHIFT+TAB (min 2, default: all 3)
    workingDirectory?: string;
    /** When enabled, the agent can operate on a remote project over SSH. */
    remoteSsh?: RemoteSshWorkspaceConfig;
    thinkingLevel?: ThinkingLevel; // Default thinking level ('off', 'think', 'max') - default: 'think'
    colorTheme?: string; // Color theme override for this workspace (preset ID). Undefined = inherit from app default.
  };

  /**
   * Local MCP server configuration.
   * Controls whether stdio-based MCP servers can be spawned in this workspace.
   * Resolution order: ENV (CRAFT_LOCAL_MCP_ENABLED) > workspace config > default (true)
   */
  localMcpServers?: LocalMcpConfig;

  createdAt: number;
  updatedAt: number;
}

/**
 * Workspace creation input
 */
export interface CreateWorkspaceInput {
  name: string;
  defaults?: WorkspaceConfig['defaults'];
}

/**
 * Loaded workspace with resolved sources
 */
export interface LoadedWorkspace {
  config: WorkspaceConfig;
  sourceSlugs: string[]; // Available source slugs (not fully loaded to save memory)
  sessionCount: number; // Number of sessions
}

/**
 * Workspace summary for listing (lightweight)
 */
export interface WorkspaceSummary {
  slug: string;
  name: string;
  sourceCount: number;
  sessionCount: number;
  createdAt: number;
  updatedAt: number;
}
