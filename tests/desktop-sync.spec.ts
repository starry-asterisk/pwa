import { expect, test } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import type { DesktopChanges, DesktopContext } from '../src/lib/desktop-client'
import type { Note } from '../src/types'
import type { runDesktopSyncFixture } from './fixtures/desktop-sync'

const bridgeOrigin = 'http://127.0.0.1:41737'
const fixtureUrl = `${bridgeOrigin}/desktop-sync-fixture`

test.use({ serviceWorkers: 'block' })

test('applies a cloud deletion during a local MCP refresh', async ({ page }) => {
  // Run the app modules in Chromium with real IndexedDB and an isolated bridge.
  const entry = fileURLToPath(new URL('./fixtures/desktop-sync.ts', import.meta.url))
  const bundle = await build({ configFile: false, logLevel: 'error', build: {
    target: 'es2022', write: false, minify: false,
    rolldownOptions: { input: entry, preserveEntrySignatures: 'strict', output: { format: 'iife', name: 'desktopSyncFixture' } },
  } })
  if (!('output' in bundle)) throw new Error('Could not build the desktop sync fixture')
  const script = bundle.output.find(chunk => chunk.type === 'chunk' && chunk.isEntry)
  if (!script || script.type !== 'chunk') throw new Error('Desktop sync fixture entry is missing')

  const nativeNotes = new Map<string, Note>()
  const nativeDeletions: string[] = []
  let desktopContext: DesktopContext | null = null
  await page.route('**/*', async route => {
    const request = route.request()
    if (request.url() === fixtureUrl) {
      await route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Desktop sync fixture</title>' })
      return
    }
    if (request.url() !== `${bridgeOrigin}/v1/state`) {
      await route.abort()
      return
    }
    if (request.method() === 'POST') {
      const changes = request.postDataJSON() as DesktopChanges
      desktopContext = changes.context ?? desktopContext
      for (const { note } of changes.upserts) nativeNotes.set(note.id, note)
      for (const { id } of changes.deletes) if (nativeNotes.delete(id)) nativeDeletions.push(id)
    }
    await route.fulfill({ json: { context: desktopContext, notes: [...nativeNotes.values()] } })
  })

  await page.goto(fixtureUrl)
  await page.addScriptTag({ content: script.code })
  const result = await page.evaluate(() => {
    const { desktopSyncFixture } = window as unknown as { desktopSyncFixture: { runDesktopSyncFixture: typeof runDesktopSyncFixture } }
    return desktopSyncFixture.runDesktopSyncFixture().catch((error: unknown) => { throw new Error(String(error)) })
  })

  expect(result).toMatchObject({ refreshed: true, removed: 1, browserNoteExists: false, tombstoneExists: true })
  expect(nativeDeletions).toEqual([result.noteId])
})
