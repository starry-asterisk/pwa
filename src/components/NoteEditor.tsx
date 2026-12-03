import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type MouseEvent, type Ref } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { Check, ChevronDown, ChevronLeft, ChevronRight, Download, Eye, ImagePlus, LoaderCircle, Maximize2, Minimize2, Pencil, Pin, RotateCcw, Share2, Trash2, X } from 'lucide-react'
import { attachFiles, db, formatBytes, removeAttachment, updateNote } from '../lib/db'
import { downloadBlob, downloadImageAsPng, optimizeImage } from '../lib/media'
import { DraftSaveQueue } from '../lib/editor-save'
import type { Attachment, Note, NoteOpenSize } from '../types'
import ImageView, { VideoView } from './ImageView'
import Markdown from './Markdown'
import { MarkdownComposer, type LinkableNote } from './MarkdownComposer'
import ShareDialog from './ShareDialog'
import './NoteEditor.css'

export type NoteEditorMode = 'read' | 'edit'
export type NoteEditorHandle = { requestClose: () => void | Promise<void>; flushDraft: () => Promise<void> }
interface NoteNeighbor { id: string; title: string }
interface Props {
  note: Note
  initialMode?: NoteEditorMode
  initialSize: NoteOpenSize
  noteNavigation?: { previous: NoteNeighbor | null; next: NoteNeighbor | null }
  onOpenNeighbor: (id: string, size: NoteOpenSize) => Promise<void>
  linkableNotes: readonly LinkableNote[]
  onOpenLinkedNote: (id: string) => Promise<void>
  onClose: (tagValue?: string) => void
  onPurge: (note: Note) => void
  purgeDialogOpen: boolean
  notify: (message: string) => void
  ref?: Ref<NoteEditorHandle>
}
export default function NoteEditor({ note, initialMode = 'read', initialSize, noteNavigation, onOpenNeighbor, linkableNotes, onOpenLinkedNote, onClose, onPurge, purgeDialogOpen, notify, ref }: Props) {
  // App supplies the initial snapshot after waiting for active synchronization.
  // Only metadata follows IndexedDB changes; the user's draft remains local here.
  const liveNote = useLiveQuery(async () => (await db.notes.get(note.id)) ?? null, [note.id], note)
  const currentNote = liveNote ?? note
  const stillImages = currentNote.attachments.filter(attachment => attachment.mime === 'image/webp')
  const [title, setTitle] = useState(note.title)
  const [body, setBody] = useState(note.body)
  const [tagText, setTagText] = useState(note.tags.join(', '))
  const [mode, setMode] = useState(initialMode)
  const [expanded, setExpanded] = useState(initialSize === 'maximized')
  const isEditing = mode === 'edit' && !currentNote.deletedAt
  const [saved, setSaved] = useState(true)
  const [processing, setProcessing] = useState(false)
  const [closing, setClosing] = useState(false)
  const [lossless, setLossless] = useState(false)
  const [resize, setResize] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [lightbox, setLightbox] = useState<Attachment | null>(null)
  const [shareTarget, setShareTarget] = useState<{ imageId?: string } | null>(null)
  const dialogRef = useRef<HTMLElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const titleRef = useRef<HTMLInputElement>(null)
  const bodyRef = useRef<HTMLTextAreaElement>(null)
  const editFocus = useRef<'title' | 'body'>(note.title || note.body ? 'body' : 'title')
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const draft = useRef({ title, body, tags: note.tags })
  const mounted = useRef(true)
  const removed = useRef(false)
  const processingRef = useRef(false)
  const closingRef = useRef(false)
  const saves = useRef<DraftSaveQueue<typeof draft.current> | null>(null)
  if (!saves.current) saves.current = new DraftSaveQueue(draft.current,
    content => updateNote(note.id, content),
    () => { if (mounted.current) setSaved(!saves.current!.unsettled) })
  useLayoutEffect(() => {
    const previous = document.activeElement
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])
  useLayoutEffect(() => {
    if (!isEditing) {
      dialogRef.current?.focus({ preventScroll: true })
      return
    }
    const input = editFocus.current === 'title' ? titleRef.current : bodyRef.current
    input?.focus()
  }, [isEditing])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      clearTimeout(timeout.current)
      // Account changes or navigation can unmount before the debounce fires.
      if (!removed.current) void flush().catch(() => {})
    }
  }, [])
  useEffect(() => {
    if (liveNote !== null) return
    removed.current = true
    onClose()
  }, [liveNote, onClose])
  async function flush(): Promise<void> {
    clearTimeout(timeout.current)
    try {
      await saves.current!.flush()
    } catch (error) {
      if (mounted.current) setSaved(false)
      notify(error instanceof Error ? error.message : '저장하지 못했습니다. 저장공간을 확인해 주세요.')
      throw error
    }
  }
  function changed(next: { title?: string; body?: string; tags?: string[] }) {
    if (closingRef.current) return
    draft.current = { ...draft.current, ...next }
    saves.current!.update(draft.current)
    clearTimeout(timeout.current)
    timeout.current = setTimeout(() => { void flush().catch(() => {}) }, 450)
  }
  useEffect(() => {
    const saveWhenHidden = () => { if (document.visibilityState === 'hidden') void flush().catch(() => {}) }
    const beforeLeave = (event: BeforeUnloadEvent) => {
      if (saves.current!.unsettled || processingRef.current) {
        event.preventDefault()
        event.returnValue = ''
        void flush().catch(() => {})
      }
    }
    document.addEventListener('visibilitychange', saveWhenHidden)
    window.addEventListener('beforeunload', beforeLeave)
    return () => { document.removeEventListener('visibilitychange', saveWhenHidden); window.removeEventListener('beforeunload', beforeLeave) }
  }, [])
  function edit(focus?: 'title' | 'body') {
    if (currentNote.deletedAt || processingRef.current || closingRef.current || shareTarget || lightbox || purgeDialogOpen) return
    editFocus.current = focus ?? (draft.current.title || draft.current.body ? 'body' : 'title')
    setMode('edit')
  }
  function editOnDoubleClick(event: MouseEvent<HTMLDivElement>) {
    if (event.button !== 0 || !(event.target instanceof Element)
      || event.target.closest('.editor-images, a, button, input, textarea, select, summary, [contenteditable]')) return
    edit(event.target.closest('.editor-read-title') ? 'title' : 'body')
  }
  async function openFromReader(action: () => Promise<void>) {
    if (processingRef.current || closingRef.current || shareTarget || lightbox || purgeDialogOpen) return
    closingRef.current = true
    setClosing(true)
    try { await action() } finally {
      closingRef.current = false
      if (mounted.current) setClosing(false)
    }
  }
  async function close(tagValue?: string) {
    if (processingRef.current || closingRef.current) return
    closingRef.current = true
    setClosing(true)
    try { await flush(); onClose(tagValue) } catch { /* flush already surfaced the storage error. */ } finally {
      closingRef.current = false
      if (mounted.current) setClosing(false)
    }
  }
  useImperativeHandle(ref, () => ({ flushDraft: flush, requestClose: () => {
    if (shareTarget) setShareTarget(null)
    else if (lightbox) setLightbox(null)
    else return close()
  } }))
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (shareTarget || purgeDialogOpen || event.defaultPrevented || event.isComposing) return
      if (event.key === 'Tab') {
        const scope = lightbox ? dialogRef.current?.querySelector('.lightbox') : dialogRef.current
        const items = Array.from(scope?.querySelectorAll<HTMLElement>('button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([hidden]), textarea:not([disabled]), summary, a[href], video[controls]') || []).filter(item => item.getClientRects().length > 0)
        const first = items[0], last = items[items.length - 1]
        const active = document.activeElement
        const outsideControls = !scope?.contains(active) || active === scope
        if (event.shiftKey && (active === first || outsideControls)) { event.preventDefault(); last?.focus() }
        else if (!event.shiftKey && (active === last || outsideControls)) { event.preventDefault(); first?.focus() }
      }
      if (event.key === 'Escape') { if (lightbox) setLightbox(null); else void close() }
      if ((event.ctrlKey || event.metaKey) && event.key === 's') { event.preventDefault(); void flush().catch(() => {}) }
    }
    document.addEventListener('keydown', keydown)
    return () => document.removeEventListener('keydown', keydown)
  })
  async function addFiles(files: File[]) {
    if (!isEditing || processingRef.current || closingRef.current || currentNote.deletedAt || !files.length) return
    if (files.length > 10) { notify('이미지는 한 번에 10장까지 추가할 수 있어요.'); return }
    if (currentNote.attachments.length + files.length > 100) { notify('메모 한 개에는 첨부 파일을 100개까지 담을 수 있어요.'); return }
    processingRef.current = true
    setProcessing(true)
    try {
      await flush()
      const images = []
      for (const file of files) {
        images.push(await optimizeImage(file, { lossless: lossless || file.type === 'image/png', ...(resize ? { maxDimension: 2560 } : {}) }))
      }
      await attachFiles(note.id, images)
      notify(`${images.length}장의 이미지를 WebP로 저장했어요.`)
    } catch (error) { notify(error instanceof Error ? error.message : '이미지를 저장하지 못했습니다.') }
    finally { processingRef.current = false; if (mounted.current) setProcessing(false) }
  }
  async function download(image: Attachment) {
    try {
      const stored = await db.images.get(image.id)
      if (!stored) throw new Error('첨부 파일이 아직 이 기기에 없습니다. 동기화한 뒤 다시 시도해 주세요.')
      if (stored.mime === 'video/mp4') downloadBlob(stored.blob, stored.name)
      else await downloadImageAsPng({ ...stored, mime: stored.mime })
    } catch (error) { notify(error instanceof Error ? error.message : '다운로드하지 못했습니다.') }
  }
  async function trash() {
    if (processingRef.current || closingRef.current) return
    closingRef.current = true
    setClosing(true)
    try {
      await flush()
      await updateNote(note.id, { deletedAt: currentNote.deletedAt ? null : new Date().toISOString(), pinned: currentNote.deletedAt ? currentNote.pinned : false })
      notify(currentNote.deletedAt ? '메모를 다시 꺼냈어요.' : '메모를 휴지통으로 옮겼어요.')
      onClose()
    } catch (error) { notify(error instanceof Error ? error.message : '메모를 이동하지 못했습니다.') }
    finally { closingRef.current = false; if (mounted.current) setClosing(false) }
  }
  const expandLabel = expanded ? '메모 화면 원래 크기로' : '메모 화면 최대화'
  const readerNavigation = !isEditing ? noteNavigation : undefined
  const navigationBlocked = closing || processing || Boolean(shareTarget || lightbox) || purgeDialogOpen
  return <div className={`modal-backdrop editor-backdrop${expanded ? ' editor-expanded' : ''}`} onMouseDown={event => { if (event.target === event.currentTarget) void close() }}>
    <section
      ref={dialogRef}
      className="editor-dialog"
      role="dialog"
      aria-modal="true"
      aria-label={isEditing ? '메모 편집' : '메모 읽기'}
      tabIndex={-1}
      onDrop={event => { event.preventDefault(); setDragging(false); void addFiles(Array.from(event.dataTransfer.files)) }}
      onDragOver={event => { event.preventDefault(); if (isEditing) setDragging(true) }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false) }}
      onPaste={event => {
        if (!isEditing) return
        const files = Array.from(event.clipboardData.files)
        if (files.length) { event.preventDefault(); void addFiles(files) }
      }}
    >
      <div className="editor-toolbar">
        <div className="saved-state">{saved ? <Check size={15} /> : <LoaderCircle size={15} className="spin" />}<span>{saved ? '이 기기에 저장됨' : '저장 중'}</span></div>
        <div className="toolbar-actions">
          <button className="icon-button editor-share-button" title="공유" aria-label="메모 공유" disabled={closing || processing || (!title.trim() && !body.trim() && !stillImages.length)} onClick={() => { void flush().catch(() => {}); setShareTarget({}) }}><Share2 size={18} /></button>
          {!currentNote.deletedAt && <button className={`icon-button ${currentNote.pinned ? 'selected' : ''}`} title={currentNote.pinned ? '고정 해제' : '메모 고정'} aria-label={currentNote.pinned ? '고정 해제' : '메모 고정'} disabled={closing || processing} onClick={() => void updateNote(note.id, { pinned: !currentNote.pinned }).catch(error => notify(error.message))}><Pin size={18} /></button>}
          {isEditing
            ? <button className="icon-button" title="미리보기" aria-label="미리보기" disabled={closing || processing} onClick={() => setMode('read')}><Eye size={19} /></button>
            : !currentNote.deletedAt && <button className="button small editor-edit-button" disabled={closing || processing} onClick={() => edit()}><Pencil size={15} aria-hidden="true" />편집</button>}
          <button className="icon-button" title={currentNote.deletedAt ? '메모 복원' : '휴지통으로 이동'} aria-label={currentNote.deletedAt ? '메모 복원' : '휴지통으로 이동'} disabled={closing || processing} onClick={() => void trash()}>{currentNote.deletedAt ? <RotateCcw size={18} /> : <Trash2 size={18} />}</button>
          <span className="toolbar-divider" />
          <button type="button" className="icon-button editor-maximize" title={expandLabel} aria-label={expandLabel} disabled={closing} onClick={() => setExpanded(value => !value)}>
            {expanded ? <Minimize2 size={18} aria-hidden="true" /> : <Maximize2 size={18} aria-hidden="true" />}
          </button>
          <button className="button small primary" onClick={() => void close()} disabled={processing || closing}>{closing ? '저장 중' : '완료'}</button>
        </div>
      </div>
      {currentNote.deletedAt && <div className="trash-notice">
        <span>휴지통에 있는 메모입니다. 복원하면 다시 편집할 수 있어요.</span>
        <button className="button small danger" type="button" disabled={closing || processing} onClick={() => onPurge(currentNote)}>
          <Trash2 size={16} aria-hidden="true" />영구 삭제
        </button>
      </div>}
      <div className="editor-scroll" onDoubleClick={isEditing ? undefined : editOnDoubleClick}>
        {isEditing
          ? <input ref={titleRef} className="editor-title" aria-label="메모 제목" placeholder="어떤 생각을 담아둘까요?" maxLength={200} value={title} disabled={closing} onChange={event => { setTitle(event.target.value); changed({ title: event.target.value }) }} />
          : <h2 className="editor-title editor-read-title">{title.trim() || '제목 없는 메모'}</h2>}
        <div className="editor-date">{new Intl.DateTimeFormat('ko', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' }).format(new Date(note.createdAt))}<span>·</span>나만의 메모</div>
        {isEditing
          ? <MarkdownComposer textareaRef={bodyRef} value={body} disabled={closing} linkableNotes={linkableNotes} onChange={value => { setBody(value); changed({ body: value }) }} />
          : <div className="editor-preview editor-read-body">{body.trim() ? <Markdown text={body} onOpenLinkedNote={id => openFromReader(() => onOpenLinkedNote(id))} /> : !currentNote.attachments.length && <p className="muted">아직 적어둔 내용이 없어요.</p>}</div>}
        {currentNote.attachments.length > 0 && <div className="editor-images">{currentNote.attachments.map(image => <div className={image.mime === 'video/mp4' ? 'editor-image editor-video' : 'editor-image'} key={image.id}>
          {image.mime === 'video/mp4' ? <VideoView video={image} /> : <button className="image-open" aria-label={`${image.name} 크게 보기`} onClick={() => setLightbox(image)}><ImageView image={image} /></button>}
          <div className="image-caption"><span title={image.name}>{image.name}<small>{formatBytes(image.size)} · {image.mime === 'video/mp4' ? 'MP4' : 'WebP'}</small></span>{image.mime === 'image/webp' && <button className="icon-button" title="이미지 공유" aria-label={`${image.name} 공유`} disabled={closing || processing} onClick={() => { void flush().catch(() => {}); setShareTarget({ imageId: image.id }) }}><Share2 size={16} /></button>}<button className="icon-button" title={image.mime === 'video/mp4' ? 'MP4로 다운로드' : 'PNG로 다운로드'} aria-label={`${image.name} ${image.mime === 'video/mp4' ? 'MP4' : 'PNG'}로 다운로드`} onClick={() => void download(image)}><Download size={16} /></button>{isEditing && <button className="icon-button" title="첨부 파일 제거" aria-label={`${image.name} 제거`} disabled={closing || processing} onClick={() => void removeAttachment(note.id, image.id).catch(error => notify(error.message))}><X size={16} /></button>}</div>
        </div>)}</div>}
        {isEditing ? <>
          <div className={`attachment-drop ${dragging ? 'dragging' : ''}`}>
            <button className="attachment-add" onClick={() => inputRef.current?.click()} disabled={processing || closing}>{processing ? <LoaderCircle className="spin" size={21} /> : <ImagePlus size={21} />}<span>{processing ? '이미지를 가볍게 만드는 중…' : '이미지를 놓거나, 눌러서 추가하세요'}<small>붙여넣기도 가능해요 · PNG / JPG / WebP</small></span></button>
            <details className="image-options"><summary>저장 옵션 <ChevronDown size={14} /></summary><label><input type="checkbox" checked={lossless} onChange={event => setLossless(event.target.checked)} />사진도 무손실로 저장</label><label><input type="checkbox" checked={resize} onChange={event => setResize(event.target.checked)} />긴 변 2,560px로 줄이기</label><p>PNG는 항상 무손실로 저장합니다. 기본 해상도는 유지해요.</p></details>
          </div>
          <label className="tag-input"><span>#</span><input aria-label="태그" placeholder="태그를 쉼표로 구분해 추가" value={tagText} maxLength={600} disabled={closing} onChange={event => { setTagText(event.target.value); changed({ tags: [...new Set(event.target.value.split(',').map(tag => tag.trim().replace(/^#/, '').slice(0, 40)).filter(Boolean))].slice(0, 20) }) }} /></label>
        </> : draft.current.tags.length > 0 && <ul className="note-tags editor-read-tags" aria-label="태그">
          {draft.current.tags.map(tag => <li key={tag}>
            <button type="button" disabled={closing || processing || Boolean(shareTarget) || Boolean(lightbox) || purgeDialogOpen} onClick={() => void close(tag)}>#{tag}</button>
          </li>)}
        </ul>}
      </div>
      {(isEditing || stillImages.length > 0) && <footer className={`editor-footer${readerNavigation ? ' editor-footer-with-navigation' : ''}`}><span>{isEditing ? '생각은 자유롭게, 저장은 자동으로.' : null}</span><span>이미지는 WebP · 다운로드는 PNG</span></footer>}
      {readerNavigation && <nav className="editor-note-navigation" aria-label="메모 탐색">
        {[
          { direction: 'previous', label: '이전 메모', neighbor: readerNavigation.previous, Icon: ChevronLeft },
          { direction: 'next', label: '다음 메모', neighbor: readerNavigation.next, Icon: ChevronRight },
        ].map(({ direction, label, neighbor, Icon }) => {
          const buttonLabel = neighbor ? `${label}: ${neighbor.title}` : label
          return <button key={direction} type="button" className={`editor-note-neighbor ${direction}`} aria-label={buttonLabel}
            title={neighbor ? buttonLabel : undefined} disabled={navigationBlocked || !neighbor}
            onClick={() => { if (neighbor) void openFromReader(() => onOpenNeighbor(neighbor.id, expanded ? 'maximized' : 'normal')) }}>
            <Icon size={18} aria-hidden="true" />
            <span className="editor-note-neighbor-copy">
              <span>{label}</span>
              {neighbor && <strong>{neighbor.title}</strong>}
            </span>
          </button>
        })}
      </nav>}
      {isEditing && <input ref={inputRef} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden aria-label="이미지 파일 선택" onChange={event => { void addFiles(Array.from(event.target.files || [])); event.target.value = '' }} />}
      {isEditing && dragging && <div className="editor-drag-overlay"><ImagePlus size={40} /><strong>여기에 놓으면 메모에 담겨요</strong></div>}
      {lightbox && <div className="lightbox" role="dialog" aria-modal="true" aria-label="이미지 크게 보기" onClick={() => setLightbox(null)}><button className="lightbox-close icon-button" aria-label="이미지 닫기" onClick={() => setLightbox(null)}><X /></button><ImageView image={lightbox} /><button className="button" onClick={event => { event.stopPropagation(); void download(lightbox) }}><Download size={17} />PNG로 다운로드</button></div>}
      {shareTarget && <ShareDialog title={title} body={body} images={stillImages} initialImageId={shareTarget.imageId} onClose={() => setShareTarget(null)} notify={notify} />}
    </section>
  </div>
}
