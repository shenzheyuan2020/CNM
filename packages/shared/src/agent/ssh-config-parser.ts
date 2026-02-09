/**
 * SSH Config Parser
 *
 * Parses ~/.ssh/config to extract saved SSH host configurations.
 * Used to provide a dropdown of available SSH hosts in the UI.
 */

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

export interface SshHostConfig {
  /** Host alias (the name you use to connect, e.g., "myserver") */
  alias: string;
  /** Actual hostname or IP address */
  hostName?: string;
  /** SSH port */
  port?: number;
  /** Username */
  user?: string;
  /** Path to identity file (private key) */
  identityFile?: string;
  /** ProxyJump host */
  proxyJump?: string;
}

/**
 * Parse SSH config file and extract host configurations.
 * Returns an array of parsed host configs.
 */
export function parseSshConfig(configPath?: string): SshHostConfig[] {
  const path = configPath || join(homedir(), '.ssh', 'config');

  if (!existsSync(path)) {
    return [];
  }

  try {
    const content = readFileSync(path, 'utf8');
    return parseSshConfigContent(content);
  } catch {
    return [];
  }
}

/**
 * Parse SSH config content string.
 */
export function parseSshConfigContent(content: string): SshHostConfig[] {
  const hosts: SshHostConfig[] = [];
  let currentHost: SshHostConfig | null = null;

  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    // Remove comments and trim
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;

    // Parse key-value pairs (handle both "Key Value" and "Key=Value" formats)
    const match = line.match(/^(\S+)\s*[=\s]\s*(.+)$/i);
    if (!match) continue;

    const key = match[1];
    const value = match[2];
    if (!key || !value) continue;

    const keyLower = key.toLowerCase();

    if (keyLower === 'host') {
      // Save previous host if exists
      if (currentHost && currentHost.alias !== '*') {
        hosts.push(currentHost);
      }

      // Start new host (skip wildcard patterns)
      const alias = value.trim();
      if (alias.includes('*') || alias.includes('?')) {
        currentHost = null;
      } else {
        currentHost = { alias };
      }
    } else if (currentHost) {
      // Parse host-specific options
      switch (keyLower) {
        case 'hostname':
          currentHost.hostName = value.trim();
          break;
        case 'port':
          const port = parseInt(value.trim(), 10);
          if (!isNaN(port) && port > 0 && port <= 65535) {
            currentHost.port = port;
          }
          break;
        case 'user':
          currentHost.user = value.trim();
          break;
        case 'identityfile':
          currentHost.identityFile = value.trim().replace(/^["']|["']$/g, '');
          break;
        case 'proxyjump':
          currentHost.proxyJump = value.trim();
          break;
      }
    }
  }

  // Don't forget the last host
  if (currentHost && currentHost.alias !== '*') {
    hosts.push(currentHost);
  }

  return hosts;
}

/**
 * Get a specific host config by alias.
 */
export function getSshHostConfig(alias: string, configPath?: string): SshHostConfig | null {
  const hosts = parseSshConfig(configPath);
  return hosts.find(h => h.alias === alias) || null;
}
