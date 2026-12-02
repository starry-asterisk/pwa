export const themeModes = [
  { id: 'system', label: '시스템 설정' },
  { id: 'light', label: '라이트' },
  { id: 'dark', label: '다크' },
] as const

export const accentColors = [
  { id: 'purple', label: '보라', color: '#7161e8' },
  { id: 'blue', label: '파랑', color: '#3168b7' },
  { id: 'teal', label: '청록', color: '#16726f' },
  { id: 'green', label: '초록', color: '#3f733f' },
  { id: 'rose', label: '장미', color: '#a74767' },
] as const

interface Appearance {
  mode: typeof themeModes[number]['id']
  accent: typeof accentColors[number]['id']
}

const storageKey = 'moa-appearance'
const defaults: Appearance = { mode: 'system', accent: 'purple' }
const subscribers = new Set<() => void>()
let systemTheme: MediaQueryList | undefined

function storedAppearance(): Appearance {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as Partial<Appearance> | null
    return {
      mode: themeModes.find(option => option.id === saved?.mode)?.id ?? defaults.mode,
      accent: accentColors.find(option => option.id === saved?.accent)?.id ?? defaults.accent,
    }
  } catch {
    return defaults
  }
}

let appearance = storedAppearance()

function applyAppearance() {
  const theme = appearance.mode === 'system' ? (systemTheme?.matches ? 'dark' : 'light') : appearance.mode
  const accent = accentColors.find(option => option.id === appearance.accent) ?? accentColors[0]
  const root = document.documentElement
  root.dataset.moaTheme = theme
  root.dataset.moaAccent = accent.id
  root.style.removeProperty('color-scheme')
  root.style.setProperty('--accent', accent.color)
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#1c202b' : accent.color)
}

function notifyAppearance() {
  applyAppearance()
  for (const listener of subscribers) listener()
}

export function initializeAppearance() {
  systemTheme = window.matchMedia?.('(prefers-color-scheme: dark)')
  applyAppearance()
  systemTheme?.addEventListener('change', applyAppearance)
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
