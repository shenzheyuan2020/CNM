/**
 * Remote Session Handler
 *
 * Manages sessions that run on remote machines via SSH.
 * Instead of running CraftAgent locally, this connects to Claude Code CLI
 * on the remote machine and proxies messages through SSH.
 *
 * Architecture:
 * Local UI <-> RemoteSessionHandler <-> SSH <-> Remote Claude Code CLI
 *
 * The remote Claude Code CLI is invoked with:
 *   claude --output-format stream-json -p "message"
 *
 * This outputs JSON events line-by-line that we parse and forward to the UI.
 */

import { spawn, type ChildProcess } from 'child_process'
import { EventEmitter } from 'events'
import { homedir } from 'os'
import { sessionLog } from './logger'
import { getCredentialManager } from '@craft-agent/shared/credentials'

export interface RemoteSshConfig {
  enabled: boolean
  host: string
  rootPath: string
  port?: number
  identityFile?: string
  proxyJump?: string
  connectTimeout?: number
  serverAliveInterval?: number
  strictHostKeyChecking?: 'ask' | 'accept-new' | 'no'
  agentMode?: 'local' | 'remote'
  remoteClaudePath?: string
  args?: string[]
}

export interface RemoteSessionConfig {
  sessionId: string
  workspaceId: string
  sshConfig: RemoteSshConfig
  workingDirectory: string
  model?: string
  password?: string
}

type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'processing' | 'error'

/**
 * Claude Code CLI stream-json event types
 * See: https://docs.anthropic.com/en/docs/claude-code/cli-usage#streaming-json-output
 */
interface ClaudeStreamEvent {
  type: 'system' | 'assistant' | 'user' | 'result'
  subtype?: 'init' | 'text' | 'tool_use' | 'tool_result' | 'success' | 'error' | 'interrupted'
  // For assistant messages
  message?: {
    id?: string
    content?: Array<{
      type: 'text' | 'tool_use' | 'tool_result' | 'thinking'
      text?: string
      thinking?: string
      id?: string  // tool_use_id
      name?: string  // tool name
      input?: Record<string, unknown>
      content?: string  // tool_result content
      is_error?: boolean
    }>
  }
  // For result events
  result?: string
  cost_usd?: number
  duration_ms?: number
  duration_api_ms?: number
  is_error?: boolean
  num_turns?: number
  session_id?: string
}

/**
 * Events emitted by RemoteSessionHandler
 */
export interface RemoteSessionEvents {
  stateChange: (state: ConnectionState) => void
  connected: () => void
  disconnected: (reason: string) => void
  error: (error: string) => void

  // Content events (matching local agent events)
  text_delta: (delta: string, turnId?: string) => void
  text_complete: (text: string, turnId?: string) => void
  thinking: (thinking: string, turnId?: string) => void
  tool_start: (data: { toolName: string; toolUseId: string; toolInput: Record<string, unknown> }, turnId?: string) => void
  tool_result: (data: { toolUseId: string; result: string; isError?: boolean }, turnId?: string) => void
  complete: (data: { costUsd?: number; durationMs?: number }) => void
  interrupted: () => void
}

/**
 * Handles a single remote session via SSH
 *
 * Unlike the local CraftAgent which maintains a persistent connection,
 * RemoteSessionHandler spawns a new SSH process for each message.
 * This is simpler and more robust for remote execution.
 */
export class RemoteSessionHandler extends EventEmitter {
  private sshProcess: ChildProcess | null = null
  private state: ConnectionState = 'disconnected'
  private config: RemoteSessionConfig
  private messageBuffer = ''
  private currentTurnId: string | null = null
  private accumulatedText = ''

  constructor(config: RemoteSessionConfig) {
    super()
    this.config = config
  }

  getState(): ConnectionState {
    return this.state
  }

  isConnected(): boolean {
    // For remote mode, we're "connected" if SSH config is valid
    // Actual connection happens per-message
    return this.state !== 'error'
  }

  isProcessing(): boolean {
    return this.state === 'processing'
  }

