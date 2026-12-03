import { accentColors, type AccentId } from './accent-colors'
import { getSetting, setSetting } from './db'
import type { ResolvedTheme } from './theme-colors'

export interface InstalledAppearance {
  accent: AccentId
  colorIcon: boolean
  theme?: ResolvedTheme
}

// Preserve the key used by existing Android installs.
const key = 'android-installed-appearance'

export async function readInstalledAppearance(): Promise<InstalledAppearance | undefined> {
  const value = await getSetting<Partial<InstalledAppearance> | null>(key, null)
  const accent = accentColors.find(color => color.id === value?.accent)?.id
  if (!accent) return undefined
  const theme = value?.theme === 'light' || value?.theme === 'dark' ? value.theme : undefined
  return { accent, colorIcon: value?.colorIcon === true, theme }
}

export function writeInstalledAppearance(appearance: InstalledAppearance): Promise<void> {
  return setSetting(key, appearance)
}
