import { useEffect, useMemo, useRef, useState, useCallback } from 'react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useRegisterModal } from '@/context/ModalContext'
import { useI18n } from '@/context/I18nContext'
import { CheckCircle2, XCircle, Loader2, ChevronDown, ChevronUp, Eye, EyeOff } from 'lucide-react'
import type { WorkspaceSettings } from '../../../shared/types'

export type RemoteSshSettings = NonNullable<WorkspaceSettings['remoteSsh']>

interface SshHostConfig {
  alias: string
  hostName?: string
  port?: number
  user?: string
  identityFile?: string
  proxyJump?: string
}

function splitArgs(input: string): string[] {
  const result: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }

    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }

    if (/\s/.test(ch)) {
      if (current) {
        result.push(current)
        current = ''
      }
      continue
    }

    current += ch
  }

  if (current) result.push(current)
  return result
}

export interface RemoteSshDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  value: RemoteSshSettings
  onValueChange: (value: RemoteSshSettings) => void
  onSubmit: (value: RemoteSshSettings) => void
  workspaceId?: string
}

type TestStatus = 'idle' | 'testing' | 'success' | 'error'

export function RemoteSshDialog({ open, onOpenChange, value, onValueChange, onSubmit, workspaceId }: RemoteSshDialogProps) {
  const { t } = useI18n()
  const hostRef = useRef<HTMLInputElement>(null)

  // Local UI-only state
  const [argsText, setArgsText] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [testStatus, setTestStatus] = useState<TestStatus>('idle')
  const [testError, setTestError] = useState<string | null>(null)

  // Saved hosts from ~/.ssh/config
  const [savedHosts, setSavedHosts] = useState<SshHostConfig[]>([])
  const [loadingHosts, setLoadingHosts] = useState(false)

  // Password state
  const [password, setPassword] = useState('')
  const [hasStoredPassword, setHasStoredPassword] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [passwordDirty, setPasswordDirty] = useState(false)

  // Claude CLI detection state
  const [claudeDetecting, setClaudeDetecting] = useState(false)
  const [claudeDetectResult, setClaudeDetectResult] = useState<{ found: boolean; path?: string; version?: string; homeDir?: string; error?: string } | null>(null)

  const initialArgsText = useMemo(() => (value.args && value.args.length ? value.args.join(' ') : ''), [value.args])

  useRegisterModal(open, () => onOpenChange(false))

  // Load saved hosts and password when dialog opens
  const loadSavedHosts = useCallback(async () => {
    if (!window.electronAPI?.sshGetSavedHosts) return
    setLoadingHosts(true)
    try {
      const hosts = await window.electronAPI.sshGetSavedHosts()
      setSavedHosts(hosts || [])
    } catch {
      setSavedHosts([])
    } finally {
      setLoadingHosts(false)
    }
  }, [])

  const loadStoredPassword = useCallback(async () => {
    if (!workspaceId || !window.electronAPI?.sshGetPassword) return
    try {
      const storedPwd = await window.electronAPI.sshGetPassword(workspaceId)
      setHasStoredPassword(!!storedPwd)
      // Don't show actual password, just indicate it exists
    } catch {
      setHasStoredPassword(false)
    }
  }, [workspaceId])

  useEffect(() => {
    if (open) {
      setArgsText(initialArgsText)
      setTestStatus('idle')
      setTestError(null)
      setPassword('')
      setPasswordDirty(false)
      setShowPassword(false)

      const hasAdvanced = !!(value.identityFile || value.proxyJump || value.connectTimeout || value.serverAliveInterval || value.strictHostKeyChecking || (value.args && value.args.length))
      setShowAdvanced(hasAdvanced)

      void loadSavedHosts()
      void loadStoredPassword()

      const timer = setTimeout(() => hostRef.current?.focus(), 0)
      return () => clearTimeout(timer)
    }
  }, [open, initialArgsText, value, loadSavedHosts, loadStoredPassword])

  const handleSelectSavedHost = (host: SshHostConfig) => {
    const newValue: RemoteSshSettings = {
      ...value,
      host: host.user ? `${host.user}@${host.hostName || host.alias}` : (host.hostName || host.alias),
      port: host.port,
      identityFile: host.identityFile,
      proxyJump: host.proxyJump,
    }
    onValueChange(newValue)

    // Show advanced if the host has advanced options
    if (host.identityFile || host.proxyJump) {
      setShowAdvanced(true)
    }
  }

  const handleTestConnection = async () => {
    if (!workspaceId || !value.host || !value.rootPath) return
    setTestStatus('testing')
    setTestError(null)
    try {
      const override: RemoteSshSettings = {
        ...value,
        enabled: true,
        host: value.host.trim(),
        rootPath: value.rootPath.trim(),
        identityFile: value.identityFile?.trim() || undefined,
        proxyJump: value.proxyJump?.trim() || undefined,
        args: argsText.trim() ? splitArgs(argsText.trim()) : undefined,
      }

      const result = await window.electronAPI?.sshTest(workspaceId, override)
      if (result?.success) {
        setTestStatus('success')
      } else {
        setTestStatus('error')
        setTestError(result?.error || t('settings.workspace.remoteSsh.test.unknownError'))
      }
    } catch (e) {
      setTestStatus('error')
      setTestError(e instanceof Error ? e.message : String(e))
    }
  }

  const handleSubmit = async () => {
    const trimmedHost = value.host.trim()
    const trimmedRoot = value.rootPath.trim()

    const parsedPort = value.port
    const portValid = parsedPort === undefined || (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535)

    if (!portValid) return

    const next: RemoteSshSettings = {
      ...value,
      host: trimmedHost,
      rootPath: trimmedRoot,
      identityFile: value.identityFile?.trim() || undefined,
      proxyJump: value.proxyJump?.trim() || undefined,
      args: argsText.trim() ? splitArgs(argsText.trim()) : undefined,
    }

    if (!next.host || !next.rootPath) {
      next.enabled = false
    }

    // Save password if changed
    if (workspaceId && window.electronAPI) {
      if (passwordDirty) {
        if (password.trim()) {
          await window.electronAPI.sshSetPassword(workspaceId, password.trim())
        } else if (hasStoredPassword) {
          await window.electronAPI.sshDeletePassword(workspaceId)
        }
      }
    }

    onValueChange(next)
    onSubmit(next)
    onOpenChange(false) // Close dialog after save
  }

  const handleClearPassword = async () => {
    if (!workspaceId || !window.electronAPI?.sshDeletePassword) return
    await window.electronAPI.sshDeletePassword(workspaceId)
    setHasStoredPassword(false)
    setPassword('')
    setPasswordDirty(false)
  }

  const canTest = !!(workspaceId && value.host?.trim() && value.rootPath?.trim())

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[640px] max-h-[85vh] overflow-y-auto" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{t('settings.workspace.remoteSsh.dialog.title')}</DialogTitle>
          <DialogDescription>{t('settings.workspace.remoteSsh.dialog.description')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {/* Enable toggle */}
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-sm font-medium">{t('settings.workspace.remoteSsh.enabled.label')}</div>
              <div className="text-xs text-muted-foreground mt-0.5">{t('settings.workspace.remoteSsh.enabled.description')}</div>
            </div>
            <Switch
              checked={value.enabled}
              onCheckedChange={(checked) => onValueChange({ ...value, enabled: checked })}
            />
          </div>

          {/* Saved hosts selector */}
          {savedHosts.length > 0 && (
            <div className="space-y-1.5">
              <label className="text-sm font-medium">{t('settings.workspace.remoteSsh.savedHosts.label')}</label>
              <select
                className="w-full h-9 px-3 rounded-md border border-input bg-background text-sm"
                value=""
                onChange={(e) => {
                  const host = savedHosts.find(h => h.alias === e.target.value)
                  if (host) handleSelectSavedHost(host)
                }}
              >
                <option value="">{t('settings.workspace.remoteSsh.savedHosts.placeholder')}</option>
                {savedHosts.map((host) => (
                  <option key={host.alias} value={host.alias}>
                    {host.alias}{host.hostName ? ` (${host.hostName})` : ''}{host.user ? ` - ${host.user}` : ''}
                  </option>
                ))}
              </select>
              <div className="text-xs text-muted-foreground">{t('settings.workspace.remoteSsh.savedHosts.hint')}</div>
            </div>
          )}

          {/* Host and Port */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2 space-y-1.5">
              <label className="text-sm font-medium">{t('settings.workspace.remoteSsh.host.label')}*</label>
              <Input
                ref={hostRef}
                value={value.host}
                onChange={(e) => onValueChange({ ...value, host: e.target.value })}
                placeholder={t('settings.workspace.remoteSsh.host.placeholder')}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium">{t('settings.workspace.remoteSsh.port.label')}</label>
              <Input
                inputMode="numeric"
                value={value.port ?? ''}
                onChange={(e) => {
                  const raw = e.target.value.trim()
                  if (!raw) return onValueChange({ ...value, port: undefined })
                  const n = Number(raw)
                  onValueChange({ ...value, port: Number.isFinite(n) ? n : value.port })
                }}
                placeholder={t('settings.workspace.remoteSsh.port.placeholder')}
              />
            </div>
          </div>

          {/* Root path */}
          <div className="space-y-1.5">
            <label className="text-sm font-medium">{t('settings.workspace.remoteSsh.rootPath.label')}*</label>
            <Input
              value={value.rootPath}
              onChange={(e) => onValueChange({ ...value, rootPath: e.target.value })}
              placeholder={t('settings.workspace.remoteSsh.rootPath.placeholder')}
            />
          </div>

          {/* Agent Mode Selector */}
          <div className="space-y-1.5">
            <label className="text-sm font-medium">{t('settings.workspace.remoteSsh.agentMode.label')}</label>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => onValueChange({ ...value, agentMode: 'local' })}
                className={`flex-1 px-3 py-2 text-sm rounded-md border transition-colors ${
                  (value.agentMode ?? 'local') === 'local'
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-input hover:bg-muted'
                }`}
              >
                <div className="font-medium">{t('settings.workspace.remoteSsh.agentMode.local.title')}</div>
                <div className="text-xs text-muted-foreground mt-0.5">{t('settings.workspace.remoteSsh.agentMode.local.description')}</div>
              </button>
              <button
                type="button"
                onClick={async () => {
                  onValueChange({ ...value, agentMode: 'remote' })
                  // Auto-detect Claude CLI when switching to remote mode
                  if (workspaceId && value.host?.trim()) {
                    setClaudeDetecting(true)
                    setClaudeDetectResult(null)
                    try {
                      const override = { ...value, enabled: true, agentMode: 'remote' as const }
                      const result = await window.electronAPI?.sshDetectClaude(workspaceId, override)
                      setClaudeDetectResult(result || null)
                      if (result?.found || result?.homeDir) {
                        const updates: Partial<typeof value> = { agentMode: 'remote' }
                        if (result.path) updates.remoteClaudePath = result.path
                        // Auto-fill rootPath with home directory if not already set
                        if (result.homeDir && !value.rootPath?.trim()) {
                          updates.rootPath = result.homeDir
                        }
                        onValueChange({ ...value, ...updates })
                      }
                    } catch {
                      setClaudeDetectResult({ found: false, error: 'Detection failed' })
                    } finally {
                      setClaudeDetecting(false)
                    }
                  }
                }}
                className={`flex-1 px-3 py-2 text-sm rounded-md border transition-colors ${
                  value.agentMode === 'remote'
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-input hover:bg-muted'
                }`}
              >
                <div className="font-medium">{t('settings.workspace.remoteSsh.agentMode.remote.title')}</div>
                <div className="text-xs text-muted-foreground mt-0.5">{t('settings.workspace.remoteSsh.agentMode.remote.description')}</div>
              </button>
            </div>
            <div className="text-xs text-muted-foreground">{t('settings.workspace.remoteSsh.agentMode.hint')}</div>
          </div>

          {/* Remote Claude Detection Result - only show in remote mode */}
          {value.agentMode === 'remote' && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-sm font-medium">{t('settings.workspace.remoteSsh.remoteClaudePath.label')}</label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={async () => {
                    if (!workspaceId || !value.host?.trim()) return
                    setClaudeDetecting(true)
                    setClaudeDetectResult(null)
                    try {
                      const override = { ...value, enabled: true }
                      const result = await window.electronAPI?.sshDetectClaude(workspaceId, override)
                      setClaudeDetectResult(result || null)
                      if (result?.found && result.path) {
                        onValueChange({ ...value, remoteClaudePath: result.path })
                      }
                    } catch {
                      setClaudeDetectResult({ found: false, error: 'Detection failed' })
                    } finally {
                      setClaudeDetecting(false)
                    }
                  }}
                  disabled={claudeDetecting || !value.host?.trim()}
                  className="h-7 text-xs"
                >
                  {claudeDetecting ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
                  {t('settings.workspace.remoteSsh.remoteClaudePath.detect')}
                </Button>
              </div>

              {/* Detection status */}
              {claudeDetectResult && (
                <div className={`flex items-center gap-2 text-sm ${claudeDetectResult.found ? 'text-green-600 dark:text-green-400' : 'text-destructive'}`}>
                  {claudeDetectResult.found ? (
                    <>
                      <CheckCircle2 className="h-4 w-4 shrink-0" />
                      <span>Found: {claudeDetectResult.path} (v{claudeDetectResult.version})</span>
                    </>
                  ) : (
                    <>
                      <XCircle className="h-4 w-4 shrink-0" />
                      <span>{claudeDetectResult.error || 'Claude CLI not found'}</span>
                    </>
                  )}
                </div>
              )}

              <Input
                value={value.remoteClaudePath ?? ''}
                onChange={(e) => onValueChange({ ...value, remoteClaudePath: e.target.value })}
                placeholder={t('settings.workspace.remoteSsh.remoteClaudePath.placeholder')}
              />
              <div className="text-xs text-muted-foreground">{t('settings.workspace.remoteSsh.remoteClaudePath.hint')}</div>
            </div>
          )}

          {/* Identity file */}
          <div className="space-y-1.5">
            <label className="text-sm font-medium">{t('settings.workspace.remoteSsh.identityFile.label')}</label>
            <Input
              value={value.identityFile ?? ''}
              onChange={(e) => onValueChange({ ...value, identityFile: e.target.value })}
              placeholder={t('settings.workspace.remoteSsh.identityFile.placeholder')}
            />
            <div className="text-xs text-muted-foreground">{t('settings.workspace.remoteSsh.identityFile.hint')}</div>
          </div>

          {/* Password */}
          <div className="space-y-1.5">
            <label className="text-sm font-medium">{t('settings.workspace.remoteSsh.password.label')}</label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Input
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value)
                    setPasswordDirty(true)
                  }}
                  placeholder={hasStoredPassword ? t('settings.workspace.remoteSsh.password.stored') : t('settings.workspace.remoteSsh.password.placeholder')}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              {hasStoredPassword && (
                <Button type="button" variant="outline" size="sm" onClick={handleClearPassword}>
                  {t('common.clear')}
                </Button>
              )}
            </div>
            <div className="text-xs text-muted-foreground">{t('settings.workspace.remoteSsh.password.hint')}</div>
          </div>

          {/* Connection Test */}
          <div className="flex items-center gap-3 p-3 rounded-lg bg-muted/50 border border-border/50">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleTestConnection}
              disabled={!canTest || testStatus === 'testing'}
            >
              {testStatus === 'testing' && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              {t('settings.workspace.remoteSsh.test.button')}
            </Button>
            <div className="flex-1 min-w-0">
              {testStatus === 'success' && (
                <div className="flex items-center gap-2 text-sm text-green-600 dark:text-green-400">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>{t('settings.workspace.remoteSsh.test.success')}</span>
                </div>
              )}
              {testStatus === 'error' && (
                <div className="flex items-start gap-2 text-sm text-destructive">
                  <XCircle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span className="break-words">{testError}</span>
                </div>
              )}
              {testStatus === 'idle' && !canTest && (
                <div className="text-xs text-muted-foreground">
                  {t('settings.workspace.remoteSsh.test.hint')}
                </div>
              )}
            </div>
          </div>

          {/* Advanced Options Toggle */}
          <button
            type="button"
            onClick={() => setShowAdvanced(!showAdvanced)}
            className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground transition-colors"
          >
            {showAdvanced ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            {t('settings.workspace.remoteSsh.advanced.toggle')}
          </button>

          {showAdvanced && (
            <div className="space-y-4 pl-2 border-l-2 border-border/50">
              {/* ProxyJump */}
              <div className="space-y-1.5">
                <label className="text-sm font-medium">{t('settings.workspace.remoteSsh.proxyJump.label')}</label>
                <Input
                  value={value.proxyJump ?? ''}
                  onChange={(e) => onValueChange({ ...value, proxyJump: e.target.value })}
                  placeholder={t('settings.workspace.remoteSsh.proxyJump.placeholder')}
                />
                <div className="text-xs text-muted-foreground">{t('settings.workspace.remoteSsh.proxyJump.hint')}</div>
              </div>

              {/* Timeout and KeepAlive */}
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="text-sm font-medium">{t('settings.workspace.remoteSsh.connectTimeout.label')}</label>
                  <Input
                    inputMode="numeric"
                    value={value.connectTimeout ?? ''}
                    onChange={(e) => {
                      const raw = e.target.value.trim()
                      if (!raw) return onValueChange({ ...value, connectTimeout: undefined })
                      const n = Number(raw)
                      onValueChange({ ...value, connectTimeout: Number.isFinite(n) && n > 0 ? n : value.connectTimeout })
                    }}
                    placeholder="10"
                  />
                  <div className="text-xs text-muted-foreground">{t('settings.workspace.remoteSsh.connectTimeout.hint')}</div>
                </div>
                <div className="space-y-1.5">
                  <label className="text-sm font-medium">{t('settings.workspace.remoteSsh.serverAliveInterval.label')}</label>
                  <Input
                    inputMode="numeric"
                    value={value.serverAliveInterval ?? ''}
                    onChange={(e) => {
                      const raw = e.target.value.trim()
                      if (!raw) return onValueChange({ ...value, serverAliveInterval: undefined })
                      const n = Number(raw)
                      onValueChange({ ...value, serverAliveInterval: Number.isFinite(n) && n >= 0 ? n : value.serverAliveInterval })
                    }}
                    placeholder="0"
                  />
                  <div className="text-xs text-muted-foreground">{t('settings.workspace.remoteSsh.serverAliveInterval.hint')}</div>
                </div>
              </div>

              {/* StrictHostKeyChecking */}
              <div className="space-y-1.5">
                <label className="text-sm font-medium">{t('settings.workspace.remoteSsh.strictHostKeyChecking.label')}</label>
                <select
                  className="w-full h-9 px-3 rounded-md border border-input bg-background text-sm"
                  value={value.strictHostKeyChecking ?? 'ask'}
                  onChange={(e) => onValueChange({ ...value, strictHostKeyChecking: e.target.value as 'ask' | 'accept-new' | 'no' })}
                >
                  <option value="ask">{t('settings.workspace.remoteSsh.strictHostKeyChecking.option.ask')}</option>
                  <option value="accept-new">{t('settings.workspace.remoteSsh.strictHostKeyChecking.option.acceptNew')}</option>
                  <option value="no">{t('settings.workspace.remoteSsh.strictHostKeyChecking.option.no')}</option>
                </select>
                <div className="text-xs text-muted-foreground">{t('settings.workspace.remoteSsh.strictHostKeyChecking.hint')}</div>
              </div>

              {/* Extra Args */}
              <div className="space-y-1.5">
                <label className="text-sm font-medium">{t('settings.workspace.remoteSsh.args.label')}</label>
                <Input
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                  placeholder={t('settings.workspace.remoteSsh.args.placeholder')}
                />
                <div className="text-xs text-muted-foreground">{t('settings.workspace.remoteSsh.args.hint')}</div>
              </div>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button onClick={handleSubmit}>
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
