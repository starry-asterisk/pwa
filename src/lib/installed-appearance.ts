import { getAppearance, getResolvedTheme, subscribeAppearance } from './appearance'
import { writeInstalledAppearance, type InstalledAppearance } from './installed-appearance-store'

export function getInstalledAppearancePlatform(): 'android' | 'windows' | undefined {
  if (!('serviceWorker' in navigator)) return
  const userAgent = navigator.userAgent
  if (/Android/i.test(userAgent)) return 'android'
  const chromeMajor = Number(/Chrome\/(\d+)/.exec(userAgent)?.[1])
  if (/Windows NT/.test(userAgent) && !/(?:Edg|OPR)\//.test(userAgent) && chromeMajor >= 144) return 'windows'
}

export function initializeInstalledAppearance() {
  const platform = getInstalledAppearancePlatform()
  if (!platform) return

  let requested: InstalledAppearance | undefined
  let writes = Promise.resolve()
  function persist() {
    const { accent, colorIcon } = getAppearance()
    const theme = platform === 'android' ? getResolvedTheme() : undefined
    if (requested?.accent === accent && requested.colorIcon === colorIcon && requested.theme === theme) return

    const appearance = { accent, colorIcon, theme }
    requested = appearance
    // The worker reads the same device preference when Chrome fetches the manifest.
    writes = writes.then(() => writeInstalledAppearance(appearance)).catch(() => {
      if (requested === appearance) requested = undefined
    })
  }

  persist()
  subscribeAppearance(persist)
}
