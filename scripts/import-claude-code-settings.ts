import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getCredentialManager } from '../packages/shared/src/credentials/index.ts';
import { generateWorkspaceId, loadStoredConfig, saveConfig, type StoredConfig } from '../packages/shared/src/config/storage.ts';
import { getDefaultWorkspacesDir, generateUniqueWorkspacePath } from '../packages/shared/src/workspaces/storage.ts';

type ClaudeSettingsFile = {
  env?: Record<string, string>;
};

function readJsonFile<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, 'utf-8');
  return JSON.parse(raw) as T;
}

function redactSecret(secret: string): string {
  const value = secret.trim();
  if (value.length <= 12) return `${value.slice(0, 3)}...`;
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

async function main(): Promise<void> {
  const claudeDir = join(homedir(), '.claude');
  const settingsPath = join(claudeDir, 'settings.json');
  const settingsLocalPath = join(claudeDir, 'settings.local.json');

  const settings = readJsonFile<ClaudeSettingsFile>(settingsPath);
  const settingsLocal = readJsonFile<ClaudeSettingsFile>(settingsLocalPath);

  const mergedEnv: Record<string, string> = {
    ...(settings?.env ?? {}),
    ...(settingsLocal?.env ?? {}),
  };

  const baseUrl = mergedEnv.ANTHROPIC_BASE_URL?.trim();
  if (!baseUrl) {
    throw new Error(`Missing ANTHROPIC_BASE_URL in ${settingsPath}`);
  }

  const token =
    mergedEnv.ANTHROPIC_AUTH_TOKEN?.trim() ||
    mergedEnv.ANTHROPIC_API_KEY?.trim() ||
    '';
  if (!token) {
    throw new Error(`Missing ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY in ${settingsPath}`);
  }

  // 1) Write ~/.craft-agent/config.json (create if missing)
  const existing = loadStoredConfig();
  const config: StoredConfig = existing ?? {
    authType: 'api_key',
    workspaces: [],
    activeWorkspaceId: null,
    activeSessionId: null,
  };

  config.authType = 'api_key';
  config.anthropicBaseUrl = baseUrl;

  if (!Array.isArray(config.workspaces)) {
    config.workspaces = [];
  }

  if (config.workspaces.length === 0) {
    const workspaceId = generateWorkspaceId();
    config.workspaces.push({
      id: workspaceId,
      name: 'My Workspace',
      rootPath: generateUniqueWorkspacePath('My Workspace', getDefaultWorkspacesDir()),
      createdAt: Date.now(),
    });
    config.activeWorkspaceId = workspaceId;
  }

  if (!config.activeWorkspaceId) {
    config.activeWorkspaceId = config.workspaces[0]?.id ?? null;
  }

  saveConfig(config);

  // 2) Store credential in encrypted store (used for custom base URL auth)
  const manager = getCredentialManager();
  await manager.setApiKey(token);

  // Keep console output safe (no full secrets)
  // eslint-disable-next-line no-console
  console.log('[import] Imported Claude Code settings into Craft Agents:');
  // eslint-disable-next-line no-console
  console.log(`  baseURL: ${baseUrl}`);
  // eslint-disable-next-line no-console
  console.log(`  token: ${redactSecret(token)}`);
  // eslint-disable-next-line no-console
  console.log(`  craft config: ${join(homedir(), '.craft-agent', 'config.json')}`);
}

await main();
