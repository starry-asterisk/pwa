import { describe, expect, it } from 'vitest'
import { installedManifestResponse } from './installed-manifest'

const manifest = {
  id: '/pwa/',
  name: '모아',
  scope: '/pwa/',
  start_url: '/pwa/',
  display: 'standalone',
  theme_color: '#f7f8fc',
  background_color: '#f7f8fc',
  icons: [
    { src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: 'icon-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    { src: 'other-icon.png', sizes: '32x32', type: 'image/png' },
  ],
  launch_handler: { client_mode: 'focus-existing' },
  share_target: { action: '/pwa/share', method: 'POST', params: { text: 'text' } },
  file_handlers: [{ action: '/pwa/', accept: { 'application/vnd.moa.capture+zip': ['.moacapture'] } }],
}

function baseManifest() {
  return new Response(JSON.stringify(manifest), { headers: { ETag: '"static"', 'Cache-Control': 'public, max-age=86400' } })
}

describe('installed manifest requests', () => {
  it('updates the theme and opt-in icon URLs without changing the app identity or capabilities', async () => {
    const response = await installedManifestResponse(baseManifest(), { accent: 'blue', colorIcon: true, theme: 'dark' })
    expect(await response.json()).toEqual({
      ...manifest,
      theme_color: '#141720',
      background_color: '#141720',
      icons: [
        { ...manifest.icons[0], src: 'icons/accents/blue/icon-192.png' },
        { ...manifest.icons[1], src: 'icons/accents/blue/icon-512.png' },
        { ...manifest.icons[2], src: 'icons/accents/blue/icon-maskable.png' },
        manifest.icons[3],
      ],
    })
    expect(response.url).toBe('')
    expect(response.headers.get('Content-Type')).toBe('application/manifest+json; charset=utf-8')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.has('ETag')).toBe(false)
  })

  it('keeps launcher accents independent of the frame and restores default icon paths', async () => {
    const base = baseManifest()
    const blue = await installedManifestResponse(base, { accent: 'blue', colorIcon: true })
    expect(await blue.json()).toMatchObject({
      theme_color: '#f7f8fc', background_color: '#f7f8fc',
      icons: [{ src: 'icons/accents/blue/icon-192.png' }, { src: 'icons/accents/blue/icon-512.png' }, { src: 'icons/accents/blue/icon-maskable.png' }, manifest.icons[3]],
    })
    const white = await installedManifestResponse(base, { accent: 'white', colorIcon: false, theme: 'dark' })
    expect(await white.json()).toEqual({ ...manifest, theme_color: '#141720', background_color: '#141720' })
    const defaultTheme = await installedManifestResponse(base, { accent: 'purple', colorIcon: true, theme: 'light' })
    expect(await defaultTheme.json()).toEqual(manifest)
    expect(await base.json()).toEqual(manifest)
  })

  it('keeps the static default when preferences are missing or unrecognized', async () => {
    const missing = await installedManifestResponse(baseManifest())
    expect(await missing.json()).toEqual(manifest)
    const unknown = await installedManifestResponse(baseManifest(), { accent: '../unrecognized', colorIcon: true })
    expect(await unknown.json()).toEqual(manifest)
  })

  it('does not turn an unavailable or invalid base into a successful personalized manifest', async () => {
    const unavailable = new Response('Unavailable', { status: 503 })
    const invalid = new Response('Invalid JSON')
    for (const base of [unavailable, invalid]) {
      expect(await installedManifestResponse(base, { accent: 'blue', colorIcon: true })).toBe(base)
      expect(base.bodyUsed).toBe(false)
    }
  })
})
