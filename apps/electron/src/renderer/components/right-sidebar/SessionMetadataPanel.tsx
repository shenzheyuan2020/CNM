/**
 * SessionMetadataPanel - Session info panel with resizable metadata and files sections
 *
 * Displays two vertically stacked sections:
 * - Top: Editable session name and notes (auto-saved)
 * - Bottom: Files in the session directory
 *
 * A horizontal resize handle allows adjusting the split between sections.
 */

import * as React from 'react'
import { useState, useEffect, useCallback, useRef } from 'react'
import { PanelHeader } from '../app-shell/PanelHeader'
import { useSession as useSessionData, useAppShellContext } from '@/context/AppShellContext'
import { Input } from '../ui/input'
import { Textarea } from '../ui/textarea'
import { HorizontalResizeHandle } from '../ui/horizontal-resize-handle'
import { SessionFilesSection } from './SessionFilesSection'
import { RemoteWorkspaceFilesSection } from './RemoteWorkspaceFilesSection'
import * as storage from '@/lib/local-storage'
import { cn } from '@/lib/utils'
import type { RemoteSshSettings } from '@/components/ui/remote-ssh-dialog'

export interface SessionMetadataPanelProps {
  sessionId?: string
  closeButton?: React.ReactNode
}

// Default and constraints for metadata section height
const DEFAULT_METADATA_HEIGHT = 250
const MIN_METADATA_HEIGHT = 120
const MIN_FILES_HEIGHT = 80

/**
 * Custom hook for debounced callback
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function useDebouncedCallback<T extends (...args: any[]) => void>(
  callback: T,
  delay: number
): T {
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const callbackRef = useRef(callback)

  // Keep callback ref up to date
  useEffect(() => {
    callbackRef.current = callback
  }, [callback])

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current)
      }
    }
  }, [])

  return useCallback(
    ((...args: Parameters<T>) => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current)
      }
      timeoutRef.current = setTimeout(() => {
        callbackRef.current(...args)
      }, delay)
    }) as T,
    [delay]
  )
}

/**
 * Panel displaying session metadata with minimal styling
 */
