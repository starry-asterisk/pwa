import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import {
  Code, Heading1, Heading2, Heading3, Link, List, ListOrdered, Minus, Quote, SquareCheck, Table2,
  type LucideIcon,
} from 'lucide-react'
import './MarkdownComposer.css'

interface Props {
  value: string
  onChange: (value: string) => void
  disabled: boolean
  textareaRef: RefObject<HTMLTextAreaElement | null>
}

interface Command {
  id: string
  label: string
  aliases: string[]
  Icon: LucideIcon
  before: string
  selection?: string
  after?: string
}

const commands: Command[] = [
  { id: 'heading-1', label: '제목 1', aliases: ['heading', 'title', 'h1', '큰 제목'], Icon: Heading1, before: '# ' },
  { id: 'heading-2', label: '제목 2', aliases: ['heading', 'title', 'h2', '중간 제목'], Icon: Heading2, before: '## ' },
  { id: 'heading-3', label: '제목 3', aliases: ['heading', 'title', 'h3', '작은 제목'], Icon: Heading3, before: '### ' },
  { id: 'bullet', label: '글머리 기호', aliases: ['bullet', 'list', '목록', '글머리표'], Icon: List, before: '- ' },
  { id: 'numbered', label: '번호 매기기', aliases: ['numbered', 'ordered', 'list', '목록'], Icon: ListOrdered, before: '1. ' },
  { id: 'todo', label: '할 일', aliases: ['todo', 'task', 'checklist', '체크리스트', '할일'], Icon: SquareCheck, before: '- [ ] ' },
  { id: 'quote', label: '인용', aliases: ['quote', '인용문'], Icon: Quote, before: '> ' },
  { id: 'code', label: '코드 블록', aliases: ['code', '코드블록'], Icon: Code, before: '```\n', after: '\n```' },
  { id: 'divider', label: '구분선', aliases: ['divider', 'hr', '가로선'], Icon: Minus, before: '***\n' },
  { id: 'link', label: '링크', aliases: ['link', 'url', '주소'], Icon: Link, before: '[', selection: '링크 텍스트', after: '](https://)' },
  { id: 'table', label: '표', aliases: ['table', '테이블'], Icon: Table2, before: '| ', selection: '제목', after: ' | 제목 |\n| --- | --- |\n|  |  |' },
]

interface Trigger {
  start: number
  end: number
  indentation: string
  query: string
}

function findTrigger(field: HTMLTextAreaElement): Trigger | null {
  const { value, selectionStart: cursor, selectionEnd } = field
  if (!cursor || cursor !== selectionEnd) return null
  const lineStart = value.lastIndexOf('\n', cursor - 1) + 1
  const lineEnd = value.indexOf('\n', cursor)
  const match = /^([\t ]*)\/([\p{L}\p{N} -]{0,40})$/u.exec(value.slice(lineStart, cursor))
  if (!match || /\S/.test(value.slice(cursor, lineEnd === -1 ? value.length : lineEnd))) return null
  const [, indentation, query] = match
  return { start: lineStart + indentation.length, end: cursor, indentation, query: query.trim().toLowerCase() }
}

