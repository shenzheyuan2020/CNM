/**
 * RemoteWorkspaceFilesSection - Remote folder preview via SSH (experimental).
 *
 * Displays a lazily-loaded tree of the remote working directory for the session.
 * Clicking a file pulls it into the local ssh-cache and opens the in-app preview.
 */

import * as React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronRight, File, Folder, FolderOpen, RefreshCw, Wifi, WifiOff, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ScrollArea } from '@/components/ui/scroll-area'
import { useAppShellContext } from '@/context/AppShellContext'
import type { RemoteFsEntry } from '../../../shared/types'
import type { RemoteSshSettings } from '@/components/ui/remote-ssh-dialog'

export interface RemoteWorkspaceFilesSectionProps {
  workspaceId: string
  remoteSsh: RemoteSshSettings
  workingDirectory?: string
  className?: string
  showHeader?: boolean
}

function isWindowsAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\')
}

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/')
}

function stripTrailingSlashes(p: string): string {
  return p.replace(/\/+$/, '')
}

function joinPosix(a: string, b: string): string {
  const left = stripTrailingSlashes(a)
  const right = b.replace(/^\/+/, '')
  return right ? `${left}/${right}` : left
}

function getPathBasenamePosix(p: string): string {
  const parts = stripTrailingSlashes(toPosixPath(p)).split('/')
  return parts[parts.length - 1] || p
}

function getFileIcon(entry: RemoteFsEntry, expanded?: boolean) {
  const iconClass = 'h-3.5 w-3.5 text-muted-foreground shrink-0'
  if (entry.type === 'directory') {
    return expanded ? <FolderOpen className={iconClass} /> : <Folder className={iconClass} />
  }
  return <File className={iconClass} />
}

