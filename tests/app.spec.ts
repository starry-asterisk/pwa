import { expect, test, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const assetsDirectory = fileURLToPath(new URL('../.cache/test-assets/', import.meta.url))

async function startNote(page: Page, title: string, body: string, tags = '') {
  await page.locator('.heading-new').click()
  const editor = page.getByRole('dialog', { name: '메모 편집', exact: true })
  await editor.getByRole('textbox', { name: '메모 제목', exact: true }).fill(title)
  await editor.getByRole('textbox', { name: '메모 내용', exact: true }).fill(body)
  if (tags) await editor.getByRole('textbox', { name: '태그', exact: true }).fill(tags)
  return editor
}

async function finishNote(page: Page) {
  const editor = page.getByRole('dialog', { name: /^메모 (읽기|편집)$/ })
  await editor.getByRole('button', { name: '완료', exact: true }).click()
  await expect(editor).toHaveCount(0)
}

async function snapshot(page: Page) {
  return page.evaluate(() => new Promise<{
    notes: Array<{ id: string; title: string; body: string; tags: string[]; cloudOwnerId: string | null }>
    images: Array<{ mime: string; blobType: string; size: number; width: number; height: number }>
  }>((resolve, reject) => {
    const request = indexedDB.open('moa-notes')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const database = request.result
      const transaction = database.transaction(['notes', 'images'], 'readonly')
      const noteRequest = transaction.objectStore('notes').getAll()
      const imageRequest = transaction.objectStore('images').getAll()
      transaction.onerror = () => { database.close(); reject(transaction.error) }
      transaction.oncomplete = () => {
        resolve({ notes: noteRequest.result.map(note => ({ id: note.id, title: note.title, body: note.body, tags: note.tags, cloudOwnerId: note.cloudOwnerId })),
          images: imageRequest.result.map(image => ({ mime: image.mime, blobType: image.blob.type, size: image.blob.size, width: image.width, height: image.height })) })
        database.close()
      }
    }
  }))
}

async function createPngFixture(page: Page) {
  const fixture = await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 160; canvas.height = 96
    const context = canvas.getContext('2d')!
    context.fillStyle = '#ffffff'; context.fillRect(0, 0, 110, 96)
    context.fillStyle = '#141424'; context.font = '16px sans-serif'; context.fillText('Memo 123', 5, 24)
    context.fillStyle = '#7361e8'; context.fillRect(8, 40, 60, 22)
    context.fillStyle = 'rgba(255, 0, 0, 0.5)'; context.fillRect(120, 12, 24, 24)
    context.fillStyle = 'rgba(0, 0, 255, 0.5)'; context.fillRect(120, 55, 24, 24)
    const png = canvas.toDataURL('image/png')
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', pixels))]
      .map(byte => byte.toString(16).padStart(2, '0')).join('')
    return { png, hash }
  })
  await mkdir(assetsDirectory, { recursive: true })
  const path = join(assetsDirectory, 'roundtrip.png')
  await writeFile(path, Buffer.from(fixture.png.split(',')[1], 'base64'))
  return { path, hash: fixture.hash }
}

async function pngFingerprint(page: Page, bytes: Buffer) {
  return page.evaluate(async base64 => {
    const source = Uint8Array.from(atob(base64), character => character.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([source], { type: 'image/png' }))
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width; canvas.height = bitmap.height
    const context = canvas.getContext('2d')!
    context.drawImage(bitmap, 0, 0)
    bitmap.close()
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', pixels))]
      .map(byte => byte.toString(16).padStart(2, '0')).join('')
    return { hash, width: canvas.width, height: canvas.height }
  }, bytes.toString('base64'))
}

async function expectNoHorizontalOverflow(page: Page, selector = 'html') {
  await expect.poll(() => page.locator(selector).evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
}

test.beforeEach(async ({ page }) => {
  // Browser tests remain local even when this build has a real cloud project configured.
  await page.route(/^https?:\/\//, route => new URL(route.request().url()).origin === 'http://127.0.0.1:4173' ? route.continue() : route.abort())
  await page.goto('./')
  await expect(page.getByRole('heading', { level: 1, name: /모든 메모/ })).toBeVisible()
})

test('saves title, body and tags across reload, searches, pins, and restores a trashed note', async ({ page }) => {
  const title = '디바이스를 이어 쓰는 기록'
  await startNote(page, title, '검색으로 찾을 유일한 본문입니다.', '일상, 디자인')
  await finishNote(page)
  const card = page.getByRole('button', { name: `${title} 메모 열기`, exact: true })
  await expect(card).toBeVisible()
  await page.reload()
  await card.click()
  const reader = page.getByRole('dialog', { name: '메모 읽기', exact: true })
  await reader.getByRole('button', { name: '편집', exact: true }).click()
  const editor = page.getByRole('dialog', { name: '메모 편집', exact: true })
  await expect(editor.getByRole('textbox', { name: '메모 제목', exact: true })).toHaveValue(title)
  await expect(editor.getByRole('textbox', { name: '메모 내용', exact: true })).toHaveValue('검색으로 찾을 유일한 본문입니다.')
  await expect(editor.getByRole('textbox', { name: '태그', exact: true })).toHaveValue('일상, 디자인')
  await finishNote(page)
  const search = page.getByRole('searchbox', { name: '메모 검색' })
  await search.fill('유일한 본문')
  await expect(card).toBeVisible()
  await search.fill('여기에는 없는 단어')
  await expect(card).toHaveCount(0)
  await search.fill('디자인')
  await expect(card).toBeVisible()
  await search.clear()
  await card.getByRole('button', { name: '메모 고정', exact: true }).click()
  await page.getByRole('navigation', { name: '메모 분류' }).getByRole('button', { name: /고정한 메모/ }).click()
  await expect(card).toBeVisible()
  await card.click()
  await reader.getByRole('button', { name: '휴지통으로 이동', exact: true }).click()
  await expect(reader).toHaveCount(0)
  await expect(card).toHaveCount(0)
  await page.getByRole('navigation', { name: '메모 분류' }).getByRole('button', { name: /휴지통/ }).click()
  await card.click()
  await reader.getByRole('button', { name: '메모 복원', exact: true }).click()
  await page.getByRole('navigation', { name: '메모 분류' }).getByRole('button', { name: /모든 메모/ }).click()
  await expect(card).toBeVisible()
  expect((await snapshot(page)).notes).toHaveLength(1)
})

test('opens an existing mobile note from its card or notification without focusing a keyboard input', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('.mobile-fab').click()
  const editor = page.getByRole('dialog', { name: '메모 편집', exact: true })
  const titleInput = editor.getByRole('textbox', { name: '메모 제목', exact: true })
  const title = '읽기 모드를 확인할 메모'
  await expect(titleInput).toBeFocused()
  await titleInput.fill(title)
  await editor.getByRole('textbox', { name: '메모 내용', exact: true }).fill('## 읽을 내용\n\n**굵은 문장**을 확인합니다.')
  await finishNote(page)

  const reader = page.getByRole('dialog', { name: '메모 읽기', exact: true })
  async function expectReadingMode() {
    await expect(reader.getByRole('heading', { name: title, exact: true })).toBeVisible()
    await expect(reader.getByRole('heading', { name: '읽을 내용', exact: true })).toBeVisible()
    await expect(reader.getByRole('textbox')).toHaveCount(0)
    await expect(reader.getByRole('button', { name: '메모 화면 최대화', exact: true })).toBeHidden()
    await expect(page.locator('input:focus, textarea:focus, [contenteditable="true"]:focus')).toHaveCount(0)
  }
  await page.getByRole('button', { name: `${title} 메모 열기`, exact: true }).click()
  await expectReadingMode()
  await reader.getByRole('button', { name: '편집', exact: true }).click()
  await expect(titleInput).toHaveValue(title)
  await finishNote(page)

  const [note] = (await snapshot(page)).notes
  await page.evaluate(noteId => {
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'OPEN_NOTE', noteId } }))
  }, note.id)
  await expectReadingMode()
})