export function MarkdownComposer({ value, onChange, disabled, textareaRef }: Props) {
  const menuId = useId()
  const menuRef = useRef<HTMLDivElement>(null)
  const mirrorRef = useRef<HTMLDivElement>(null)
  const markerRef = useRef<HTMLSpanElement>(null)
  const composing = useRef(false)
  const dismissedAt = useRef<number | null>(null)
  const nextSelection = useRef<{ start: number; end: number } | null>(null)
  const [trigger, setTrigger] = useState<Trigger | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const matching = trigger && !disabled
    ? commands.filter(command => [command.label, ...command.aliases].some(word => word.toLowerCase().includes(trigger.query)))
    : []
  const activeCommand = matching[activeIndex]
  const triggerStart = trigger?.start

  function updateTrigger(field: HTMLTextAreaElement) {
    const next = findTrigger(field)
    if (next?.start !== dismissedAt.current) dismissedAt.current = null
    const visible = next && next.start !== dismissedAt.current ? next : null
    setTrigger(visible)
    if (visible?.query !== trigger?.query || visible?.start !== trigger?.start) setActiveIndex(0)
  }

  function selectCommand(command: Command) {
    const field = textareaRef.current
    if (!field || disabled || composing.current) return
    const current = findTrigger(field)
    if (!current || current.start !== triggerStart) return

    const indent = (text: string) => text.replaceAll('\n', `\n${current.indentation}`)
    const before = indent(command.before)
    const selection = command.selection ?? ''
    const updated = field.value.slice(0, current.start) + before + selection + indent(command.after ?? '') + field.value.slice(current.end)
    if (updated.length > field.maxLength) return

    const start = current.start + before.length
    nextSelection.current = { start, end: start + selection.length }
    setTrigger(null)
    field.focus()
    onChange(updated)
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composing.current) {
      if (event.key === 'Escape') event.stopPropagation()
      return
    }
    if (!activeCommand || event.altKey || event.ctrlKey || event.metaKey) return
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        if (event.shiftKey) break
        event.preventDefault()
        const direction = event.key === 'ArrowDown' ? 1 : -1
        setActiveIndex(index => (index + direction + matching.length) % matching.length)
        break
      }
      case 'Enter':
        if (event.shiftKey) break
        event.preventDefault()
        selectCommand(activeCommand)
        break
      case 'Escape':
        event.preventDefault()
        event.stopPropagation()
        dismissedAt.current = triggerStart ?? null
        setTrigger(null)
        break
    }
  }

  useLayoutEffect(() => {
    const selection = nextSelection.current
    if (selection) {
      nextSelection.current = null
      textareaRef.current?.setSelectionRange(selection.start, selection.end)
    }
  }, [textareaRef, value])

  useLayoutEffect(() => {
    const field = textareaRef.current
    const mirror = mirrorRef.current
    const marker = markerRef.current
    const menu = menuRef.current
    if (!field || !mirror || !marker || !menu) return
    const scrollArea = field.closest('.editor-scroll')
    const viewport = window.visualViewport
    const position = () => {
      // Textarea contents are not DOM nodes. The mirror accounts for wrapped lines and internal scrolling.
      const style = getComputedStyle(field)
      mirror.style.width = `${field.clientWidth}px`
      mirror.style.font = style.font
      mirror.style.letterSpacing = style.letterSpacing
      mirror.style.tabSize = style.tabSize

      const fieldBounds = field.getBoundingClientRect()
      const scrollBounds = scrollArea?.getBoundingClientRect()
      const visibleTop = Math.max(scrollBounds?.top ?? 0, viewport?.offsetTop ?? 0)
      const visibleBottom = Math.min(scrollBounds?.bottom ?? window.innerHeight, (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight))
      const gap = 6
      const lineTop = fieldBounds.top + marker.offsetTop - field.scrollTop
      const lineBottom = lineTop + marker.offsetHeight
      const above = Math.max(0, lineTop - gap - visibleTop)
      const below = Math.max(0, visibleBottom - lineBottom - gap)
      const targetHeight = Math.min(256, menu.scrollHeight + 2)
      const openAbove = below < targetHeight && above > below
      const available = openAbove ? above : below
      const height = Math.min(targetHeight, Math.max(0, visibleBottom - visibleTop - gap), Math.max(72, available))
      const top = openAbove ? lineTop - height - gap : lineBottom + gap
      menu.style.maxHeight = `${height}px`
      menu.style.top = `${Math.min(Math.max(top, visibleTop), visibleBottom - height) - fieldBounds.top}px`
      menu.style.visibility = fieldBounds.bottom > visibleTop && fieldBounds.top < visibleBottom && height > 0 ? '' : 'hidden'
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(field)
    field.addEventListener('scroll', position)
    scrollArea?.addEventListener('scroll', position)
    window.addEventListener('resize', position)
    viewport?.addEventListener('resize', position)
    viewport?.addEventListener('scroll', position)
    return () => {
      observer.disconnect()
      field.removeEventListener('scroll', position)
      scrollArea?.removeEventListener('scroll', position)
      window.removeEventListener('resize', position)
      viewport?.removeEventListener('resize', position)
      viewport?.removeEventListener('scroll', position)
    }
  }, [matching.length, textareaRef, triggerStart])

  useLayoutEffect(() => {
    const menu = menuRef.current
    const option = menu?.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!menu || !option) return
    if (option.offsetTop < menu.scrollTop) menu.scrollTop = option.offsetTop
    else if (option.offsetTop + option.offsetHeight > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = option.offsetTop + option.offsetHeight - menu.clientHeight
    }
  }, [activeCommand])

  return <div className="markdown-composer">
    <textarea ref={textareaRef} aria-label="메모 내용" className="editor-body"
      aria-autocomplete="list" aria-controls={activeCommand ? menuId : undefined}
      aria-activedescendant={activeCommand ? `${menuId}-${activeCommand.id}` : undefined}
      placeholder={'떠오른 생각, 기억할 문장, 놓치기 아까운 링크.\n무엇이든 편하게 적어두세요.\n\n줄 앞에서 /를 입력하면 Markdown 명령을 고를 수 있어요.'}
      value={value} maxLength={500_000} disabled={disabled}
      onChange={event => {
        onChange(event.currentTarget.value)
        if (!composing.current) updateTrigger(event.currentTarget)
      }}
      onSelect={event => { if (trigger && !composing.current) updateTrigger(event.currentTarget) }}
      onBlur={() => setTrigger(null)}
      onCompositionStart={() => { composing.current = true }}
      onCompositionEnd={event => { composing.current = false; updateTrigger(event.currentTarget) }}
      onKeyDown={keyDown} />
    {activeCommand && <>
      <div ref={mirrorRef} className="markdown-caret-mirror" aria-hidden="true">
        {value.slice(0, triggerStart)}<span ref={markerRef}>/</span>
      </div>
      <div ref={menuRef} className="markdown-command-menu" role="listbox" aria-label="Markdown 명령" id={menuId}>
        {matching.map((command, index) => <div key={command.id} id={`${menuId}-${command.id}`}
          className="markdown-command-option" role="option" aria-selected={index === activeIndex}
          onMouseMove={() => setActiveIndex(index)} onMouseDown={event => event.preventDefault()} onClick={() => selectCommand(command)}>
          <command.Icon size={18} aria-hidden="true" />{command.label}
        </div>)}
      </div>
    </>}
  </div>
}
