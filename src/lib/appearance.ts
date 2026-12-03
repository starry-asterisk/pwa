import { accentColors, defaultAccentId, type AccentId } from './accent-colors'
import { themeBackgrounds, type ResolvedTheme } from './theme-colors'

export { accentColors } from './accent-colors'

export const themeModes = [
  { id: 'system', label: '시스템 설정' },
  { id: 'light', label: '라이트' },
  { id: 'dark', label: '다크' },
] as const

interface Appearance {
  mode: typeof themeModes[number]['id']
  accent: AccentId
  colorIcon: boolean
}

const storageKey = 'moa-appearance'
const defaults: Appearance = { mode: 'system', accent: defaultAccentId, colorIcon: false }
const subscribers = new Set<() => void>()
let systemTheme: MediaQueryList | undefined
let mobileStandalone: MediaQueryList | undefined

function storedAppearance(): Appearance {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as Partial<Appearance> | null
    return {
      mode: themeModes.find(option => option.id === saved?.mode)?.id ?? defaults.mode,
      accent: accentColors.find(option => option.id === saved?.accent)?.id ?? defaults.accent,
      colorIcon: saved?.colorIcon === true,
    }
  } catch {
    return defaults
  }
}

let appearance = storedAppearance()

export function getResolvedTheme(): ResolvedTheme {
  return appearance.mode === 'system' ? (systemTheme?.matches ? 'dark' : 'light') : appearance.mode
}

function applyAppearance() {
  const theme = getResolvedTheme()
  const accent = accentColors.find(option => option.id === appearance.accent) ?? accentColors[0]
  const root = document.documentElement
  root.dataset.moaTheme = theme
  root.dataset.moaAccent = accent.id
  const mobileApp = mobileStandalone?.matches || (navigator as Navigator & { standalone?: boolean }).standalone === true
  root.toggleAttribute('data-moa-mobile-standalone', mobileApp)
  root.style.removeProperty('color-scheme')
  root.style.setProperty('--accent', accent.color)
  const isMobile = mobileApp || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
  const themeOverride = document.querySelector<HTMLMetaElement>('[data-moa-theme-color]')
  if (themeOverride) {
    themeOverride.content = isMobile ? themeBackgrounds[theme] : theme === 'light' ? accent.color : '#1c202b'
    if (isMobile && appearance.mode === 'system') themeOverride.media = 'not all'
    else themeOverride.removeAttribute('media')
  }
}

function notifyAppearance() {
  applyAppearance()
  for (const listener of subscribers) listener()
}

export function initializeAppearance() {
  systemTheme = window.matchMedia?.('(prefers-color-scheme: dark)')
  mobileStandalone = window.matchMedia?.('(display-mode: standalone) and (pointer: coarse)')
  applyAppearance()
  systemTheme?.addEventListener('change', notifyAppearance)
  mobileStandalone?.addEventListener('change', applyAppearance)
  window.addEventListener('storage', event => {
    if (event.key !== storageKey && event.key !== null) return
    appearance = storedAppearance()
    notifyAppearance()
  })
}

export function getAppearance() { return appearance }

export function subscribeAppearance(listener: () => void) {
  subscribers.add(listener)
  return () => { subscribers.delete(listener) }
}

export function setAppearance(update: Partial<Appearance>) {
  appearance = { ...appearance, ...update }
  try { localStorage.setItem(storageKey, JSON.stringify(appearance)) }
  catch { /* Keep the current appearance in memory if storage is unavailable. */ }
  notifyAppearance()
}
