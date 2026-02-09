import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { UiLanguageSetting } from '../../shared/types'
import { messages, type SupportedLocale } from '@/i18n/messages'

type Values = Record<string, string | number | boolean | null | undefined>

export interface I18nContextValue {
  /** Stored language setting (system/en/zh-CN) */
  languageSetting: UiLanguageSetting
  /** Resolved runtime locale (currently en or zh-CN) */
  locale: SupportedLocale
  /** Translate a message key */
  t: (key: string, values?: Values) => string
  /** Persist language setting */
  setLanguageSetting: (setting: UiLanguageSetting) => Promise<void>
}

const I18nContext = createContext<I18nContextValue | null>(null)

function resolveLocale(setting: UiLanguageSetting): SupportedLocale {
  if (setting === 'en') return 'en'
  if (setting === 'zh-CN') return 'zh-CN'

  const lang = (navigator.languages?.[0] ?? navigator.language ?? '').toLowerCase()
  if (lang.startsWith('zh')) return 'zh-CN'
  return 'en'
}

function interpolate(template: string, values?: Values): string {
  if (!values) return template
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => {
    const value = values[key]
    if (value === undefined || value === null) return ''
    return String(value)
  })
}

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [languageSetting, setLanguageSettingState] = useState<UiLanguageSetting>('system')
  const locale = useMemo(() => resolveLocale(languageSetting), [languageSetting])

  // User override file loaded from ~/.craft-agent/locales/{locale}.json
  const [overrides, setOverrides] = useState<Record<string, string> | null>(null)

  // Load stored UI language on mount
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      if (!window.electronAPI?.getUiLanguage) return
      try {
        const setting = await window.electronAPI.getUiLanguage()
        if (!cancelled) setLanguageSettingState(setting)
      } catch {
        // ignore
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [])

  // Cross-window sync
  useEffect(() => {
    if (!window.electronAPI?.onUiLanguageChanged) return
    return window.electronAPI.onUiLanguageChanged((setting) => {
      setLanguageSettingState(setting)
    })
  }, [])

  // Keep <html lang="..."> in sync for accessibility
  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  // Load user override file for the active locale (optional)
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      if (!window.electronAPI?.getHomeDir || !window.electronAPI?.readFile) {
        setOverrides(null)
        return
      }

      try {
        const homeDir = await window.electronAPI.getHomeDir()
        const filePath = `${homeDir}/.craft-agent/locales/${locale}.json`
        const raw = await window.electronAPI.readFile(filePath)
        const parsed = JSON.parse(raw) as unknown

        if (cancelled) return
        if (!parsed || typeof parsed !== 'object') {
          setOverrides(null)
          return
        }

        const next: Record<string, string> = {}
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === 'string') next[key] = value
        }
        setOverrides(Object.keys(next).length > 0 ? next : null)
      } catch {
        if (!cancelled) setOverrides(null)
      }
    }

    load()
    return () => {
      cancelled = true
    }
  }, [locale])

  const setLanguageSetting = useCallback(async (setting: UiLanguageSetting) => {
    setLanguageSettingState(setting)
    try {
      await window.electronAPI?.setUiLanguage?.(setting)
    } catch (error) {
      console.warn('[i18n] Failed to persist UI language:', error)
    }
  }, [])

  const t = useCallback((key: string, values?: Values) => {
    const base = messages[locale]?.[key] ?? messages.en[key] ?? key
    const message = overrides?.[key] ?? base
    return interpolate(message, values)
  }, [locale, overrides])

  const value = useMemo<I18nContextValue>(() => ({
    languageSetting,
    locale,
    t,
    setLanguageSetting,
  }), [languageSetting, locale, t, setLanguageSetting])

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext)
  if (!ctx) {
    throw new Error('useI18n must be used within an I18nProvider')
  }
  return ctx
}