test('navigates the original filtered note order and returns to the same scrolled list', async ({ page, context }) => {
  const titles = ['탐색 01', '탐색 02', '탐색 03', '탐색 04', '탐색 05', '탐색 06']
  const longBody = Array.from({ length: 40 }, (_, index) => `긴 메모의 문단 ${index + 1}입니다.`).join('\n\n')
  async function addPinnedNote(targetPage: Page, title: string, body: string) {
    const editor = await startNote(targetPage, title, body)
    await editor.getByRole('button', { name: '메모 고정', exact: true }).click()
    await expect(editor.getByRole('button', { name: '고정 해제', exact: true })).toBeVisible()
    await finishNote(targetPage)
  }
  for (const [index, title] of titles.entries()) {
    await addPinnedNote(page, title, index === 2 || index === 3 ? longBody : `${title}의 본문입니다.`)
  }
  await addPinnedNote(page, '별도의 고정 메모', '검색 결과에 나오지 않습니다.')
  await startNote(page, '탐색 035 미고정 메모', '고정한 메모 목록에 나오지 않습니다.')
  await finishNote(page)

  const filter = page.getByRole('navigation', { name: '메모 분류' }).getByRole('button', { name: /고정한 메모/ })
  const search = page.getByRole('searchbox', { name: '메모 검색' })
  const sort = page.getByRole('combobox', { name: '메모 정렬' })
  await filter.click()
  await search.fill('탐색')
  await sort.selectOption('title')
  await page.getByRole('button', { name: '목록으로 보기' }).click()
  const listTitles = page.locator('.note-card h2')
  await expect(listTitles).toHaveText(titles)

  await page.setViewportSize({ width: 1365, height: 620 })
  const card = page.getByRole('button', { name: `${titles[2]} 메모 열기`, exact: true })
  await card.evaluate(element => {
    element.scrollIntoView({ block: 'center', behavior: 'instant' })
    // Playwright can scroll again to reach an actionable position before dispatching the click.
    element.addEventListener('click', () => {
      document.documentElement.dataset.testListScroll = String(window.scrollY)
    }, { capture: true, once: true })
  })
  await card.click()
  const listScroll = await page.evaluate(() => Number(document.documentElement.dataset.testListScroll))
  expect(listScroll).toBeGreaterThan(0)

  const reader = page.getByRole('dialog', { name: '메모 읽기', exact: true })
  const heading = (title: string) => reader.getByRole('heading', { name: title, exact: true })
  const previous = (title?: string) => reader.getByRole('button', { name: title ? `이전 메모: ${title}` : '이전 메모', exact: true })
  const next = (title?: string) => reader.getByRole('button', { name: title ? `다음 메모: ${title}` : '다음 메모', exact: true })
  await expect(heading(titles[2])).toBeVisible()
  await expect(previous(titles[1])).toBeEnabled()
  await expect(next(titles[3])).toBeEnabled()

  const anotherTab = await context.newPage()
  try {
    await anotherTab.route(/^https?:\/\//, route => new URL(route.request().url()).origin === 'http://127.0.0.1:4173' ? route.continue() : route.abort())
    await anotherTab.goto(page.url())
    const inserted = '탐색 03 다음에 추가한 메모'
    await addPinnedNote(anotherTab, inserted, '열어 둔 탐색 순서를 바꾸지 않습니다.')
    await expect(listTitles).toHaveText([...titles.slice(0, 3), inserted, ...titles.slice(3)])
    await expect(next(titles[3])).toBeEnabled()
  } finally {
    await anotherTab.close()
  }

  await reader.getByRole('button', { name: '편집', exact: true }).click()
  const editor = page.getByRole('dialog', { name: '메모 편집', exact: true })
  await expect(editor.getByRole('button', { name: /^(이전|다음) 메모/ })).toHaveCount(0)
  await editor.getByRole('button', { name: '미리보기', exact: true }).click()

  const content = reader.locator('.editor-scroll')
  await content.evaluate(element => { element.scrollTop = element.scrollHeight })
  await expect.poll(() => content.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
  await next(titles[3]).click()
  await expect(heading(titles[3])).toBeVisible()
  await expect(reader).toHaveCount(1)
  await expect.poll(() => content.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0)
  await expect.poll(() => content.evaluate(element => element.scrollTop)).toBe(0)

  for (const title of titles.slice(4)) {
    await next(title).click()
    await expect(heading(title)).toBeVisible()
  }
  await expect(next()).toBeDisabled()
  for (const title of titles.slice(0, -1).reverse()) {
    await previous(title).click()
    await expect(heading(title)).toBeVisible()
  }
  await expect(previous()).toBeDisabled()

  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }))
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0)
  await page.goBack({ waitUntil: 'commit' })
  await expect(reader).toHaveCount(0)
  await expect(search).toHaveValue('탐색')
  await expect(sort).toHaveValue('title')
  await expect(page.getByRole('heading', { level: 1, name: /고정한 메모/ })).toBeVisible()
  await expect.poll(() => page.evaluate(y => Math.abs(window.scrollY - y), listScroll)).toBeLessThanOrEqual(1)
})

test('maximizes and restores a desktop note without changing its mode or draft', async ({ page }) => {
  const title = '화면 크기를 바꿀 메모'
  const draft = '확대와 복원 중 유지할 내용'
  const editor = await startNote(page, title, draft)
  const body = editor.getByRole('textbox', { name: '메모 내용', exact: true })
  const viewport = page.viewportSize()!
  const fullBounds = { x: 0, y: 0, ...viewport }
  const originalBounds = (await editor.boundingBox())!
  expect(originalBounds.width).toBeLessThan(viewport.width)
  expect(originalBounds.height).toBeLessThan(viewport.height)

  await editor.getByRole('button', { name: '메모 화면 최대화', exact: true }).click()
  await expect.poll(() => editor.boundingBox()).toEqual(fullBounds)
  await expect(body).toHaveValue(draft)
  await editor.getByRole('button', { name: '메모 화면 원래 크기로', exact: true }).click()
  await expect.poll(() => editor.boundingBox()).toEqual(originalBounds)
  await expect(body).toHaveValue(draft)
  await finishNote(page)

  await page.getByRole('button', { name: `${title} 메모 열기`, exact: true }).click()
  const reader = page.getByRole('dialog', { name: '메모 읽기', exact: true })
  await reader.getByRole('button', { name: '메모 화면 최대화', exact: true }).click()
  await expect.poll(() => reader.boundingBox()).toEqual(fullBounds)
  await expect(reader.getByText(draft, { exact: true })).toBeVisible()
  await reader.getByRole('button', { name: '메모 화면 원래 크기로', exact: true }).click()
  await expect.poll(() => reader.boundingBox()).toEqual(originalBounds)
})