  /**
   * Test connection to remote machine
   */
  async testConnection(): Promise<{ success: boolean; error?: string }> {
    const { sshConfig, password } = this.config
    const args = this.buildSshArgs(password, false)

    // Simple test command
    args.push(sshConfig.host, 'echo __REMOTE_OK__')

    return new Promise((resolve) => {
      let stdout = ''
      let stderr = ''
      let passwordSent = false

      const child = spawn('ssh', args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })

      child.stdout?.on('data', (data) => {
        const text = data.toString()
        if (password && !passwordSent && /password[:\s]*$/i.test(text)) {
          child.stdin?.write(password + '\n')
          passwordSent = true
          return
        }
        stdout += text
      })

      child.stderr?.on('data', (data) => {
        const text = data.toString()
        stderr += text
        if (password && !passwordSent && /password[:\s]*$/i.test(stderr)) {
          child.stdin?.write(password + '\n')
          passwordSent = true
        }
      })

      child.on('error', (err) => {
        resolve({ success: false, error: err.message })
      })

      child.on('close', (code) => {
        if (code === 0 && stdout.includes('__REMOTE_OK__')) {
          this.state = 'connected'
          this.emit('stateChange', this.state)
          resolve({ success: true })
        } else {
          this.state = 'error'
          this.emit('stateChange', this.state)
          resolve({ success: false, error: stderr.trim() || `Exit code ${code}` })
        }
      })

      setTimeout(() => {
        if (child.exitCode === null) {
          child.kill()
          resolve({ success: false, error: 'Connection timed out' })
        }
      }, (sshConfig.connectTimeout ?? 30) * 1000)
    })
  }

  /**
   * Send a message to the remote Claude Code CLI
   *
   * This spawns a new SSH process that runs:
   *   claude --output-format stream-json -p "message"
   *
   * The output is parsed line-by-line and emitted as events.
   */
  async sendMessage(content: string): Promise<boolean> {
    if (this.state === 'processing') {
      this.emit('error', 'Already processing a message')
      return false
    }

    const { sshConfig, workingDirectory, model, password } = this.config
    const args = this.buildSshArgs(password, true)

    // Build the remote command
    const claudePath = sshConfig.remoteClaudePath || 'claude'
    const escapedContent = this.shellEscape(content)

    // Build claude command with options
    const claudeArgs: string[] = ['--output-format', 'stream-json', '-p', escapedContent]
    if (model) {
      claudeArgs.push('--model', model)
    }

    // Full remote command: cd to working dir, then run claude
    const remoteCommand = `cd ${this.shellEscape(workingDirectory)} && ${claudePath} ${claudeArgs.join(' ')}`
    args.push(sshConfig.host, remoteCommand)

    sessionLog.info(`[RemoteSession] Sending message to ${sshConfig.host}: ${content.substring(0, 100)}...`)

    this.state = 'processing'
    this.emit('stateChange', this.state)
    this.messageBuffer = ''
    this.accumulatedText = ''
    this.currentTurnId = `turn_${Date.now()}`

    return new Promise((resolve) => {
      let stderr = ''
      let passwordSent = false
      let resolved = false

      this.sshProcess = spawn('ssh', args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })

      this.sshProcess.stdout?.on('data', (data) => {
        const text = data.toString()

        // Check for password prompt
        if (password && !passwordSent && /password[:\s]*$/i.test(text)) {
          this.sshProcess?.stdin?.write(password + '\n')
          passwordSent = true
          return
        }

        this.handleRemoteOutput(text)
      })

      this.sshProcess.stderr?.on('data', (data) => {
        const text = data.toString()
        stderr += text

        // Check for password prompt in stderr
        if (password && !passwordSent && /password[:\s]*$/i.test(stderr)) {
          this.sshProcess?.stdin?.write(password + '\n')
          passwordSent = true
        }
      })

      this.sshProcess.on('error', (err) => {
        sessionLog.error(`[RemoteSession] SSH error: ${err.message}`)
        this.state = 'error'
        this.emit('stateChange', this.state)
        this.emit('error', err.message)
        if (!resolved) {
          resolved = true
          resolve(false)
        }
      })

      this.sshProcess.on('close', (code) => {
        sessionLog.info(`[RemoteSession] SSH closed with code ${code}`)

        // Process any remaining buffer
        if (this.messageBuffer.trim()) {
          this.handleRemoteOutput('\n')
        }

        this.sshProcess = null

        if (code === 0) {
          this.state = 'connected'
          this.emit('stateChange', this.state)
          // Emit complete if we haven't already from a result event
          this.emit('complete', {})
        } else if (code !== null) {
          this.state = 'error'
          this.emit('stateChange', this.state)
          const errorMsg = stderr.trim() || `Remote command failed with exit code ${code}`
          this.emit('error', errorMsg)
        }

        if (!resolved) {
          resolved = true
          resolve(code === 0)
        }
      })

      // Mark as started successfully
      if (!resolved) {
        resolved = true
        resolve(true)
      }
    })
  }

  /**
   * Handle output from remote Claude Code CLI
   */
  private handleRemoteOutput(text: string): void {
    this.messageBuffer += text

    // Parse line by line (each line should be a JSON event)
    const lines = this.messageBuffer.split('\n')
    this.messageBuffer = lines.pop() || ''

    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue

      try {
        const event = JSON.parse(trimmed) as ClaudeStreamEvent
        this.processStreamEvent(event)
      } catch {
        // Not JSON - might be plain text or ANSI escape sequences
        // Log but don't emit as it's likely terminal control chars
        if (trimmed.length > 0 && !trimmed.startsWith('\x1b')) {
          sessionLog.debug(`[RemoteSession] Non-JSON output: ${trimmed.substring(0, 100)}`)
        }
      }
    }
  }

  /**
   * Process a Claude stream-json event
   */
  private processStreamEvent(event: ClaudeStreamEvent): void {
    const turnId = this.currentTurnId || undefined

    switch (event.type) {
      case 'system':
        // System init event - contains session info
        if (event.subtype === 'init') {
          sessionLog.info(`[RemoteSession] Session initialized: ${event.session_id}`)
        }
        break

      case 'assistant':
        // Assistant message content
        if (event.message?.content) {
          for (const block of event.message.content) {
            switch (block.type) {
              case 'text':
                if (block.text) {
                  // Emit as delta for streaming
                  this.emit('text_delta', block.text, turnId)
                  this.accumulatedText += block.text
                }
                break

              case 'thinking':
                if (block.thinking) {
                  this.emit('thinking', block.thinking, turnId)
                }
                break

              case 'tool_use':
                if (block.name && block.id) {
                  this.emit('tool_start', {
                    toolName: block.name,
                    toolUseId: block.id,
                    toolInput: block.input || {}
                  }, turnId)
                }
                break

              case 'tool_result':
                if (block.id) {
                  this.emit('tool_result', {
                    toolUseId: block.id,
                    result: block.content || '',
                    isError: block.is_error
                  }, turnId)
                }
                break
            }
          }
        }
        break

      case 'result':
        // Final result event
        if (event.subtype === 'success') {
          // Emit final text if we accumulated any
          if (this.accumulatedText) {
            this.emit('text_complete', this.accumulatedText, turnId)
            this.accumulatedText = ''
          }
          this.emit('complete', {
            costUsd: event.cost_usd,
            durationMs: event.duration_ms
          })
        } else if (event.subtype === 'error') {
          this.emit('error', event.result || 'Unknown error')
        } else if (event.subtype === 'interrupted') {
          this.emit('interrupted')
        }
        break

      case 'user':
        // User message echo - ignore
        break
    }
  }

  /**
   * Interrupt the current processing
   */
  interrupt(): void {
    if (this.sshProcess) {
      // Send SIGINT to the SSH process which will forward Ctrl+C
      this.sshProcess.kill('SIGINT')
      sessionLog.info('[RemoteSession] Sent interrupt signal')
    }
  }

  /**
   * Disconnect and clean up
   */
  disconnect(): void {
    if (this.sshProcess) {
      this.sshProcess.kill('SIGTERM')
      setTimeout(() => {
        if (this.sshProcess) {
          this.sshProcess.kill('SIGKILL')
        }
      }, 1000)
    }

    this.state = 'disconnected'
    this.sshProcess = null
    this.emit('stateChange', this.state)
    this.emit('disconnected', 'Disconnected by user')
  }

  /**
   * Build SSH command arguments
   */
  private buildSshArgs(password?: string, forCommand = true): string[] {
    const { sshConfig } = this.config
    const args: string[] = []

    // Force pseudo-terminal for interactive commands
    if (forCommand) {
      args.push('-tt')
    }

    // Don't use BatchMode if we have a password
    if (!password) {
      args.push('-o', 'BatchMode=yes')
    }

    const timeout = sshConfig.connectTimeout ?? 30
    args.push('-o', `ConnectTimeout=${timeout}`)

    // Keep connection alive
    const aliveInterval = sshConfig.serverAliveInterval ?? 60
    args.push('-o', `ServerAliveInterval=${aliveInterval}`)
    args.push('-o', 'ServerAliveCountMax=3')

    if (sshConfig.strictHostKeyChecking) {
      args.push('-o', `StrictHostKeyChecking=${sshConfig.strictHostKeyChecking}`)
    } else {
      args.push('-o', 'StrictHostKeyChecking=accept-new')
    }

    if (sshConfig.port) {
      args.push('-p', String(sshConfig.port))
    }

    if (sshConfig.identityFile) {
      const keyPath = sshConfig.identityFile.startsWith('~')
        ? sshConfig.identityFile.replace(/^~/, homedir())
        : sshConfig.identityFile
      args.push('-i', keyPath)
    }

    if (sshConfig.proxyJump) {
      args.push('-J', sshConfig.proxyJump)
    }

    if (sshConfig.args?.length) {
      for (const arg of sshConfig.args) {
        args.push(arg.startsWith('~') ? arg.replace(/^~/, homedir()) : arg)
      }
    }

    return args
  }

  /**
   * Shell escape a string for use in remote command
   */
  private shellEscape(value: string): string {
    // Use $'...' syntax for proper escaping of special characters
    return `$'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r')}'`
  }
}

