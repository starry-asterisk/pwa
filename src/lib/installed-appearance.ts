import { getAppearance, subscribeAppearance } from './appearance'
import { writeInstalledAppearance, type InstalledAppearance } from './installed-appearance-store'

export function initializeInstalledAppearance() {
  if (!/Android/i.test(navigator.userAgent) || !('serviceWorker' in navigator)) return

  let requested: InstalledAppearance | undefined
  let writes = Promise.resolve()
  function persist() {
    const { accent, colorIcon } = getAppearance()
    if (requested?.accent === accent && requested.colorIcon === colorIcon) return

    const appearance = { accent, colorIcon }
    requested = appearance
    // The worker reads the same device preference when Chrome fetches the manifest.
    writes = writes.then(() => writeInstalledAppearance(appearance)).catch(() => {
      if (requested === appearance) requested = undefined
    })
  }

  persist()
  subscribeAppearance(persist)
}