test('opens the exact tag filter from a note reader and preserves the latest draft', async ({ page }) => {
  const title = '태그를 눌러 볼 메모'
  const related = '같은 태그의 다른 메모'
  const unrelated = '이름이 비슷한 다른 태그'
  await startNote(page, title, '태그가 달린 본문입니다.', '업무, 일상')
  await finishNote(page)
  await startNote(page, related, '기존 검색어에는 포함되지 않습니다.', '업무')
  await finishNote(page)
  await startNote(page, unrelated, '정확히 같은 태그만 표시합니다.', '업무기록')
  await finishNote(page)

  const search = page.getByRole('searchbox', { name: '메모 검색', exact: true })
  await search.fill(title)
  await page.getByRole('button', { name: `${title} 메모 열기`, exact: true }).click()
  const reader = page.getByRole('dialog', { name: '메모 읽기', exact: true })
  await reader.getByRole('button', { name: '편집', exact: true }).click()
  const editor = page.getByRole('dialog', { name: '메모 편집', exact: true })
  const draft = '태그를 보기 직전에 수정한 본문입니다.'
  await editor.getByRole('textbox', { name: '메모 내용', exact: true }).fill(draft)
  await editor.getByRole('button', { name: '미리보기', exact: true }).click()
  await reader.getByRole('button', { name: '#업무', exact: true }).press('Enter')

  await expect(reader).toHaveCount(0)
  await expect(search).toHaveValue('')
  await expect(page.getByRole('heading', { level: 1, name: /^#업무/ })).toBeVisible()
  await expect(page.getByRole('button', { name: `${related} 메모 열기`, exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: `${unrelated} 메모 열기`, exact: true })).toHaveCount(0)
  expect((await snapshot(page)).notes.find(note => note.title === title)?.body).toBe(draft)
})

test('shows the current version and remembers the chosen desktop note opening size', async ({ page }) => {
  const title = '기본 열기 크기 확인 메모'
  await startNote(page, title, '설정에 저장한 크기로 다시 엽니다.')
  await finishNote(page)

  const settings = page.getByRole('dialog', { name: '설정', exact: true })
  const openSettings = page.getByRole('button', { name: '설정 열기', exact: true })
  const size = settings.getByRole('combobox', { name: '메모 열기 크기', exact: true })
  const version = settings.locator('.settings-version')
  await openSettings.click()
  await expect(version).toContainText('모아 버전')
  await expect(version).toContainText(/v\d+\.\d+\.\d+/)
  await settings.getByRole('tab', { name: '알림', exact: true }).click()
  await expect(version).toBeVisible()
  await settings.getByRole('tab', { name: '일반', exact: true }).click()
  await expect(size).toHaveValue('normal')
  await size.selectOption('maximized')
  await settings.getByRole('button', { name: '설정 닫기', exact: true }).click()
  await page.reload()

  const card = page.getByRole('button', { name: `${title} 메모 열기`, exact: true })
  const reader = page.getByRole('dialog', { name: '메모 읽기', exact: true })
  const viewport = page.viewportSize()!
  await card.click()
  await expect.poll(() => reader.boundingBox()).toEqual({ x: 0, y: 0, ...viewport })
  await reader.getByRole('button', { name: '메모 화면 원래 크기로', exact: true }).click()
  await finishNote(page)
  await card.click()
  await expect.poll(() => reader.boundingBox()).toEqual({ x: 0, y: 0, ...viewport })
  await finishNote(page)

  await openSettings.click()
  await expect(size).toHaveValue('maximized')
  await size.selectOption('normal')
  await settings.getByRole('button', { name: '설정 닫기', exact: true }).click()
  await card.click()
  await expect(reader.getByRole('button', { name: '메모 화면 최대화', exact: true })).toBeVisible()
  const normalBounds = await reader.boundingBox()
  expect(normalBounds!.width).toBeLessThan(viewport.width)
})

test('keeps the chosen theme and accent after reload and follows the system setting', async ({ page }) => {
  const root = page.locator('html')
  const themeMeta = page.locator('meta[data-moa-theme-color]')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(root).toHaveAttribute('data-moa-theme', 'dark')
  await expect(themeMeta).toHaveAttribute('content', '#1c202b')
  await expect(page.locator('html[data-moa-mobile-standalone]')).toHaveCount(0)
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(root).toHaveAttribute('data-moa-theme', 'light')
  const accent = () => root.evaluate(element => getComputedStyle(element).getPropertyValue('--accent').trim())
  const purple = await accent()

  const openSettings = page.getByRole('button', { name: '설정 열기', exact: true })
  await openSettings.click()
  const settings = page.getByRole('dialog', { name: '설정', exact: true })
  await settings.getByRole('radio', { name: '다크', exact: true }).check()
  await settings.getByRole('radio', { name: '파랑', exact: true }).check()
  await expect(root).toHaveAttribute('data-moa-theme', 'dark')
  await expect(root).toHaveAttribute('data-moa-accent', 'blue')
  await expect.poll(accent).not.toBe(purple)
  await expect(themeMeta).toHaveAttribute('content', '#1c202b')
  await settings.getByRole('button', { name: '설정 닫기', exact: true }).click()
  await page.reload()
  await expect(openSettings).toBeVisible()
  await expect(root).toHaveAttribute('data-moa-theme', 'dark')
  await expect(root).toHaveAttribute('data-moa-accent', 'blue')

  await openSettings.click()
  await settings.getByRole('radio', { name: '시스템 설정', exact: true }).check()
  await expect(root).toHaveAttribute('data-moa-theme', 'light')
  await expect(root).toHaveAttribute('data-moa-accent', 'blue')
  await expect(themeMeta).toHaveAttribute('content', await accent())
})

test('matches the installed phone frame to its theme and keeps in-app icons on the selected accent', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.addInitScript(() => {
    const original = window.matchMedia.bind(window)
    window.matchMedia = query => {
      const result = original(query)
      if (query === '(display-mode: standalone) and (pointer: coarse)') Object.defineProperty(result, 'matches', { value: true })
      return result
    }
  })
  await page.reload()

  const root = page.locator('html[data-moa-mobile-standalone]')
  const themeMeta = page.locator('meta[data-moa-theme-color]')
  const openSettings = page.getByRole('button', { name: '설정 열기', exact: true })
  const settings = page.getByRole('dialog', { name: '설정', exact: true })
  async function readFrameColors() {
    const colors = await root.evaluate(element => {
      const probe = document.createElement('span')
      document.body.append(probe)
      const resolveColor = (cssVar: string) => {
        probe.style.color = `var(${cssVar})`
        return getComputedStyle(probe).color
      }
      const bottom = getComputedStyle(element, '::after')
      const top = getComputedStyle(element, '::before')
      const result = {
        accent: getComputedStyle(element).getPropertyValue('--accent').trim(),
        bottomColor: bottom.backgroundColor,
        topColor: top.backgroundColor,
        pageColor: resolveColor('--page'),
        themeColor: getComputedStyle(element).getPropertyValue('--page').trim(),
        bottomPosition: bottom.position,
        bottomPointerEvents: bottom.pointerEvents,
        settingsColor: getComputedStyle(document.querySelector('.topbar-actions > .icon-button > svg')!).color,
        expectedSettingsColor: resolveColor('--accent-ink'),
        markColor: getComputedStyle(document.querySelector('.brand-mark > span:first-child')!).backgroundColor,
        expectedMarkColor: resolveColor('--accent-aside'),
      }
      probe.remove()
      return result
    })
    await expect(themeMeta).toHaveAttribute('content', colors.themeColor)
    expect(colors.topColor).toBe(colors.pageColor)
    expect(colors.bottomColor).toBe(colors.pageColor)
    expect(colors.bottomPosition).toBe('fixed')
    expect(colors.bottomPointerEvents).toBe('none')
    expect(colors.settingsColor).toBe(colors.expectedSettingsColor)
    expect(colors.markColor).toBe(colors.expectedMarkColor)
    return colors
  }

  await expect(root).toHaveAttribute('data-moa-theme', 'dark')
  await root.evaluate(element => {
    element.style.setProperty('--moa-system-top-inset', '24px')
    element.style.setProperty('--moa-system-bottom-inset', '34px')
  })
  await expect.poll(() => root.evaluate(element => getComputedStyle(element, '::before').height)).toBe('24px')
  await expect(page.locator('.topbar')).toHaveCSS('padding-top', '24px')
  await expect(themeMeta).toHaveAttribute('media', 'not all')
  await expect(page.locator('meta[name="theme-color"][media="(prefers-color-scheme: dark)"]')).toHaveAttribute('content', '#141720')
  await expect.poll(() => root.evaluate(element => getComputedStyle(element, '::after').height)).toBe('34px')
  const original = await readFrameColors()

  await openSettings.click()
  await expect(page.locator('.settings-backdrop')).toHaveCSS('padding-bottom', '34px')
  await settings.getByRole('radio', { name: '파랑', exact: true }).check()
  await expect(root).toHaveAttribute('data-moa-accent', 'blue')
  const dark = await readFrameColors()
  expect(dark.accent).not.toBe(original.accent)
  expect(dark.bottomColor).toBe(original.bottomColor)
  expect(dark.settingsColor).not.toBe(original.settingsColor)
  expect(dark.markColor).not.toBe(original.markColor)

  await settings.getByRole('radio', { name: '라이트', exact: true }).check()
  await expect(root).toHaveAttribute('data-moa-theme', 'light')
  const light = await readFrameColors()
  expect(light.accent).toBe(dark.accent)
  expect(light.bottomColor).not.toBe(dark.bottomColor)
  await expect(themeMeta).not.toHaveAttribute('media', 'not all')
  await page.reload()
  await expect(root).toHaveAttribute('data-moa-theme', 'light')
  await expect(root).toHaveAttribute('data-moa-accent', 'blue')
  expect((await readFrameColors()).accent).toBe(dark.accent)

  const manifestResponse = await page.request.get('./manifest.webmanifest')
  expect(manifestResponse.ok()).toBe(true)
  expect(await manifestResponse.json()).toMatchObject({
    display: 'standalone', theme_color: '#f7f8fc', background_color: '#f7f8fc',
    icons: [{ src: 'icon-192.png' }, { src: 'icon-512.png' }, { src: 'icon-maskable.png', purpose: 'maskable' }],
  })
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute('href', /apple-touch-icon\.png$/)
})

test('updates Android installation colors at the existing manifest URL and offers accent launch icons', async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { get: () => 'Mozilla/5.0 (Linux; Android 16) Chrome/153.0.0.0 Mobile Safari/537.36' })
  })
  await page.reload()
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller))

  const manifestUrl = await page.locator('link[rel="manifest"]').evaluate((element: HTMLLinkElement) => element.href)
  const base = await (await page.request.get(manifestUrl)).json()
  const readManifest = () => page.evaluate(async url => (await fetch(url)).json(), manifestUrl)
  const openSettings = page.getByRole('button', { name: '설정 열기', exact: true })
  const settings = page.getByRole('dialog', { name: '설정', exact: true })
  const icon = settings.getByRole('checkbox', { name: '실행 아이콘에도 포인트 색상 적용', exact: true })
  await openSettings.click()
  await expect(icon).not.toBeChecked()

  const darkManifest = { ...base, theme_color: '#141720', background_color: '#141720' }
  await expect.poll(readManifest).toEqual(darkManifest)
  for (const accent of ['검정', '회색', '흰색']) {
    await settings.getByRole('radio', { name: accent, exact: true }).check()
    expect(await readManifest()).toEqual(darkManifest)
  }
  await settings.getByRole('radio', { name: '라이트', exact: true }).check()
  await expect.poll(readManifest).toEqual(base)
  await settings.getByRole('radio', { name: '시스템 설정', exact: true }).check()
  await expect.poll(readManifest).toEqual(darkManifest)
  await page.emulateMedia({ colorScheme: 'light' })
  await expect.poll(readManifest).toEqual(base)
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect.poll(readManifest).toEqual(darkManifest)

  await icon.check()
  const icons = base.icons.map((item: { src: string }) => ({ ...item, src: `icons/accents/white/${item.src}` }))
  const expected = { ...darkManifest, icons }
  await expect.poll(readManifest).toEqual(expected)
  const asset = await page.request.get(new URL(icons[0].src, manifestUrl).href)
  expect(asset.ok()).toBe(true)
  expect(asset.headers()['content-type']).toContain('image/png')

  await page.reload()
  const cdp = await context.newCDPSession(page)
  const browserManifest = await cdp.send('Page.getAppManifest')
  expect(browserManifest.url).toBe(manifestUrl)
  expect(JSON.parse(browserManifest.data!)).toEqual(expected)
  await openSettings.click()
  await expect(icon).toBeChecked()
  await expect(settings.getByRole('radio', { name: '흰색', exact: true })).toBeChecked()

  await context.setOffline(true)
  expect(await readManifest()).toEqual(expected)
  await icon.uncheck()
  await expect.poll(readManifest).toEqual(darkManifest)
})

