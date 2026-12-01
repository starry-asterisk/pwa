import { useCallback, useEffect, useRef, useState } from 'react'
import { registerSW } from 'virtual:pwa-register'

type UpdateState = 'idle' | 'checking' | 'downloading' | 'ready' | 'applying' | 'reload'
  | 'check-error' | 'download-error' | 'apply-error'
const updateTimeout = 15_000

export function usePwaUpdate(notify: (message: string) => void, canReload: () => boolean) {
  const [pwaReady, setPwaReady] = useState(false)
  const [updateState, setUpdateState] = useState<UpdateState>('idle')
  const registration = useRef<ServiceWorkerRegistration | null>(null)
  const attempt = useRef<{ timer: number; worker: ServiceWorker | null } | null>(null)
  const canReloadRef = useRef(canReload)
  canReloadRef.current = canReload

  const clearAttempt = useCallback(() => {
    if (attempt.current) window.clearTimeout(attempt.current.timer)
    attempt.current = null
  }, [])

  useEffect(() => {
    const serviceWorker = navigator.serviceWorker
    if (!serviceWorker) return
    let subscribed = true
    let controller = serviceWorker.controller
    let installing: ServiceWorker | null = null

    function reportState(state: 'downloading' | 'ready') {
      if (!subscribed) return
      if (!attempt.current?.worker) clearAttempt()
      setUpdateState(previous => previous === 'applying' || previous === 'reload' ? previous : state)
    }

    function onWorkerStateChange() {
      const current = registration.current
      if (!current) return
      if (current.waiting) reportState('ready')
      else if (controller && installing?.state === 'installing') reportState('downloading')
      else if (installing?.state === 'redundant') {
        setUpdateState(previous => previous === 'downloading' ? 'download-error' : previous)
      }
    }

    function observeInstaller() {
      installing?.removeEventListener('statechange', onWorkerStateChange)
      installing = registration.current?.installing ?? null
      installing?.addEventListener('statechange', onWorkerStateChange)
      onWorkerStateChange()
    }

    function onControllerChange() {
      const next = serviceWorker.controller
      const previous = controller
      controller = next
      if (!next) return
      setPwaReady(true)
      if (!previous || previous === next) return
      const requestedHere = attempt.current?.worker === next
      clearAttempt()
      if (requestedHere && canReloadRef.current()) window.location.reload()
      else setUpdateState('reload')
    }

    serviceWorker.addEventListener('controllerchange', onControllerChange)
    registerSW({
      onNeedRefresh() { reportState('ready') },
      // Reload only the tab that approved this update, and only if its draft is safe.
      onNeedReload() {},
      onOfflineReady() { if (subscribed) setPwaReady(true) },
      onRegisteredSW(_script, current) {
        if (!subscribed) return
        if (current) {
          registration.current = current
          current.addEventListener('updatefound', observeInstaller)
          observeInstaller()
        }
        void serviceWorker.ready.then(() => { if (subscribed) setPwaReady(true) })
      },
      onRegisterError() { if (subscribed) notify('오프라인 준비에 실패했습니다. 온라인 상태에서 새로고침해 주세요.') },
    })

    return () => {
      subscribed = false
      serviceWorker.removeEventListener('controllerchange', onControllerChange)
      registration.current?.removeEventListener('updatefound', observeInstaller)
      installing?.removeEventListener('statechange', onWorkerStateChange)
      registration.current = null
      clearAttempt()
    }
  }, [clearAttempt, notify])

  function update() {
    if (!canReload() || attempt.current) return
    if (updateState === 'reload') { window.location.reload(); return }
    const current = registration.current
    if (!current) { setUpdateState('check-error'); return }

    const worker = current.waiting
    function fail() {
      if (attempt.current?.timer !== timer) return
      clearAttempt()
      setUpdateState(worker ? 'apply-error' : 'check-error')
    }
    const timer = window.setTimeout(fail, updateTimeout)
    attempt.current = { timer, worker }
    if (worker) {
      setUpdateState('applying')
      try { worker.postMessage({ type: 'SKIP_WAITING' }) }
      catch { fail() }
      return
    }

    setUpdateState('checking')
    void current.update().then(() => {
      if (attempt.current?.timer !== timer) return
      if (current.waiting || current.installing) {
        clearAttempt()
        setUpdateState(current.waiting ? 'ready' : 'downloading')
      } else fail()
    }).catch(fail)
  }

  return { pwaReady, updateState, update }
}