// Track active remote sessions by workspace:session key
const remoteSessions = new Map<string, RemoteSessionHandler>()

/**
 * Get or create a remote session handler
 */
export function getRemoteSession(config: RemoteSessionConfig): RemoteSessionHandler {
  const key = `${config.workspaceId}:${config.sessionId}`

  let handler = remoteSessions.get(key)
  if (!handler) {
    handler = new RemoteSessionHandler(config)
    remoteSessions.set(key, handler)

    // Clean up when disconnected
    handler.on('disconnected', () => {
      remoteSessions.delete(key)
    })
  }

  return handler
}

/**
 * Check if a session should use remote agent mode
 */
export function shouldUseRemoteMode(sshConfig?: RemoteSshConfig): boolean {
  return !!(
    sshConfig?.enabled &&
    sshConfig.agentMode === 'remote' &&
    sshConfig.host &&
    sshConfig.rootPath
  )
}

/**
 * Get SSH password for a workspace from credential store
 */
export async function getRemoteSessionPassword(workspaceId: string): Promise<string | undefined> {
  try {
    const credentialManager = getCredentialManager()
    return await credentialManager.getSshPassword(workspaceId) ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Disconnect all remote sessions for a workspace
 */
export function disconnectWorkspaceRemoteSessions(workspaceId: string): void {
  for (const [key, handler] of remoteSessions) {
    if (key.startsWith(`${workspaceId}:`)) {
      handler.disconnect()
      remoteSessions.delete(key)
    }
  }
}

/**
 * Disconnect all remote sessions
 */
export function disconnectAllRemoteSessions(): void {
  for (const handler of remoteSessions.values()) {
    handler.disconnect()
  }
  remoteSessions.clear()
}

/**
 * Auto-detect remote environment info (Claude CLI path, home directory, etc.)
 * This is called when user selects Remote mode to pre-fill configuration
 */
export async function detectRemoteEnvironment(
  sshConfig: RemoteSshConfig,
  password?: string
): Promise<{
  success: boolean
  claudePath?: string
  claudeVersion?: string
  homeDir?: string
  currentDir?: string
  error?: string
}> {
  const args = buildSshArgsForDetection(sshConfig, password)

  // Comprehensive detection script - use getent to get real remote home dir
  const detectScript = `
    REAL_HOME=$(getent passwd $(whoami) 2>/dev/null | cut -d: -f6 || echo "$HOME")
    echo "HOME_DIR:$REAL_HOME"
    echo "CURRENT_DIR:$(pwd)"

    # Detect Claude CLI
    if command -v claude >/dev/null 2>&1; then
      CLAUDE_PATH=$(command -v claude)
      echo "CLAUDE_PATH:$CLAUDE_PATH"
      CLAUDE_VERSION=$("$CLAUDE_PATH" --version 2>/dev/null | head -1)
      echo "CLAUDE_VERSION:$CLAUDE_VERSION"
    elif [ -x "$REAL_HOME/.local/bin/claude" ]; then
      echo "CLAUDE_PATH:$REAL_HOME/.local/bin/claude"
      CLAUDE_VERSION=$("$REAL_HOME/.local/bin/claude" --version 2>/dev/null | head -1)
      echo "CLAUDE_VERSION:$CLAUDE_VERSION"
    elif [ -x "$REAL_HOME/.npm-global/bin/claude" ]; then
      echo "CLAUDE_PATH:$REAL_HOME/.npm-global/bin/claude"
      CLAUDE_VERSION=$("$REAL_HOME/.npm-global/bin/claude" --version 2>/dev/null | head -1)
      echo "CLAUDE_VERSION:$CLAUDE_VERSION"
    elif [ -x "/usr/local/bin/claude" ]; then
      echo "CLAUDE_PATH:/usr/local/bin/claude"
      CLAUDE_VERSION=$(/usr/local/bin/claude --version 2>/dev/null | head -1)
      echo "CLAUDE_VERSION:$CLAUDE_VERSION"
    else
      echo "CLAUDE_PATH:NOT_FOUND"
    fi
  `

  args.push(sshConfig.host, detectScript)

  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let passwordSent = false

    const child = spawn('ssh', args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    child.stdout?.on('data', (data) => {
      const text = data.toString()
      if (password && !passwordSent && /password[:\s]*$/i.test(text)) {
        child.stdin?.write(password + '\n')
        passwordSent = true
        return
      }
      stdout += text
    })

    child.stderr?.on('data', (data) => {
      const text = data.toString()
      stderr += text
      if (password && !passwordSent && /password[:\s]*$/i.test(stderr)) {
        child.stdin?.write(password + '\n')
        passwordSent = true
      }
    })

    child.on('error', (err) => {
      resolve({ success: false, error: err.message })
    })

    child.on('close', (code) => {
      if (code !== 0) {
        resolve({ success: false, error: stderr.trim() || `Exit code ${code}` })
        return
      }

      // Parse output
      const lines = stdout.trim().split('\n')
      const result: {
        success: boolean
        claudePath?: string
        claudeVersion?: string
        homeDir?: string
        currentDir?: string
      } = { success: true }

      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed.startsWith('HOME_DIR:')) {
          result.homeDir = trimmed.replace('HOME_DIR:', '').trim()
        } else if (trimmed.startsWith('CURRENT_DIR:')) {
          result.currentDir = trimmed.replace('CURRENT_DIR:', '').trim()
        } else if (trimmed.startsWith('CLAUDE_PATH:')) {
          const path = trimmed.replace('CLAUDE_PATH:', '').trim()
          if (path !== 'NOT_FOUND') {
            result.claudePath = path
          }
        } else if (trimmed.startsWith('CLAUDE_VERSION:')) {
          result.claudeVersion = trimmed.replace('CLAUDE_VERSION:', '').trim()
        }
      }

      resolve(result)
    })

    setTimeout(() => {
      if (child.exitCode === null) {
        child.kill()
        resolve({ success: false, error: 'Connection timed out' })
      }
    }, (sshConfig.connectTimeout ?? 15) * 1000)
  })
}

/**
 * Build SSH args for detection (simpler than full connection)
 */
function buildSshArgsForDetection(sshConfig: RemoteSshConfig, password?: string): string[] {
  const args: string[] = []

  if (!password) {
    args.push('-o', 'BatchMode=yes')
  } else {
    args.push('-tt')
  }

  args.push('-o', `ConnectTimeout=${sshConfig.connectTimeout ?? 15}`)
  args.push('-o', 'StrictHostKeyChecking=accept-new')

  if (sshConfig.port) {
    args.push('-p', String(sshConfig.port))
  }

  if (sshConfig.identityFile) {
    const keyPath = sshConfig.identityFile.startsWith('~')
      ? sshConfig.identityFile.replace(/^~/, homedir())
      : sshConfig.identityFile
    args.push('-i', keyPath)
  }

  if (sshConfig.proxyJump) {
    args.push('-J', sshConfig.proxyJump)
  }

  if (sshConfig.args?.length) {
    for (const arg of sshConfig.args) {
      args.push(arg.startsWith('~') ? arg.replace(/^~/, homedir()) : arg)
    }
  }

  return args
}
