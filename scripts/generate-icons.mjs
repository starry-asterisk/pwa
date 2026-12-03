import { chromium } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'

const launcherSizes = [
  { filename: 'icon-192.png', size: 192, radius: 18 },
  { filename: 'icon-512.png', size: 512, radius: 18 },
  { filename: 'icon-maskable.png', size: 512, radius: 0 },
]
const launcherAccents = [
  ['blue', '#3168b7'],
  ['teal', '#16726f'],
  ['green', '#3f733f'],
  ['rose', '#a74767'],
  ['black', '#272727'],
  ['gray', '#666666'],
  ['white', '#f7f7f7'],
]

function foldColor(background, paper) {
  const channels = [1, 3, 5].map(start => {
    const base = Number.parseInt(background.slice(start, start + 2), 16)
    const foreground = Number.parseInt(paper.slice(start, start + 2), 16)
    return Math.round(.36 * base + .64 * foreground).toString(16).padStart(2, '0')
  })
  return `#${channels.join('')}`
}

const generateAccents = process.argv.includes('--accents')
const original = {
  directory: new URL('../public/', import.meta.url),
  sizes: [...launcherSizes, { filename: 'apple-touch-icon.png', size: 180, radius: 18 }],
  background: '#7161e8', paper: '#ffffff', fold: '#cec8ff',
}
const palettes = generateAccents ? launcherAccents.map(([accent, background]) => {
  const paper = accent === 'white' ? '#272727' : '#ffffff'
  return {
    directory: new URL(`../public/icons/accents/${accent}/`, import.meta.url),
    sizes: launcherSizes, background, paper, fold: foldColor(background, paper),
  }
}) : [original]

const browser = await chromium.launch()
try {
  const page = await browser.newPage()
  for (const { directory, sizes, background, paper, fold } of palettes) {
    await mkdir(directory, { recursive: true })
    for (const { filename, size, radius } of sizes) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="${radius}" fill="${background}"/><path d="M18 18h13a15 15 0 0 1 15 15v13H33a15 15 0 0 1-15-15Z" fill="${paper}"/><path d="M32 18v14h14" fill="none" stroke="${fold}" stroke-width="4"/></svg>`
      const data = await page.evaluate(async ({ svg, size }) => {
        const image = new Image()
        image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`
        await image.decode()
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = size
        canvas.getContext('2d').drawImage(image, 0, 0, size, size)
        return canvas.toDataURL('image/png').split(',')[1]
      }, { svg, size })
      await writeFile(new URL(filename, directory), Buffer.from(data, 'base64'))
    }
  }
  console.log(generateAccents ? 'Generated launcher icons for seven accents.' : 'Generated four local PWA icons.')
} finally { await browser.close() }
