import { useCallback, useEffect, useRef, type MouseEvent, type PointerEvent } from 'react'

const holdMs = 500
const movementLimit = 10

interface Press {
  pointerId: number
  pointerType: string
  anchorId: string
  endpointId: string
  card: HTMLElement
  grid: HTMLElement
  x: number
  y: number
  timer: ReturnType<typeof setTimeout>
  fired: boolean
}

export function useNoteLongPress(scope: string, onSelectRange: (anchorId: string, endpointId: string) => void) {
  const press = useRef<Press | null>(null)
  const skipClick = useRef(false)
  const selectRange = useRef(onSelectRange)
  selectRange.current = onSelectRange

  const stopPan = useCallback((event: TouchEvent) => {
    // Before the hold is established, the browser can scroll normally.
    if (press.current?.fired && event.touches.length === 1 && event.cancelable) event.preventDefault()
  }, [])

  const stopTextSelection = useCallback((event: Event) => { event.preventDefault() }, [])

  const cancel = useCallback(() => {
    const current = press.current
    if (!current) return
    press.current = null
    clearTimeout(current.timer)
    current.grid.removeEventListener('touchmove', stopPan)
    document.removeEventListener('selectstart', stopTextSelection, true)
    if (current.card.hasPointerCapture(current.pointerId)) current.card.releasePointerCapture(current.pointerId)
  }, [stopPan, stopTextSelection])

  useEffect(() => {
    const cancelPending = () => { if (!press.current?.fired) cancel() }
    window.addEventListener('scroll', cancelPending, true)
    window.addEventListener('blur', cancel)
    return () => {
      cancel()
      window.removeEventListener('scroll', cancelPending, true)
      window.removeEventListener('blur', cancel)
    }
  }, [cancel, scope])

  function start(event: PointerEvent<HTMLElement>, id: string) {
    if (!event.isPrimary) {
      if (event.pointerType === 'touch') cancel()
      return
    }
    cancel()
    skipClick.current = false
    if (event.button !== 0 || (event.target as HTMLElement).closest('button, a, input, textarea, select')) return
    const card = event.currentTarget
    const grid = card.closest<HTMLElement>('.notes-grid')
    if (!grid) return
    const { pointerId, pointerType, clientX: x, clientY: y } = event
    const current: Press = {
      pointerId, pointerType, x, y, card, grid, anchorId: id, endpointId: id, fired: false,
      timer: setTimeout(() => {
        if (press.current !== current) return
        current.fired = true
        skipClick.current = true
        try { card.setPointerCapture(pointerId) } catch { /* The pointer may have already ended. */ }
        document.addEventListener('selectstart', stopTextSelection, true)
        selectRange.current(id, id)
      }, holdMs),
    }
    press.current = current
    if (pointerType === 'touch') grid.addEventListener('touchmove', stopPan, { passive: false })
  }

  function selectAtPointer(current: Press, event: PointerEvent<HTMLElement>) {
    // Revealing the toolbar shifts the cards, even if the pointer stays still.
    if (Math.hypot(event.clientX - current.x, event.clientY - current.y) <= movementLimit) return
    const card = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-note-id]')
    const endpointId = card?.dataset.noteId
    if (!card || !endpointId || !current.grid.contains(card) || endpointId === current.endpointId) return
    current.endpointId = endpointId
    selectRange.current(current.anchorId, endpointId)
  }

  function move(event: PointerEvent<HTMLElement>) {
    const current = press.current
    if (!current || current.pointerId !== event.pointerId) return
    if (current.fired) {
      event.preventDefault()
      selectAtPointer(current, event)
    } else if (Math.hypot(event.clientX - current.x, event.clientY - current.y) > movementLimit) cancel()
  }

  function end(event: PointerEvent<HTMLElement>) {
    const current = press.current
    if (!current || current.pointerId !== event.pointerId) return
    if (current.fired && event.type === 'pointerup') selectAtPointer(current, event)
    cancel()
  }

  function leave(event: PointerEvent<HTMLElement>) {
    if (!press.current?.fired) end(event)
  }

  function lostCapture(event: PointerEvent<HTMLElement>) {
    if (event.target === event.currentTarget) end(event)
  }

  function contextMenu(event: MouseEvent<HTMLElement>) {
    if (press.current?.pointerType === 'touch' || press.current?.fired || skipClick.current) event.preventDefault()
  }

  function preventGestureClick(event: MouseEvent<HTMLElement>) {
    if (event.detail === 0 || !skipClick.current) return
    skipClick.current = false
    event.preventDefault()
    event.stopPropagation()
  }

  return { start, move, end, leave, lostCapture, contextMenu, preventGestureClick }
}