export function RemoteWorkspaceFilesSection({
  workspaceId,
  remoteSsh,
  workingDirectory,
  className,
  showHeader = true,
}: RemoteWorkspaceFilesSectionProps) {
  const rootPath = useMemo(() => stripTrailingSlashes(toPosixPath(remoteSsh.rootPath.trim())), [remoteSsh.rootPath])

  const baseAbs = useMemo(() => {
    const wd = (workingDirectory ?? '').trim()
    if (!wd) return rootPath
    if (isWindowsAbsolutePath(wd)) return rootPath
    const posixWd = toPosixPath(wd)
    if (posixWd.startsWith('/')) return stripTrailingSlashes(posixWd)
    return stripTrailingSlashes(joinPosix(rootPath, posixWd))
  }, [rootPath, workingDirectory])

  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set())
  const [entriesByDir, setEntriesByDir] = useState<Record<string, RemoteFsEntry[]>>({})
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(() => new Set())
  const [error, setError] = useState<string | null>(null)
  const [pullingPath, setPullingPath] = useState<string | null>(null)
  const [isConnected, setIsConnected] = useState<boolean | null>(null) // null = checking, true = connected, false = disconnected
  const [isRefreshing, setIsRefreshing] = useState(false)

  const { onOpenFile } = useAppShellContext()

  const loadDir = useCallback(async (dirAbs: string) => {
    if (!window.electronAPI?.sshListDir) return

    setLoadingDirs((prev) => {
      const next = new Set(prev)
      next.add(dirAbs)
      return next
    })

    try {
      const entries = await window.electronAPI.sshListDir(workspaceId, dirAbs)
      setEntriesByDir((prev) => ({ ...prev, [dirAbs]: entries }))
      setError(null)
      setIsConnected(true)
    } catch (e) {
      setEntriesByDir((prev) => ({ ...prev, [dirAbs]: [] }))
      const errMsg = e instanceof Error ? e.message : String(e)
      setError(errMsg)
      // Check if it's a connection error
      if (errMsg.includes('Permission denied') || errMsg.includes('Connection') || errMsg.includes('timeout')) {
        setIsConnected(false)
      }
    } finally {
      setLoadingDirs((prev) => {
        const next = new Set(prev)
        next.delete(dirAbs)
        return next
      })
    }
  }, [workspaceId])

  // Load root listing when baseAbs changes
  useEffect(() => {
    setExpandedDirs(new Set())
    setEntriesByDir({})
    setError(null)
    setIsConnected(null)
    void loadDir(baseAbs)
  }, [baseAbs, loadDir])

  // Refresh all expanded directories
  const handleRefresh = useCallback(async () => {
    setIsRefreshing(true)
    setError(null)

    // Reload root
    await loadDir(baseAbs)

    // Reload all expanded directories
    const expandedArray = Array.from(expandedDirs)
    await Promise.all(expandedArray.map(dir => loadDir(dir)))

    setIsRefreshing(false)
  }, [baseAbs, expandedDirs, loadDir])

  const handleToggleDir = (entry: RemoteFsEntry) => {
    if (entry.type !== 'directory') return

    setExpandedDirs((prev) => {
      const next = new Set(prev)
      if (next.has(entry.path)) {
        next.delete(entry.path)
      } else {
        next.add(entry.path)
        if (!entriesByDir[entry.path]) {
          void loadDir(entry.path)
        }
      }
      return next
    })
  }

  const handleOpenFile = async (entry: RemoteFsEntry) => {
    if (entry.type !== 'file') return
    if (!window.electronAPI?.sshPullFile) return
    setPullingPath(entry.path)
    try {
      const localPath = await window.electronAPI.sshPullFile(workspaceId, entry.path, workingDirectory)
      onOpenFile(localPath)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setPullingPath(null)
    }
  }

  const renderTree = (dirAbs: string, level: number): React.ReactNode => {
    const entries = entriesByDir[dirAbs] ?? []
    return entries.map((entry) => {
      const isDir = entry.type === 'directory'
      const expanded = isDir && expandedDirs.has(entry.path)
      const isLoading = loadingDirs.has(entry.path)
      const isPulling = pullingPath === entry.path

      return (
        <div key={entry.path}>
          <div
            className={cn(
              'group flex items-center gap-2 rounded-[6px] px-2 py-1.5 text-[13px] select-none',
              'hover:bg-foreground/5'
            )}
            style={{ paddingLeft: 8 + level * 14 }}
          >
            {isDir ? (
              <button
                type="button"
                onClick={() => handleToggleDir(entry)}
                className={cn(
                  'h-5 w-5 grid place-items-center rounded-[4px] text-muted-foreground',
                  'opacity-0 group-hover:opacity-100 transition-opacity',
                  expanded && 'opacity-100'
                )}
                aria-label={expanded ? 'Collapse folder' : 'Expand folder'}
              >
                <ChevronRight className={cn('h-4 w-4 transition-transform', expanded && 'rotate-90')} />
              </button>
            ) : (
              <span className="h-5 w-5" />
            )}

            {getFileIcon(entry, expanded)}

            <button
              type="button"
              onClick={() => (isDir ? handleToggleDir(entry) : void handleOpenFile(entry))}
              className={cn(
                'flex-1 min-w-0 truncate text-left',
                (isLoading || isPulling) && 'opacity-60'
              )}
            >
              {entry.name}
              {isDir && isLoading && <span className="ml-2 text-xs text-muted-foreground">(loading)</span>}
              {!isDir && isPulling && <span className="ml-2 text-xs text-muted-foreground">(syncing)</span>}
            </button>
          </div>

          {isDir && expanded && (
            <div>
              {entriesByDir[entry.path]
                ? renderTree(entry.path, level + 1)
                : (
                  <div className="px-4 py-2 text-xs text-muted-foreground" style={{ paddingLeft: 8 + (level + 1) * 14 }}>
                    Loading…
                  </div>
                )}
            </div>
          )}
        </div>
      )
    })
  }

  if (!remoteSsh.enabled || !remoteSsh.host || !remoteSsh.rootPath) {
    return null
  }

  const agentMode = remoteSsh.agentMode ?? 'local'
  const modeLabel = agentMode === 'remote' ? 'Remote Agent' : 'Local Agent'
  const rootEntries = entriesByDir[baseAbs] ?? []
  const isRootLoading = loadingDirs.has(baseAbs)
  const isEmpty = !isRootLoading && rootEntries.length === 0 && !error

  // Connection status icon
  const ConnectionIcon = () => {
    if (isConnected === null || isRootLoading) {
      return <Loader2 className="h-3 w-3 text-muted-foreground animate-spin" />
    }
    if (isConnected) {
      return <Wifi className="h-3 w-3 text-green-500" />
    }
    return <WifiOff className="h-3 w-3 text-destructive" />
  }

  return (
    <div className={cn('flex flex-col h-full min-h-0', className)}>
      {showHeader && (
        <div className="px-4 pt-4 pb-2 shrink-0 select-none space-y-1">
          {/* Host and mode info */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ConnectionIcon />
              <span className="text-xs font-medium truncate max-w-[140px]" title={remoteSsh.host}>
                {remoteSsh.host}
              </span>
            </div>
            <div className="flex items-center gap-1">
              <span className={cn(
                'text-[10px] px-1.5 py-0.5 rounded',
                agentMode === 'remote'
                  ? 'bg-primary/10 text-primary'
                  : 'bg-muted text-muted-foreground'
              )}>
                {modeLabel}
              </span>
              <button
                type="button"
                onClick={handleRefresh}
                disabled={isRefreshing || isRootLoading}
                className={cn(
                  'p-1 rounded-[4px] text-muted-foreground hover:text-foreground hover:bg-foreground/5 transition-colors',
                  (isRefreshing || isRootLoading) && 'opacity-50 cursor-not-allowed'
                )}
                title="Refresh"
              >
                <RefreshCw className={cn('h-3.5 w-3.5', isRefreshing && 'animate-spin')} />
              </button>
            </div>
          </div>
          {/* Current path */}
          <div className="text-[10px] text-muted-foreground truncate" title={baseAbs}>
            {baseAbs}
          </div>
        </div>
      )}

      {error && (
        <div className="px-4 py-2 text-xs text-destructive shrink-0 bg-destructive/5 mx-2 rounded-md">
          <div className="font-medium mb-1">Connection Error</div>
          <div className="opacity-80 break-words">{error}</div>
        </div>
      )}

      <ScrollArea className="flex-1 min-h-0">
        <div className="px-2 py-1">
          {/* Empty state */}
          {isEmpty && (
            <div className="px-4 py-8 text-center">
              <div className="text-xs text-muted-foreground">
                {isConnected === false ? (
                  <>
                    <WifiOff className="h-8 w-8 mx-auto mb-2 opacity-50" />
                    <div>Unable to connect</div>
                    <div className="mt-1 opacity-70">Check your SSH configuration</div>
                  </>
                ) : (
                  <>
                    <Folder className="h-8 w-8 mx-auto mb-2 opacity-50" />
                    <div>Directory is empty</div>
                  </>
                )}
              </div>
            </div>
          )}

          {/* File tree */}
          {renderTree(baseAbs, 0)}
        </div>
      </ScrollArea>
    </div>
  )
}