test('offers Windows Chrome accent launch icons while preserving the installed manifest theme and identity', async ({ page, context }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { get: () => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36' })
  })
  await page.reload()
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller))

  const manifestUrl = await page.locator('link[rel="manifest"]').evaluate((element: HTMLLinkElement) => element.href)
  const base = await (await page.request.get(manifestUrl)).json()
  const readManifest = () => page.evaluate(async url => (await fetch(url)).json(), manifestUrl)
  const openSettings = page.getByRole('button', { name: '설정 열기', exact: true })
  const settings = page.getByRole('dialog', { name: '설정', exact: true })
  const icon = settings.getByRole('checkbox', { name: '실행 아이콘에도 포인트 색상 적용', exact: true })
  await openSettings.click()
  await expect(icon).not.toBeChecked()
  await expect(icon).toHaveAccessibleDescription(/앱 업데이트 검토/)
  await settings.getByRole('radio', { name: '파랑', exact: true }).check()
  expect(await readManifest()).toEqual(base)

  const withIcons = (accent: string) => ({
    ...base,
    icons: base.icons.map((item: { src: string }) => ({ ...item, src: "icons/accents/" + accent + "/" + item.src })),
  })
  await icon.check()
  await expect.poll(readManifest).toEqual(withIcons('blue'))
  await settings.getByRole('radio', { name: '장미', exact: true }).check()
  await expect.poll(readManifest).toEqual(withIcons('rose'))

  await page.reload()
  const cdp = await context.newCDPSession(page)
  const browserManifest = await cdp.send('Page.getAppManifest')
  expect(browserManifest.url).toBe(manifestUrl)
  expect(JSON.parse(browserManifest.data!)).toEqual(withIcons('rose'))
  await openSettings.click()
  await expect(icon).toBeChecked()
  await icon.uncheck()
  await expect.poll(readManifest).toEqual(base)
})

