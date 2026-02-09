import { useCallback, useEffect, useMemo, useState } from 'react'
import { Folder, File as FileIcon, ChevronLeft, RefreshCw } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { cn } from '@/lib/utils'
import { useI18n } from '@/context/I18nContext'
import type { RemoteFsEntry } from '../../../shared/types'
import type { RemoteSshSettings } from './remote-ssh-dialog'

function normalizeRelPath(input: string): string {
  const trimmed = input.trim().replace(/\\/g, '/').replace(/^\/+/, '')
  if (!trimmed) return ''
  const parts: string[] = []
  for (const part of trimmed.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return parts.join('/')
}

function joinRelPath(base: string, name: string): string {
  if (!base) return name
  return `${base.replace(/\/+$/, '')}/${name.replace(/^\/+/, '')}`
}

function parentRelPath(rel: string): string {
  const norm = normalizeRelPath(rel)
  if (!norm) return ''
  const parts = norm.split('/')
  parts.pop()
  return parts.join('/')
}

function coerceInitialRelPath(value: string | undefined, rootPath: string): string {
  if (!value) return ''
  const trimmed = value.trim()
  if (!trimmed) return ''

  // If an absolute POSIX path is provided and it sits under rootPath, convert to relative.
  if (trimmed.startsWith('/')) {
    const root = rootPath.trim().replace(/\/+$/, '')
    if (trimmed === root) return ''
    if (root && trimmed.startsWith(root + '/')) {
      return normalizeRelPath(trimmed.slice(root.length + 1))
    }
    // Outside root: don't allow selecting it via picker UI; fall back to root.
    return ''
  }

  // Already relative
  return normalizeRelPath(trimmed)
}

export interface RemoteFolderPickerDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaceId: string
  remoteSsh: RemoteSshSettings
  /** Current working directory (relative to remote root) */
  value?: string
  onSelect: (relPath: string) => void
}

export function RemoteFolderPickerDialog({
  open,
  onOpenChange,
  workspaceId,
  remoteSsh,
  value,
  onSelect,
}: RemoteFolderPickerDialogProps) {
  const { t } = useI18n()
  const [currentRel, setCurrentRel] = useState<string>('')
  const [pathInput, setPathInput] = useState<string>('')
  const [filter, setFilter] = useState<string>('')
  const [entries, setEntries] = useState<RemoteFsEntry[]>([])
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const rootPath = remoteSsh.rootPath.trim().replace(/\/+$/, '')
  const currentAbs = useMemo(() => {
    if (!currentRel) return rootPath
    return `${rootPath}/${currentRel}`
  }, [rootPath, currentRel])

  useEffect(() => {
    if (!open) return
    const initial = coerceInitialRelPath(value, rootPath)
    setCurrentRel(initial)
    setPathInput(initial)
    setFilter('')
    setEntries([])
    setError(null)
  }, [open, value, rootPath])

  const load = useCallback(async () => {
    if (!window.electronAPI?.sshListDir) return
    setIsLoading(true)
    setError(null)
    try {
      const next = await window.electronAPI.sshListDir(workspaceId, currentRel)
      setEntries(next ?? [])
    } catch (e) {
      setEntries([])
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setIsLoading(false)
    }
  }, [workspaceId, currentRel])

  useEffect(() => {
    if (!open) return
    void load()
  }, [open, load])

  const filteredEntries = useMemo(() => {
    const lower = filter.trim().toLowerCase()
    const all = entries
      .filter((e) => e.name !== '.' && e.name !== '..')
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
        return a.name.localeCompare(b.name)
      })
    if (!lower) return all
    return all.filter((e) => e.name.toLowerCase().includes(lower))
  }, [entries, filter])

  const canGoUp = !!normalizeRelPath(currentRel)

  const handleGoUp = () => {
    const next = parentRelPath(currentRel)
    setCurrentRel(next)
    setPathInput(next)
  }

  const handleOpenDir = (name: string) => {
    const next = normalizeRelPath(joinRelPath(currentRel, name))
    setCurrentRel(next)
    setPathInput(next)
  }

  const handleJump = () => {
    const next = normalizeRelPath(pathInput)
    setCurrentRel(next)
    setPathInput(next)
  }

  const handleSelect = () => {
    onSelect(normalizeRelPath(currentRel))
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[720px]">
        <DialogHeader>
          <DialogTitle>{t('settings.workspace.remoteFolderPicker.title')}</DialogTitle>
          <DialogDescription>
            {t('settings.workspace.remoteFolderPicker.description', { host: remoteSsh.host, path: rootPath })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleGoUp}
              disabled={!canGoUp || isLoading}
              className="shrink-0"
            >
              <ChevronLeft className="h-4 w-4 mr-1" />
              {t('settings.workspace.remoteFolderPicker.actions.up')}
            </Button>
            <div className="flex-1 min-w-0">
              <Input
                value={pathInput}
                onChange={(e) => setPathInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    handleJump()
                  }
                }}
                placeholder={t('settings.workspace.remoteFolderPicker.pathInput.placeholder')}
              />
              <div className="text-xs text-muted-foreground mt-1 truncate">
                {t('settings.workspace.remoteFolderPicker.currentPath', { path: currentAbs })}
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void load()}
              disabled={isLoading}
              className="shrink-0"
            >
              <RefreshCw className="h-4 w-4 mr-1" />
              {t('settings.workspace.remoteFolderPicker.actions.refresh')}
            </Button>
          </div>

          <div className="flex items-center gap-2">
            <Input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={t('settings.workspace.remoteFolderPicker.filter.placeholder')}
            />
          </div>

          <div className="rounded-lg border border-border/50 overflow-hidden">
            <ScrollArea className="h-[360px]">
              <div className="p-1">
                {error && (
                  <div className="px-3 py-2 text-sm text-destructive">
                    {t('settings.workspace.remoteFolderPicker.error', { error })}
                  </div>
                )}

                {!error && filteredEntries.length === 0 && !isLoading && (
                  <div className="px-3 py-10 text-center text-sm text-muted-foreground">
                    {t('settings.workspace.remoteFolderPicker.empty')}
                  </div>
                )}

                {filteredEntries.map((entry) => {
                  const isDir = entry.type === 'directory'
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      onClick={() => isDir && handleOpenDir(entry.name)}
                      disabled={!isDir || isLoading}
                      className={cn(
                        'w-full flex items-center gap-2 rounded-[6px] px-3 py-2 text-sm text-left',
                        'hover:bg-foreground/5 disabled:opacity-60 disabled:hover:bg-transparent'
                      )}
                    >
                      {isDir ? (
                        <Folder className="h-4 w-4 text-muted-foreground shrink-0" />
                      ) : (
                        <FileIcon className="h-4 w-4 text-muted-foreground shrink-0" />
                      )}
                      <span className="truncate">{entry.name}</span>
                    </button>
                  )
                })}

                {isLoading && (
                  <div className="px-3 py-3 text-sm text-muted-foreground">
                    {t('common.loading')}
                  </div>
                )}
              </div>
            </ScrollArea>
          </div>
        </div>

        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button type="button" onClick={handleSelect} disabled={isLoading}>
            {t('settings.workspace.remoteFolderPicker.actions.select')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

