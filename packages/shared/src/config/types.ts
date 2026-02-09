/**
 * Config Types (Browser-safe)
 *
 * Pure type definitions for configuration.
 * Re-exports from @craft-agent/core for compatibility.
 */

// Re-export all config types from core (single source of truth)
export type {
  Workspace,
  McpAuthType,
  AuthType,
  OAuthCredentials,
} from '@craft-agent/core/types';

/**
 * UI language setting stored in ~/.craft-agent/config.json.
 * - `system`: follow OS/browser language preference.
 * - `en`: English.
 * - `zh-CN`: Simplified Chinese.
 */
export type UiLanguageSetting = 'system' | 'en' | 'zh-CN';
