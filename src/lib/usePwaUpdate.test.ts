// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePwaUpdate } from './usePwaUpdate'

const mocks = vi.hoisted(() => ({ registerSW: vi.fn() }))
vi.mock('virtual:pwa-register', () => ({ registerSW: mocks.registerSW }))

class Worker extends EventTarget {
  state: ServiceWorkerState = 'installing'
  postMessage = vi.fn()
}

class Registration extends EventTarget {
  waiting: Worker | null = null
  installing: Worker | null = null
  update = vi.fn(async () => {})
}

let root: Root
let host: HTMLElement
let registration: Registration
let workers: EventTarget & { controller: Worker | null; ready: Promise<Registration> }
let canReload: boolean
const notify = vi.fn()

function Example() {
  const { updateState, update } = usePwaUpdate(notify, () => canReload)
  return createElement('button', { onClick: update }, updateState)
}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  canReload = true
  registration = new Registration()
  workers = Object.assign(new EventTarget(), { controller: new Worker(), ready: Promise.resolve(registration) })
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: workers })
  mocks.registerSW.mockReset().mockImplementation(options => options.onRegisteredSW('/pwa/sw.js', registration))
  host = document.createElement('div')
  root = createRoot(host)
  await act(async () => root.render(createElement(Example)))
})

afterEach(() => {
  act(() => root.unmount())
  Reflect.deleteProperty(navigator, 'serviceWorker')
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('PWA update feedback', () => {
  it('shows downloading while the worker is installing and permits retry after a failed installation', async () => {
    const installer = new Worker()
    act(() => {
      registration.installing = installer
      registration.dispatchEvent(new Event('updatefound'))
    })
    expect(host.textContent).toBe('downloading')

    act(() => {
      registration.installing = null
      installer.state = 'redundant'
      installer.dispatchEvent(new Event('statechange'))
    })
    expect(host.textContent).toBe('download-error')

    const next = new Worker()
    registration.update.mockImplementationOnce(async () => {
      registration.installing = next
      registration.dispatchEvent(new Event('updatefound'))
    })
    await act(async () => host.querySelector('button')?.click())
    expect(registration.update).toHaveBeenCalledTimes(1)
    expect(host.textContent).toBe('downloading')

    act(() => {
      registration.installing = null
      registration.waiting = next
      next.state = 'installed'
      next.dispatchEvent(new Event('statechange'))
    })
    expect(host.textContent).toBe('ready')
  })

  it('shows applying, suppresses repeat clicks and lets the user retry a stalled worker', () => {
    const waiting = new Worker()
    registration.waiting = waiting
    act(() => mocks.registerSW.mock.calls[0][0].onNeedRefresh())
    const button = host.querySelector('button')!
    act(() => { button.click(); button.click() })
    expect(host.textContent).toBe('applying')
    expect(waiting.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'SKIP_WAITING' })

    act(() => vi.advanceTimersByTime(15_000))
    expect(host.textContent).toBe('apply-error')
    act(() => button.click())
    expect(host.textContent).toBe('applying')
    expect(waiting.postMessage).toHaveBeenCalledTimes(2)
  })

  it('offers a reload after another tab updates without forcing this tab to reload', () => {
    act(() => {
      workers.controller = new Worker()
      workers.dispatchEvent(new Event('controllerchange'))
    })
    expect(host.textContent).toBe('reload')
  })

  it('waits for the user to finish editing if the requested update finishes during an edit', () => {
    const waiting = new Worker()
    registration.waiting = waiting
    act(() => mocks.registerSW.mock.calls[0][0].onNeedRefresh())
    act(() => host.querySelector('button')?.click())
    canReload = false
    act(() => {
      registration.waiting = null
      workers.controller = waiting
      workers.dispatchEvent(new Event('controllerchange'))
    })
    expect(host.textContent).toBe('reload')
    act(() => vi.advanceTimersByTime(15_000))
    expect(host.textContent).toBe('reload')
  })
})
