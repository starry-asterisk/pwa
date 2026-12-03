import { execFileSync } from 'node:child_process'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { themeBackgrounds } from './src/lib/theme-colors.ts'

function buildRevision(): string {
  const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i
  const githubSha = process.env.GITHUB_SHA
  if (githubSha && shaPattern.test(githubSha)) return githubSha.slice(0, 8)
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: new URL('.', import.meta.url), encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return shaPattern.test(head) ? head.slice(0, 8) : ''
  } catch { return '' }
}

const base = process.env.VITE_BASE_PATH || '/pwa/'
export default defineConfig({
  base,
  define: { 'import.meta.env.VITE_PWA_REVISION': JSON.stringify(buildRevision()) },
  plugins: [react(), VitePWA({
    strategies: 'injectManifest', srcDir: 'src', filename: 'sw.ts',
    registerType: 'prompt', injectRegister: null,
    includeAssets: ['favicon.svg', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png'],
    injectManifest: { globPatterns: ['**/*.{js,css,html,svg,png,wasm,woff2}'], maximumFileSizeToCacheInBytes: 5_000_000 },
    manifest: {
      id: base, name: '모아 · 나의 작은 기록함', short_name: '모아',
      description: '메모와 이미지를 담아 두고, 내 기기에서 이어 쓰는 개인 기록함',
      lang: 'ko', start_url: base, scope: base,
      display: 'standalone', background_color: themeBackgrounds.light, theme_color: themeBackgrounds.light,
      launch_handler: { client_mode: 'focus-existing' },
      icons: [
        { src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: 'icon-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
      share_target: { action: `${base}share`, method: 'POST', enctype: 'multipart/form-data',
        params: { title: 'title', text: 'text', url: 'url', files: [{ name: 'images', accept: ['image/png', 'image/jpeg', 'image/webp', '.png', '.jpg', '.jpeg', '.webp'] }] } },
      file_handlers: [{ action: base, accept: { 'application/vnd.moa.capture+zip': ['.moacapture'] } }],
    },
  })],
  optimizeDeps: { exclude: ['@jsquash/webp'] },
  build: { target: 'es2022' },
})
