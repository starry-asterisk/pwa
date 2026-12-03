import { accentColors, type AccentId } from './accent-colors'
import { getSetting, setSetting } from './db'

export interface InstalledAppearance {
  accent: AccentId
  colorIcon: boolean
}

const key = 'android-installed-appearance'

export async function readInstalledAppearance(): Promise<InstalledAppearance | undefined> {
  const value = await getSetting<Partial<InstalledAppearance> | null>(key, null)
  const accent = accentColors.find(color => color.id === value?.accent)?.id
  if (!accent) return undefined
  return { accent, colorIcon: value?.colorIcon === true }
}

export function writeInstalledAppearance(appearance: InstalledAppearance): Promise<void> {
  return setSetting(key, appearance)
}