test('links the browser after Windows approves a matching request without asking for a code', async ({ page }) => {
  const browserOrigin = new URL(page.url()).origin
  const token = 'a'.repeat(43)
  let expectedChallenge: string | null = null
  let approved = false
  let attempts = 0
  let localWrites = 0
  await page.route('http://127.0.0.1:41737/v1/**', async route => {
    const request = route.request()
    const headers = {
      'Access-Control-Allow-Origin': browserOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Private-Network': 'true',
    }
    const respond = (status: number, json?: unknown) => route.fulfill({ status, headers, json })
    if (request.method() === 'OPTIONS') return respond(204)
    const path = new URL(request.url()).pathname
    if (path === '/v1/status') return respond(200, { version: 2, linked: localWrites > 0 })
    if (path === '/v1/pair/complete') {
      const { verifier } = request.postDataJSON() as { verifier: string }
      expect(verifier).toMatch(/^[0-9a-f]{64}$/)
      expect(createHash('sha256').update(verifier).digest('hex')).toBe(expectedChallenge)
      attempts++
      return approved ? respond(200, { token }) : respond(202, { pending: true })
    }
    expect(request.headers().authorization).toBe(`Bearer ${token}`)
    if (path === '/v1/state' && request.method() === 'POST') localWrites++
    return respond(200, { notes: [], context: { ownerId: null, deviceId: 'local-device', syncEnabled: false } })
  })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { get: () => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/148.0.0.0' })
  })
  await page.goto('./?agent=connect')
  const settings = page.getByRole('dialog', { name: '설정', exact: true })
  const connect = settings.getByRole('link', { name: '이 PC에서 연결', exact: true })
  await expect(connect).toHaveAttribute('href', /^moa-agent:\/\/connect\?/)
  const launch = new URL((await connect.getAttribute('href'))!)
  expectedChallenge = launch.searchParams.get('challenge')
  expect(expectedChallenge).toMatch(/^[0-9a-f]{64}$/)
  expect(launch.searchParams.get('origin')).toBe(browserOrigin)
  expect([...launch.searchParams.keys()].sort()).toEqual(['challenge', 'origin'])
  await expect(settings.getByLabel('연결 코드', { exact: true })).toHaveCount(0)
  // Headless Chromium exercises the page without opening a real Windows approval window.
  await page.evaluate(() => {
    document.addEventListener('click', event => {
      if (event.target instanceof Element && event.target.closest('a[href^="moa-agent://"]')) event.preventDefault()
    })
  })
  await connect.click()
  await expect(settings.getByText('모아 캡처에서 연결을 승인해 주세요.', { exact: true })).toBeVisible()
  await expect.poll(() => attempts).toBeGreaterThan(0)
  expect(localWrites).toBe(0)
  approved = true
  await expect(settings.getByText('로컬 연결됨', { exact: true })).toBeVisible()
  expect(localWrites).toBeGreaterThan(0)
})

test('filters slash commands, accepts keyboard and pointer selection, and preserves normal slashes', async ({ page }) => {
  const title = 'Markdown 명령 테스트'
  const editor = await startNote(page, title, '')
  const body = editor.getByRole('textbox', { name: '메모 내용', exact: true })
  const commands = editor.getByRole('listbox', { name: 'Markdown 명령', exact: true })
  await body.focus()
  await page.keyboard.insertText('/')
  await expect(commands).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(commands).toHaveCount(0)
  await expect(body).toHaveValue('/')
  await expect(body).toBeFocused()

  await body.fill('')
  await page.keyboard.insertText('/heading')
  await expect(commands.getByRole('option', { name: '제목 2', exact: true })).toBeVisible()
  await expect(commands.getByRole('option', { name: '할 일', exact: true })).toHaveCount(0)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(body).toHaveValue('## ')
  await page.keyboard.insertText('회의 agenda')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('/todo')
  await commands.getByRole('option', { name: '할 일', exact: true }).click()
  await expect(body).toBeFocused()
  await page.keyboard.insertText('자료 확인')
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('주소 https://example.com/notes')
  await expect(commands).toHaveCount(0)
  await expect(body).toHaveValue('## 회의 agenda\n- [ ] 자료 확인\n주소 https://example.com/notes')
  await finishNote(page)

  await page.getByRole('button', { name: `${title} 메모 열기`, exact: true }).click()
  const reader = page.getByRole('dialog', { name: '메모 읽기', exact: true })
  await expect(reader.getByRole('heading', { name: '회의 agenda', exact: true, level: 2 })).toBeVisible()
  await expect(reader.getByRole('checkbox')).toBeVisible()
  await expect(reader.getByRole('link', { name: 'https://example.com/notes', exact: true })).toHaveAttribute('href', 'https://example.com/notes')
})