export function SessionMetadataPanel({ sessionId, closeButton }: SessionMetadataPanelProps) {
  const { onRenameSession } = useAppShellContext()
  const containerRef = useRef<HTMLDivElement>(null)

  // State for editable fields
  const [name, setName] = useState('')
  const [notes, setNotes] = useState('')
  const [notesLoaded, setNotesLoaded] = useState(false)

  // State for resizable panel split - height of metadata section
  const [metadataHeight, setMetadataHeight] = useState(() => {
    return storage.get(storage.KEYS.sessionInfoMetadataHeight, DEFAULT_METADATA_HEIGHT)
  })

  // Get session data
  const session = useSessionData(sessionId || '')

  // Workspace-level Remote SSH config (used for remote file preview).
  const [remoteSsh, setRemoteSsh] = useState<RemoteSshSettings | null>(null)
  const [sshRefreshKey, setSshRefreshKey] = useState(0)

  // Refresh SSH settings periodically or when triggered
  const refreshSshSettings = useCallback(async () => {
    if (!session?.workspaceId || !window.electronAPI?.getWorkspaceSettings) {
      setRemoteSsh(null)
      return
    }
    try {
      const settings = await window.electronAPI.getWorkspaceSettings(session.workspaceId)
      setRemoteSsh(settings?.remoteSsh ?? null)
    } catch {
      setRemoteSsh(null)
    }
  }, [session?.workspaceId])

  useEffect(() => {
    void refreshSshSettings()
  }, [refreshSshSettings, sshRefreshKey])

  // Listen for workspace settings changes via focus event (when user returns from settings)
  useEffect(() => {
    const handleFocus = () => {
      // Trigger refresh when window regains focus
      setSshRefreshKey(k => k + 1)
    }
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [])

  const remoteSshEnabled = !!(remoteSsh?.enabled && remoteSsh.host && remoteSsh.rootPath)
  const [filesView, setFilesView] = useState<'session' | 'remote'>('session')
  useEffect(() => {
    if (!remoteSshEnabled && filesView === 'remote') {
      setFilesView('session')
    }
  }, [remoteSshEnabled, filesView])

  // Initialize name from session
  useEffect(() => {
    setName(session?.name || '')
  }, [session?.name])

  // Load notes when session changes
  useEffect(() => {
    if (!sessionId) return

    // Load notes
    window.electronAPI.getSessionNotes(sessionId).then((content) => {
      setNotes(content)
      setNotesLoaded(true)
    })
  }, [sessionId])

  // Debounced save for name
  const debouncedSaveName = useDebouncedCallback(
    (newName: string) => {
      if (sessionId && newName.trim()) {
        onRenameSession(sessionId, newName.trim())
      }
    },
    500
  )

  // Debounced save for notes
  const debouncedSaveNotes = useDebouncedCallback(
    (content: string) => {
      if (sessionId) {
        window.electronAPI.setSessionNotes(sessionId, content)
      }
    },
    500
  )

  // Handle name change
  const handleNameChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newName = e.target.value
    setName(newName)
    debouncedSaveName(newName)
  }

  // Handle notes change
  const handleNotesChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const content = e.target.value
    setNotes(content)
    debouncedSaveNotes(content)
  }

  // Handle resize - constrain to min heights for both sections
  const handleResize = useCallback((deltaY: number) => {
    if (!containerRef.current) return

    const containerHeight = containerRef.current.clientHeight
    // Account for header (50px) when calculating available space
    const availableHeight = containerHeight - 50

    setMetadataHeight((prev) => {
      const newHeight = prev + deltaY
      // Ensure both sections have minimum heights
      const maxMetadataHeight = availableHeight - MIN_FILES_HEIGHT
      return Math.max(MIN_METADATA_HEIGHT, Math.min(maxMetadataHeight, newHeight))
    })
  }, [])

  // Save height to localStorage when resize ends
  const handleResizeEnd = useCallback(() => {
    storage.set(storage.KEYS.sessionInfoMetadataHeight, metadataHeight)
  }, [metadataHeight])

  // Early return if no sessionId
  if (!sessionId) {
    return (
      <div className="h-full flex flex-col">
        <PanelHeader title="Chat Info" actions={closeButton} />
        <div className="flex-1 flex items-center justify-center text-muted-foreground p-4">
          <p className="text-sm text-center">No session selected</p>
        </div>
      </div>
    )
  }

  if (!session) {
    return (
      <div className="h-full flex flex-col">
        <PanelHeader title="Chat Info" actions={closeButton} />
        <div className="flex-1 flex items-center justify-center text-muted-foreground p-4">
          <p className="text-sm text-center">Loading session...</p>
        </div>
      </div>
    )
  }

  return (
    <div ref={containerRef} className="h-full flex flex-col">
      <PanelHeader title="Chat Info" actions={closeButton} />

      {/* Metadata section (Name + Notes) - fixed height based on state */}
      <div
        className="shrink-0 overflow-auto p-4 space-y-5"
        style={{ height: metadataHeight }}
      >
        {/* Name */}
        <div>
          <label className="text-xs font-medium text-muted-foreground block mb-1.5 select-none">
            Name
          </label>
          <div className="rounded-lg bg-foreground-2 has-[:focus]:bg-background shadow-minimal transition-colors">
            <Input
              value={name}
              onChange={handleNameChange}
              placeholder="Untitled"
              className="h-9 py-2 text-sm border-0 shadow-none bg-transparent focus-visible:ring-0"
            />
          </div>
        </div>

        {/* Notes */}
        <div>
          <label className="text-xs font-medium text-muted-foreground block mb-1.5 select-none">
            Notes
          </label>
          <div className="rounded-lg bg-foreground-2 has-[:focus]:bg-background shadow-minimal transition-colors">
            <Textarea
              value={notes}
              onChange={handleNotesChange}
              placeholder={notesLoaded ? 'Add notes...' : 'Loading...'}
              disabled={!notesLoaded}
              spellCheck={false}
              className="text-sm min-h-[80px] py-2 resize-y border-0 shadow-none bg-transparent focus-visible:ring-0 placeholder:select-none"
            />
          </div>
        </div>
      </div>

      {/* Horizontal resize handle */}
      <HorizontalResizeHandle
        onResize={handleResize}
        onResizeEnd={handleResizeEnd}
      />

      {/* Files section - takes remaining space */}
      <div className="flex-1 min-h-0 overflow-hidden">
        {remoteSshEnabled && session?.workspaceId && remoteSsh ? (
          <div className="h-full flex flex-col min-h-0">
            <div className="flex items-center justify-between px-4 pt-4 pb-2 shrink-0 select-none">
              <span className="text-xs font-medium text-muted-foreground">Files</span>
              <div className="flex items-center gap-1 rounded-[8px] bg-foreground/5 p-1">
                <button
                  type="button"
                  onClick={() => setFilesView('session')}
                  className={cn(
                    'px-2 py-1 text-xs rounded-[6px] transition-colors',
                    filesView === 'session' ? 'bg-background shadow-minimal' : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  Session
                </button>
                <button
                  type="button"
                  onClick={() => setFilesView('remote')}
                  className={cn(
                    'px-2 py-1 text-xs rounded-[6px] transition-colors',
                    filesView === 'remote' ? 'bg-background shadow-minimal' : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  Remote
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-hidden">
              {filesView === 'remote' ? (
                <RemoteWorkspaceFilesSection
                  workspaceId={session.workspaceId}
                  remoteSsh={remoteSsh}
                  workingDirectory={session.workingDirectory}
                  showHeader={false}
                />
              ) : (
                <SessionFilesSection sessionId={sessionId} showHeader={false} />
              )}
            </div>
          </div>
        ) : (
          <SessionFilesSection sessionId={sessionId} />
        )}
      </div>
    </div>
  )
}
