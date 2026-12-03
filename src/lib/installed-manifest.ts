import { accentColors, defaultAccentId } from './accent-colors'
import { themeBackgrounds } from './theme-colors'

interface InstalledManifestPreference {
  accent: unknown
  colorIcon: unknown
  theme?: unknown
}

const moaIcons = new Set(['icon-192.png', 'icon-512.png', 'icon-maskable.png'])

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export async function installedManifestResponse(base: Response, appearance?: InstalledManifestPreference): Promise<Response> {
  if (!base.ok) return base
  const manifest: unknown = await base.clone().json().catch(() => null)
  if (!isObject(manifest)) return base

  // Keep the static manifest's application ID, URLs and capabilities intact.
  const accent = accentColors.find(color => color.id === appearance?.accent)
  const theme = appearance?.theme
  if (theme === 'light' || theme === 'dark') {
    manifest.theme_color = themeBackgrounds[theme]
    manifest.background_color = themeBackgrounds[theme]
  }
  if (accent) {
    if (appearance?.colorIcon === true && accent.id !== defaultAccentId && Array.isArray(manifest.icons)) {
      manifest.icons = manifest.icons.map((icon: unknown) => {
        if (!isObject(icon) || typeof icon.src !== 'string' || !moaIcons.has(icon.src)) return icon
        return { ...icon, src: `icons/accents/${accent.id}/${icon.src}` }
      })
    }
  }

  // A fresh response uses the original request URL and carries no cached or
  // revisioned response URL, validators, or old length from the base manifest.
  return new Response(JSON.stringify(manifest), { headers: {
    'Content-Type': 'application/manifest+json; charset=utf-8',
    'Cache-Control': 'no-store',
  } })
}