test('searches notes with a Markdown command and opens the linked note in the same offline tab', async ({ page, context }) => {
  const targetTitle = '연결할 회의 메모'
  const otherTitle = '별도로 보관하는 기록'
  const sourceTitle = '개인 메모 모음'
  await startNote(page, targetTitle, '회의에서 확인할 내용입니다.')
  await finishNote(page)
  const [target] = (await snapshot(page)).notes
  await startNote(page, otherTitle, '검색 결과에서 제외할 내용입니다.')
  await finishNote(page)

  const prefix = '회사의 회의 자료를 정리합니다.\n\n'
  const editor = await startNote(page, sourceTitle, prefix)
  const body = editor.getByRole('textbox', { name: '메모 내용', exact: true })
  await page.keyboard.insertText('/메모')
  await editor.getByRole('listbox', { name: 'Markdown 명령', exact: true })
    .getByRole('option', { name: '메모 연결', exact: true }).click()
  const search = editor.getByRole('searchbox', { name: '연결할 메모 검색', exact: true })
  const choices = editor.getByRole('listbox', { name: '연결할 메모', exact: true })
  await expect(search).toBeFocused()
  await expect(choices.getByRole('option', { name: otherTitle, exact: true })).toBeVisible()
  await expect(choices.getByRole('option', { name: sourceTitle, exact: true })).toHaveCount(0)
  await search.fill('연결할 회의')
  await expect(choices.getByRole('option', { name: targetTitle, exact: true })).toBeVisible()
  await expect(choices.getByRole('option', { name: otherTitle, exact: true })).toHaveCount(0)
  await search.press('Enter')
  await expect(body).toHaveValue(`${prefix}[${targetTitle}](?note=${target.id})`)
  await expect(body).toBeFocused()
  await finishNote(page)

  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller))
  await context.setOffline(true)
  const source = page.getByRole('button', { name: `${sourceTitle} 메모 열기`, exact: true })
  const reader = page.getByRole('dialog', { name: '메모 읽기', exact: true })
  const link = reader.getByRole('link', { name: targetTitle, exact: true })
  await source.click()
  await reader.getByRole('button', { name: '편집', exact: true }).click()
  const latestBody = `${prefix}[${targetTitle}](?note=${target.id})\n\n링크를 열기 직전에 추가한 내용입니다.`
  await body.fill(latestBody)
  await editor.getByRole('button', { name: '미리보기', exact: true }).click()
  await link.click()
  await expect(reader.getByRole('heading', { name: targetTitle, exact: true })).toBeVisible()
  expect((await snapshot(page)).notes.find(note => note.title === sourceTitle)?.body).toBe(latestBody)
  await expect(reader.getByText('회의에서 확인할 내용입니다.', { exact: true })).toBeVisible()
  await expect(reader.getByRole('textbox')).toHaveCount(0)
  expect(context.pages()).toHaveLength(1)

  await reader.getByRole('button', { name: '휴지통으로 이동', exact: true }).click()
  await expect(reader).toHaveCount(0)
  await source.click()
  await link.click()
  await expect(page.getByText('연결된 메모를 열 수 없어요.', { exact: true })).toBeVisible()
  await expect(reader.getByRole('heading', { name: sourceTitle, exact: true })).toBeVisible()
})

test('enters desktop note editing by double-clicking its title or body', async ({ page }) => {
  const title = '더블클릭해서 편집할 메모'
  const paragraph = '내용을 더블클릭해서 바로 편집합니다.'
  const body = `${paragraph}\n\n[외부 링크](https://example.com/)`
  const editor = await startNote(page, title, body)
  await finishNote(page)

  const reader = page.getByRole('dialog', { name: '메모 읽기', exact: true })
  await page.getByRole('button', { name: `${title} 메모 열기`, exact: true }).click()
  await reader.getByRole('link', { name: '외부 링크', exact: true }).dispatchEvent('dblclick', { button: 0, detail: 2 })
  await expect(reader).toBeVisible()
  await reader.getByRole('heading', { name: title, exact: true }).dblclick()
  await expect(editor.getByRole('textbox', { name: '메모 제목', exact: true })).toBeFocused()
  await expect(editor.getByRole('textbox', { name: '메모 제목', exact: true })).toHaveValue(title)
  await editor.getByRole('button', { name: '미리보기', exact: true }).click()
  await reader.getByText(paragraph, { exact: true }).dblclick()
  await expect(editor.getByRole('textbox', { name: '메모 내용', exact: true })).toBeFocused()
  await expect(editor.getByRole('textbox', { name: '메모 내용', exact: true })).toHaveValue(body)
})

test('stores a PNG as WebP and downloads a lossless PNG with text and alpha pixels intact', async ({ page }) => {
  const fixture = await createPngFixture(page)
  const editor = await startNote(page, '무손실 이미지 기록', '투명도와 작은 글자를 보존합니다.')
  await editor.getByLabel('이미지 파일 선택', { exact: true }).setInputFiles(fixture.path)
  await expect(editor.getByRole('img', { name: 'roundtrip.png', exact: true })).toBeVisible()
  await expect.poll(async () => (await snapshot(page)).images.length).toBe(1)
  const stored = (await snapshot(page)).images[0]
  expect(stored).toMatchObject({ mime: 'image/webp', blobType: 'image/webp', width: 160, height: 96 })
  expect(stored.size).toBeGreaterThan(0)
  const downloadEvent = page.waitForEvent('download')
  await editor.getByRole('button', { name: 'roundtrip.png PNG로 다운로드', exact: true }).click()
  const download = await downloadEvent
  const output = join(assetsDirectory, 'roundtrip-download.png')
  await download.saveAs(output)
  expect(download.suggestedFilename()).toBe('roundtrip.png')
  const bytes = await readFile(output)
  expect([...bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
  expect(await pngFingerprint(page, bytes)).toEqual({ hash: fixture.hash, width: 160, height: 96 })
  expect((await snapshot(page)).images).toHaveLength(1)
})

test('mobile Back closes the note, saves its last edit, and restores the filtered list', async ({ page }) => {
  const title = '뒤로가기 확인용 메모'
  await startNote(page, title, '기존 메모')
  await finishNote(page)
  await page.setViewportSize({ width: 390, height: 844 })
  const search = page.getByRole('searchbox', { name: '메모 검색' })
  await search.fill(title)
  const card = page.getByRole('button', { name: `${title} 메모 열기`, exact: true })
  const listUrl = page.url()
  await card.click()
  const reader = page.getByRole('dialog', { name: '메모 읽기', exact: true })
  const editor = page.getByRole('dialog', { name: '메모 편집', exact: true })
  await reader.getByRole('button', { name: '메모 공유', exact: true }).click()
  const shareDialog = page.getByRole('dialog', { name: '다른 앱으로 보내기', exact: true })
  await expect(shareDialog).toBeVisible()
  await page.goBack({ waitUntil: 'commit' })
  await expect(shareDialog).toHaveCount(0)
  await reader.getByRole('button', { name: '편집', exact: true }).click()
  await editor.getByRole('textbox', { name: '메모 내용', exact: true }).fill('뒤로가기 직전의 마지막 수정')

  await page.goBack({ waitUntil: 'commit' })
  await expect(editor).toHaveCount(0)
  expect(page.url()).toBe(listUrl)
  await expect(search).toHaveValue(title)
  await card.click()
  await expect(reader.getByText('뒤로가기 직전의 마지막 수정', { exact: true })).toBeVisible()
  await finishNote(page)
})

test('imports a ZIP backup as new notes while preserving subsequent edits to existing notes', async ({ page }) => {
  await startNote(page, '백업 당시 제목', '백업 당시 내용')
  await finishNote(page)
  await page.getByRole('button', { name: '설정 열기', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '설정', exact: true })
  const downloadEvent = page.waitForEvent('download')
  await settings.getByRole('button', { name: '백업 내보내기', exact: true }).click()
  const download = await downloadEvent
  await mkdir(assetsDirectory, { recursive: true })
  const backup = join(assetsDirectory, 'notes-backup.zip')
  await download.saveAs(backup)
  await settings.getByRole('button', { name: '설정 닫기', exact: true }).click()
  await page.getByRole('button', { name: '백업 당시 제목 메모 열기', exact: true }).click()
  await page.getByRole('dialog', { name: '메모 읽기', exact: true }).getByRole('button', { name: '편집', exact: true }).click()
  await page.getByRole('textbox', { name: '메모 제목', exact: true }).fill('백업 후에 수정한 제목')
  await page.getByRole('textbox', { name: '메모 내용', exact: true }).fill('덮어쓰면 안 되는 최신 내용')
  await finishNote(page)
  await page.getByRole('button', { name: '설정 열기', exact: true }).click()
  await settings.getByLabel('백업 ZIP 파일', { exact: true }).setInputFiles(backup)
  await expect.poll(async () => (await snapshot(page)).notes.length).toBe(2)
  const notes = (await snapshot(page)).notes
  expect(notes).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: '백업 당시 제목', body: '백업 당시 내용', cloudOwnerId: null }),
    expect.objectContaining({ title: '백업 후에 수정한 제목', body: '덮어쓰면 안 되는 최신 내용' }),
  ]))
  expect(new Set(notes.map(note => note.id)).size).toBe(2)
})

