import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import {
  Code, FileText, Heading1, Heading2, Heading3, Link, List, ListOrdered, Minus, Notebook, Quote, Search, SquareCheck, Table2,
  type LucideIcon,
} from 'lucide-react'
import { formatNoteLink } from '../lib/note-links'
import './MarkdownComposer.css'

export interface LinkableNote {
  id: string
  label: string
  searchText?: string
}

interface Props {
  value: string
  onChange: (value: string) => void
  disabled: boolean
  textareaRef: RefObject<HTMLTextAreaElement | null>
  linkableNotes: readonly LinkableNote[]
}

type Command = {
  id: string
  label: string
  aliases: string[]
  Icon: LucideIcon
} & ({ before: string; selection?: string; after?: string } | { linkNote: true })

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
  { id: 'note-link', label: '메모 연결', aliases: ['note', 'note link', 'internal link', '메모 링크', '노트 링크', '내부 링크'], Icon: Notebook, linkNote: true },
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

export function MarkdownComposer({ value, onChange, disabled, textareaRef, linkableNotes }: Props) {
  const menuId = useId()
  const menuRef = useRef<HTMLDivElement>(null)
  const mirrorRef = useRef<HTMLDivElement>(null)
  const markerRef = useRef<HTMLSpanElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  const dismissedAt = useRef<number | null>(null)
  const nextSelection = useRef<{ start: number; end: number } | null>(null)
  const [trigger, setTrigger] = useState<Trigger | null>(null)
  const [linkTrigger, setLinkTrigger] = useState<Trigger | null>(null)
  const [noteQuery, setNoteQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const pickingNote = Boolean(linkTrigger && !disabled)
  const matchingCommands = trigger && !pickingNote && !disabled
    ? commands.filter(command => [command.label, ...command.aliases].some(word => word.toLowerCase().includes(trigger.query)))
    : []
  const matchingNotes = useMemo(() => {
    if (!pickingNote) return []
    const query = noteQuery.trim().normalize('NFC').toLowerCase()
    if (!query) return linkableNotes
    const terms = query.split(/\s+/)
    return linkableNotes.filter(note => {
      const words = `${note.label} ${note.searchText ?? ''}`.normalize('NFC').toLowerCase()
      return terms.every(term => words.includes(term))
    })
  }, [pickingNote, noteQuery, linkableNotes])
  const options = pickingNote
    ? matchingNotes.map(note => ({ id: note.id, label: note.label, Icon: FileText, select: () => selectNote(note) }))
    : matchingCommands.map(command => ({ ...command, select: () => selectCommand(command) }))
  const selectedIndex = Math.min(activeIndex, options.length - 1)
  const activeOption = options[selectedIndex]
  const activeOptionId = activeOption && `${menuId}-${activeOption.id}`
  const optionCount = options.length
  const anchorStart = linkTrigger?.start ?? trigger?.start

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
    if (!current || current.start !== trigger?.start) return
    if ('linkNote' in command) {
      setTrigger(null)
      setLinkTrigger(current)
      setNoteQuery('')
      setActiveIndex(0)
      return
    }

    const indent = (text: string) => text.replaceAll('\n', `\n${current.indentation}`)
    insert(field, current, indent(command.before), command.selection, indent(command.after ?? ''))
  }

  function selectNote(note: LinkableNote) {
    const field = textareaRef.current
    if (!field || !linkTrigger || disabled || composing.current) return
    insert(field, linkTrigger, formatNoteLink(note.id, note.label))
  }

  function insert(field: HTMLTextAreaElement, current: Trigger, before: string, selection = '', after = '') {
    const updated = field.value.slice(0, current.start) + before + selection + after + field.value.slice(current.end)
    if (updated.length > field.maxLength) return

    const start = current.start + before.length
    nextSelection.current = { start, end: start + selection.length }
    setTrigger(null)
    setLinkTrigger(null)
    field.focus({ preventScroll: true })
    onChange(updated)
  }

  function keyDown(event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composing.current) {
      if (event.key === 'Escape') event.stopPropagation()
      return
    }
    if ((!pickingNote && !activeOption) || event.altKey || event.ctrlKey || event.metaKey) return
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        if (event.shiftKey || !optionCount) break
        event.preventDefault()
        const direction = event.key === 'ArrowDown' ? 1 : -1
        setActiveIndex((selectedIndex + direction + optionCount) % optionCount)
        break
      }
      case 'Enter':
        if (event.shiftKey) break
        event.preventDefault()
        activeOption?.select()
        break
      case 'Escape':
        event.preventDefault()
        event.stopPropagation()
        dismissedAt.current = anchorStart ?? null
        setTrigger(null)
        if (linkTrigger) {
          setLinkTrigger(null)
          textareaRef.current?.focus({ preventScroll: true })
          textareaRef.current?.setSelectionRange(linkTrigger.end, linkTrigger.end)
        }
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
    const menu = menuRef.current
    if (!pickingNote || !menu) return
    menu.scrollTop = 0
    searchRef.current?.focus({ preventScroll: true })
  }, [pickingNote])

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
      const height = Math.min(targetHeight, Math.max(0, visibleBottom - visibleTop - gap), Math.max(pickingNote ? 104 : 72, available))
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
  }, [optionCount, textareaRef, anchorStart, pickingNote])

  useLayoutEffect(() => {
    const menu = menuRef.current
    const option = menu?.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!menu || !option) return
    const searchHeight = searchRef.current?.parentElement?.offsetHeight ?? 0
    if (option.offsetTop < menu.scrollTop + searchHeight) menu.scrollTop = option.offsetTop - searchHeight
    else if (option.offsetTop + option.offsetHeight > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = option.offsetTop + option.offsetHeight - menu.clientHeight
    }
  }, [activeOptionId, pickingNote])

  return <div className="markdown-composer">
    <textarea ref={textareaRef} aria-label="메모 내용" className="editor-body"
      aria-autocomplete="list" aria-controls={!pickingNote && activeOption ? menuId : undefined}
      aria-activedescendant={pickingNote ? undefined : activeOptionId}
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
    {(pickingNote || activeOption) && <>
      <div ref={mirrorRef} className="markdown-caret-mirror" aria-hidden="true">
        {value.slice(0, anchorStart)}<span ref={markerRef}>/</span>
      </div>
      <div ref={menuRef} className={`markdown-command-menu${pickingNote ? ' markdown-link-menu' : ''}`}
        onMouseDown={event => { if (event.target !== searchRef.current) event.preventDefault() }}>
        {pickingNote && <div className="markdown-link-search">
          <Search size={16} aria-hidden="true" />
          <input ref={searchRef} type="search" aria-label="연결할 메모 검색" placeholder="연결할 메모 검색" value={noteQuery}
            aria-autocomplete="list" aria-controls={menuId} aria-activedescendant={activeOptionId}
            autoComplete="off" enterKeyHint="go"
            onChange={event => {
              setNoteQuery(event.currentTarget.value)
              setActiveIndex(0)
              if (menuRef.current) menuRef.current.scrollTop = 0
            }}
            onBlur={() => setLinkTrigger(null)}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }}
            onKeyDown={keyDown} />
        </div>}
        <div role="listbox" aria-label={pickingNote ? '연결할 메모' : 'Markdown 명령'} id={menuId}>
          {options.map((option, index) => <div key={option.id} id={`${menuId}-${option.id}`}
            className="markdown-command-option" role="option" aria-selected={index === selectedIndex}
            onMouseMove={() => setActiveIndex(index)} onClick={option.select}>
            <option.Icon size={18} aria-hidden="true" /><span>{option.label}</span>
          </div>)}
        </div>
        {pickingNote && !optionCount && <p className="markdown-link-empty" role="status">
          {linkableNotes.length ? '검색 결과가 없어요.' : '연결할 메모가 없어요.'}
        </p>}
      </div>
    </>}
  </div>
}