test('reloads offline and creates a persisted note with a WebP image using cached app assets', async ({ page, context }) => {
  const fixture = await createPngFixture(page)
  await startNote(page, '온라인에서 적은 메모', '오프라인에서도 볼 수 있습니다.')
  await finishNote(page)
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true))
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller))
  await context.setOffline(true)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('button', { name: '온라인에서 적은 메모 메모 열기', exact: true })).toBeVisible()
  await expect(page.locator('.sync-status')).toContainText('오프라인')
  const editor = await startNote(page, '오프라인에서 새로 쓴 메모', '인터넷 없이도 기록을 남깁니다.')
  await editor.getByLabel('이미지 파일 선택', { exact: true }).setInputFiles(fixture.path)
  await expect(editor.getByRole('img', { name: 'roundtrip.png', exact: true })).toBeVisible()
  await finishNote(page)
  await page.reload({ waitUntil: 'domcontentloaded' })
  const card = page.getByRole('button', { name: '오프라인에서 새로 쓴 메모 메모 열기', exact: true })
  await expect(card).toBeVisible()
  await expect(card.getByRole('img', { name: 'roundtrip.png', exact: true })).toBeVisible()
  expect((await snapshot(page)).images[0].blobType).toBe('image/webp')
})

test('renders Markdown without running embedded scripts or JavaScript links', async ({ page }) => {
  const editor = await startNote(page, '안전한 Markdown', '# 안전한 미리보기\n\n<script>window.__moaXss = true</script>\n<img src=x onerror="window.__moaXss=true">\n\n[위험한 링크](javascript:window.__moaXss=true)')
  await editor.getByRole('button', { name: '미리보기', exact: true }).click()
  const reader = page.getByRole('dialog', { name: '메모 읽기', exact: true })
  await expect(reader.getByRole('heading', { name: '안전한 미리보기', exact: true })).toBeVisible()
  await expect(reader.locator('.markdown script, .markdown img, .markdown a[href^="javascript:"]')).toHaveCount(0)
  expect(await page.evaluate(() => Reflect.get(window, '__moaXss'))).toBeUndefined()
})

test('keeps the workspace, settings tabs, and note editor within 320px and 390px screens', async ({ page }) => {
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await expectNoHorizontalOverflow(page)
    const trigger = page.getByRole('button', { name: '설정 열기', exact: true })
    await trigger.click()
    const settings = page.getByRole('dialog', { name: '설정', exact: true })
    for (const label of ['일반', '동기화', '알림']) {
      await settings.getByRole('tab', { name: label, exact: true }).click()
      await expectNoHorizontalOverflow(page, '.settings-dialog')
      const bounds = await settings.boundingBox()
      expect(bounds!.x).toBeGreaterThanOrEqual(-1)
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1)
    }
    await page.keyboard.press('Escape')
    await expect(settings).toHaveCount(0)
    await expect(trigger).toBeFocused()
    await page.locator('.mobile-fab').click()
    const editor = page.getByRole('dialog', { name: '메모 편집', exact: true })
    await editor.getByRole('textbox', { name: '메모 제목', exact: true }).fill(`휴대폰 ${width}px 기록`)
    await editor.getByRole('textbox', { name: '메모 내용', exact: true }).fill('작은 화면에서도 편하게 기록합니다.')
    await expectNoHorizontalOverflow(page, '.editor-dialog')
    await finishNote(page)
    await expectNoHorizontalOverflow(page)
  }
})

test('moves and permanently deletes a selected batch only after confirmation', async ({ page }) => {
  const fixture = await createPngFixture(page)
  const first = await startNote(page, '첫 번째 삭제 메모', '첨부 파일도 함께 정리합니다.')
  await first.getByLabel('이미지 파일 선택', { exact: true }).setInputFiles(fixture.path)
  await expect(first.getByRole('img', { name: 'roundtrip.png', exact: true })).toBeVisible()
  await finishNote(page)
  await startNote(page, '두 번째 삭제 메모', '두 메모를 한 번에 선택합니다.')
  await finishNote(page)

  const note = (title: string, action: string) => page.getByRole('button', { name: `${title} ${action}`, exact: true })
  await page.getByRole('button', { name: '선택', exact: true }).click()
  await note('첫 번째 삭제 메모', '선택').press('Space')
  await note('두 번째 삭제 메모', '선택').click()
  await expect(page.getByText('2개 선택', { exact: true })).toBeVisible()

  const search = page.getByRole('searchbox', { name: '메모 검색' })
  await search.fill('두 번째')
  await expect(note('두 번째 삭제 메모', '메모 열기')).toBeVisible()
  await search.clear()
  await page.getByRole('button', { name: '선택', exact: true }).click()

  await note('첫 번째 삭제 메모', '선택').click()
  await note('두 번째 삭제 메모', '선택').click()
  await page.getByRole('button', { name: '휴지통으로 이동', exact: true }).click()
  await expect(note('첫 번째 삭제 메모', '메모 열기')).toHaveCount(0)
  await page.getByRole('navigation', { name: '메모 분류' }).getByRole('button', { name: /휴지통/ }).click()
  await expect(note('두 번째 삭제 메모', '메모 열기')).toBeVisible()

  await note('첫 번째 삭제 메모', '메모 열기').click()
  const reader = page.getByRole('dialog', { name: '메모 읽기', exact: true })
  await reader.getByRole('button', { name: '영구 삭제', exact: true }).click()
  const individualConfirmation = page.getByRole('dialog', { name: '메모 1개를 영구 삭제할까요?', exact: true })
  await expect(individualConfirmation.getByRole('button', { name: '취소' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(individualConfirmation).toHaveCount(0)
  await expect(reader).toBeVisible()
  await finishNote(page)

  await page.getByRole('button', { name: '선택', exact: true }).click()
  await note('첫 번째 삭제 메모', '선택').click()
  await note('두 번째 삭제 메모', '선택').click()
  const purge = page.getByRole('button', { name: '영구 삭제', exact: true })
  await purge.click()
  const confirmation = page.getByRole('dialog', { name: '메모 2개를 영구 삭제할까요?', exact: true })
  await confirmation.getByRole('button', { name: '취소' }).click()
  await expect(confirmation).toHaveCount(0)
  await expect(page.getByText('2개 선택', { exact: true })).toBeVisible()
  expect((await snapshot(page)).notes).toHaveLength(2)

  await purge.click()
  await confirmation.getByRole('button', { name: '영구 삭제', exact: true }).click()
  await expect(page.getByRole('heading', { name: '휴지통이 비어 있어요' })).toBeVisible()
  expect(await snapshot(page)).toEqual({ notes: [], images: [] })
  await page.reload()
  await expect(note('첫 번째 삭제 메모', '메모 열기')).toHaveCount(0)
})

test('selects all visible notes and clears the checks while keeping selection mode open', async ({ page }) => {
  const matchingTitles = ['작업 범위 첫 번째 메모', '작업 범위 두 번째 메모']
  const hiddenTitle = '별도로 저장한 메모'
  for (const title of [...matchingTitles, hiddenTitle]) {
    await startNote(page, title, '선택 기능을 확인합니다.')
    await finishNote(page)
  }

  const search = page.getByRole('searchbox', { name: '메모 검색' })
  await search.fill('작업 범위')
  await page.getByRole('button', { name: '선택', exact: true }).click()
  const toolbar = page.getByRole('group', { name: '선택한 메모 관리' })
  const card = (title: string) => page.getByRole('button', { name: `${title} 선택`, exact: true })
  await toolbar.getByRole('button', { name: '전체 선택', exact: true }).click()
  await expect(toolbar.getByRole('status')).toHaveText('2개 선택')
  for (const title of matchingTitles) await expect(card(title)).toHaveAttribute('aria-pressed', 'true')
  await expect(card(hiddenTitle)).toHaveCount(0)

  await toolbar.getByRole('button', { name: '선택 해제', exact: true }).click()
  await expect(toolbar.getByRole('status')).toHaveText('0개 선택')
  await expect(toolbar.getByRole('button', { name: '휴지통으로 이동', exact: true })).toBeDisabled()
  for (const title of matchingTitles) await expect(card(title)).toHaveAttribute('aria-pressed', 'false')
  await page.getByRole('button', { name: '선택 모드 닫기', exact: true }).click()
  await expect(toolbar).toHaveCount(0)
  await expect(page.getByRole('button', { name: `${matchingTitles[0]} 메모 열기`, exact: true })).toBeVisible()
})

test('touch long press selects a note without opening it and moving cancels selection', async ({ page }) => {
  const title = '길게 눌러 선택할 메모'
  await startNote(page, title, '카드를 눌러 이동한 뒤 다시 길게 누릅니다.')
  await finishNote(page)
  await page.setViewportSize({ width: 390, height: 650 })
  const touch = await page.context().newCDPSession(page)
  await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })

  const card = page.getByRole('button', { name: `${title} 메모 열기`, exact: true })
  const selectedCard = page.getByRole('button', { name: `${title} 선택`, exact: true })
  const editor = page.getByRole('dialog', { name: /^메모 (읽기|편집)$/ })
  async function beginTouch() {
    await card.scrollIntoViewIfNeeded()
    const box = (await card.boundingBox())!
    const point = { x: Math.round(box.x + 60), y: Math.round(box.y + 85) }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    return point
  }
  const point = await beginTouch()
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, y: point.y - 48 }] })
  await page.waitForTimeout(550)
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await expect(selectedCard).toHaveCount(0)
  await expect(editor).toHaveCount(0)

  await beginTouch()
  await expect(selectedCard).toHaveAttribute('aria-pressed', 'true')
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await expect(page.getByText('1개 선택', { exact: true })).toBeVisible()
  await expect(selectedCard).toHaveAttribute('aria-pressed', 'true')
  await expect(editor).toHaveCount(0)
  await expectNoHorizontalOverflow(page)
})

test('touch long press and drag selects the whole range between cards', async ({ page }) => {
  const titles = ['01 범위 메모', '02 범위 메모', '03 범위 메모', '04 범위 메모']
  for (const title of titles) {
    await startNote(page, title, '길게 누른 뒤 끌어서 여러 메모를 선택합니다.')
    await finishNote(page)
  }
  await page.setViewportSize({ width: 390, height: 1150 })
  await page.getByRole('combobox', { name: '메모 정렬' }).selectOption('title')
  const touch = await page.context().newCDPSession(page)
  await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })

  const start = page.getByRole('button', { name: `${titles[0]} 메모 열기`, exact: true })
  const selectedCard = (index: number) => page.getByRole('button', { name: `${titles[index]} 선택`, exact: true })
  await expect(page.locator('.note-card').first()).toHaveAccessibleName(`${titles[0]} 메모 열기`)
  await start.scrollIntoViewIfNeeded()
  const touchOrigin = () => start.evaluate(card => {
    const box = card.getBoundingClientRect()
    const x = Math.round(box.x + 50)
    const y = Math.round(box.y + 100)
    return { x, y, onCard: card.contains(document.elementFromPoint(x, y)) }
  })
  await expect.poll(async () => (await touchOrigin()).onCard).toBe(true)
  const origin = await touchOrigin()
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: origin.x, y: origin.y }] })
  await expect(selectedCard(0)).toHaveAttribute('aria-pressed', 'true')

  const targetBox = (await selectedCard(2).boundingBox())!
  const destination = { x: targetBox.x + 50, y: targetBox.y + 60 }
  expect(destination.y).toBeLessThan(page.viewportSize()!.height)
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [destination] })
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })

  const toolbar = page.getByRole('group', { name: '선택한 메모 관리' })
  await expect(toolbar.getByRole('status')).toHaveText('3개 선택')
  for (const index of [0, 1, 2]) await expect(selectedCard(index)).toHaveAttribute('aria-pressed', 'true')
  await expect(selectedCard(3)).toHaveAttribute('aria-pressed', 'false')
  await expect(page.getByRole('dialog', { name: /^메모 (읽기|편집)$/ })).toHaveCount(0)
})
