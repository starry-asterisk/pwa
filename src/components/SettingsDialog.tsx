import { useEffect, useId, useRef, useState, type FormEvent, type MouseEvent } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { LocalOwner } from '../lib/offline-owner'
import type { DesktopAgent } from '../lib/useDesktopAgent'
import { Bell, Check, Cloud, Download, HardDrive, LogOut, Mail, RefreshCw, Save, ShieldCheck, Upload, X } from 'lucide-react'
import { version } from '../../package.json'
import type { CloudConfig, NoteOpenSize } from '../types'
import { db, formatBytes, requestDurableStorage } from '../lib/db'
import { exportBackup, importBackup } from '../lib/backup'
import { sendMagicLink } from '../lib/cloud'
import { disablePush, enablePush, preparePush, supportsPush, verifyPushRegistration, type PushEnrollmentStage, type PushPreparation } from '../lib/notifications'
import ThemeSettings from './ThemeSettings'
import './SettingsDialog.css'

interface Props {
  config: CloudConfig
  client: SupabaseClient | null
  user: LocalOwner | null
  authenticated: boolean
  onSignOut: () => Promise<void>
  onSaveConfig: (config: CloudConfig | null) => Promise<void>
  onClose: () => void
  notify: (message: string) => void
  onSync: () => Promise<void>
  onAdopt: () => Promise<void>
  onWindowsCapture?: (file: File) => void
  desktopAgent?: DesktopAgent
  initialSection?: 'desktop-agent'
  syncing: boolean
  noteOpenSize: NoteOpenSize
  onNoteOpenSizeChange: (size: NoteOpenSize) => void
}

type Tab = 'general' | 'sync' | 'notifications'
const tabs = [
  { id: 'general' as const, label: '일반', icon: HardDrive },
  { id: 'sync' as const, label: '동기화', icon: Cloud },
  { id: 'notifications' as const, label: '알림', icon: Bell },
]
type PushServerStatus = 'unknown' | 'checking' | 'registered' | 'missing' | 'unavailable' | 'error'
interface PushContext { client: SupabaseClient | null; ownerId: string | null; authenticated: boolean; online: boolean }
const pushStageLabels: Record<PushEnrollmentStage, string> = {
  permission: '알림 권한 확인 중…', browser: '브라우저 알림 준비 중…',
  server: '서버에 기기 등록 중…', verify: '서버 등록 확인 중…',
}
const buildRevision: string | undefined = import.meta.env.VITE_PWA_REVISION

export default function SettingsDialog({ config, client, user, authenticated, onSignOut, onSaveConfig, onClose, notify, onSync, onAdopt, onWindowsCapture, desktopAgent, initialSection, syncing, noteOpenSize, onNoteOpenSizeChange }: Props) {
  const dialogId = useId()
  const dialog = useRef<HTMLElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const captureInput = useRef<HTMLInputElement>(null)
  const desktopSection = useRef<HTMLElement>(null)
  const showedInitialSection = useRef(false)
  const desktopPairAttempt = useRef<AbortController | null>(null)
  const close = useRef(dismiss)
  close.current = dismiss
  const [tab, setTab] = useState<Tab>('general')
  const [draft, setDraft] = useState(config)
  const [desktopPairingUrl, setDesktopPairingUrl] = useState<string | null>(null)
  const [desktopPairError, setDesktopPairError] = useState('')
  const [vapidKey, setVapidKey] = useState(config.vapidPublicKey)
  const [email, setEmail] = useState('')
  const [mailSent, setMailSent] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [persistent, setPersistent] = useState(false)
  const [localPush, setLocalPush] = useState(false)
  const [online, setOnline] = useState(navigator.onLine)
  const [pushChecking, setPushChecking] = useState(false)
  const [pushStage, setPushStage] = useState<PushEnrollmentStage | null>(null)
  const [pushError, setPushError] = useState('')
  const pushErrorSource = useRef<'prepare' | 'verify' | 'mutation' | null>(null)
  const [pushServer, setPushServer] = useState<{ client: SupabaseClient | null; ownerId: string | null; status: PushServerStatus }>({ client: null, ownerId: null, status: 'unknown' })
  const preparedPush = useRef<PushPreparation | null>(null)
  const pushSequence = useRef(0)
  const pushAlive = useRef(true)
  const pushJob = useRef<symbol | null>(null)
  const refreshPush = useRef<(clearError?: boolean) => Promise<void>>(async () => {})
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(
    typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
  )
  const pushSupported = supportsPush()
  const pairingLink = desktopPairingUrl ?? desktopAgent?.pairingUrl
  const occupied = busy !== null || desktopPairingUrl !== null
  const ownerId = user?.id ?? null
  const pushContext = useRef<PushContext>({ client, ownerId, authenticated, online })
  pushContext.current = { client, ownerId, authenticated, online }
  const pushServerStatus = pushServer.client === client && pushServer.ownerId === ownerId ? pushServer.status : 'unknown'
  const pushRegistered = pushServerStatus === 'registered' && localPush && permission === 'granted' && authenticated && online
  const stats = useLiveQuery(() => db.transaction('r', db.notes, db.images, async () => {
    const notes = await db.notes.filter(note => note.cloudOwnerId === null
      || ownerId !== null && note.cloudOwnerId === ownerId).toArray()
    const imageIds = [...new Set(notes.flatMap(note => note.attachments.map(image => image.id)))]
    const images = (await db.images.bulkGet(imageIds)).filter(image => image !== undefined)
    return { notes: notes.filter(note => !note.deletedAt).length,
      images: images.length, imageBytes: images.reduce((sum, image) => sum + image.blob.size, 0) }
  }), [ownerId])

  useEffect(() => { setDraft(config); setVapidKey(config.vapidPublicKey) }, [config])

  useEffect(() => () => {
    const attempt = desktopPairAttempt.current
    desktopPairAttempt.current = null
    attempt?.abort()
  }, [])
  useEffect(() => {
    if (tab !== 'general') desktopPairAttempt.current?.abort()
  }, [tab])

  useEffect(() => {
    pushAlive.current = true
    void navigator.storage?.persisted?.().then(value => { if (pushAlive.current) setPersistent(value) }).catch(() => {})
    return () => { pushAlive.current = false; pushSequence.current++ }
  }, [])

  function samePushContext(context: PushContext): boolean {
    const current = pushContext.current
    return pushAlive.current && current.client === context.client && current.ownerId === context.ownerId
      && current.authenticated === context.authenticated && current.online === context.online
  }

  useEffect(() => {
    let active = true
    setPushError('')
    pushErrorSource.current = null
    const refresh = async (clearError = false) => {
      // Permission dialogs can refocus the page during enrollment; leave that operation in control.
      if (pushJob.current) return
      const sequence = ++pushSequence.current
      const context = pushContext.current
      const current = () => active && sequence === pushSequence.current && samePushContext(context)
      const setStatus = (status: PushServerStatus) => setPushServer({ client: context.client, ownerId: context.ownerId, status })
      if (clearError) { setPushError(''); pushErrorSource.current = null }
      if (typeof Notification !== 'undefined') setPermission(Notification.permission)
      setPushChecking(true)
      preparedPush.current = null
      let phase: 'prepare' | 'verify' = 'prepare'
      try {
        const prepared = await preparePush()
        if (!current()) return
        preparedPush.current = prepared
        setLocalPush(Boolean(prepared.subscription))
        if (pushErrorSource.current === 'prepare') { setPushError(''); pushErrorSource.current = null }
        if (!pushSupported || !context.client || !context.ownerId || !context.authenticated || !context.online || !navigator.onLine) {
          setStatus('unavailable')
        } else if (!prepared.subscription) {
          setStatus('missing')
        } else {
          setStatus('checking')
          phase = 'verify'
          const registered = await verifyPushRegistration(context.client, prepared.subscription, context.ownerId)
          if (!current()) return
          setStatus(registered ? 'registered' : 'missing')
          if (registered) { setPushError(''); pushErrorSource.current = null }
        }
      } catch (error) {
        if (!current()) return
        setStatus('error')
        if (pushErrorSource.current !== 'mutation') {
          pushErrorSource.current = phase
          setPushError(error instanceof Error ? error.message : '알림 등록을 확인하지 못했습니다. 다시 시도해 주세요.')
        }
      } finally { if (current()) setPushChecking(false) }
    }
    refreshPush.current = refresh
    const updateOnline = () => setOnline(navigator.onLine)
    const onFocus = () => { updateOnline(); void refresh() }
    const onWorkerChange = () => { void refresh() }
    const subscription = client?.auth.onAuthStateChange(() => { queueMicrotask(() => { if (active) void refresh() }) }).data.subscription
    void refresh()
    window.addEventListener('focus', onFocus)
    window.addEventListener('online', updateOnline)
    window.addEventListener('offline', updateOnline)
    navigator.serviceWorker?.addEventListener('controllerchange', onWorkerChange)
    return () => {
      active = false
      pushSequence.current++
      subscription?.unsubscribe()
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('online', updateOnline)
      window.removeEventListener('offline', updateOnline)
      navigator.serviceWorker?.removeEventListener('controllerchange', onWorkerChange)
    }
  }, [client, ownerId, authenticated, online, pushSupported])

  function changePush(enable: boolean) {
    const context = pushContext.current
    if (occupied || pushJob.current || !context.client || !context.ownerId || !context.authenticated || !context.online || !navigator.onLine) return
    const prepared = preparedPush.current
    if (enable && !prepared?.registration?.active) {
      pushErrorSource.current = 'prepare'
      setPushError('앱의 알림 준비를 다시 확인한 뒤 등록해 주세요.')
      return
    }
    const job = Symbol('push-change')
    pushJob.current = job
    pushSequence.current++
    setPushChecking(false)
    setPushError('')
    pushErrorSource.current = null
    setBusy(enable ? 'push-enable' : 'push-disable')
    const current = () => pushJob.current === job && samePushContext(context)
    // Do not await preparation here: subscribe/requestPermission must begin in this click.
    const operation = enable ? enablePush(context.client, config.vapidPublicKey, {
      prepared: prepared ?? undefined,
      expectedOwnerId: context.ownerId,
      onStage: stage => { if (current()) setPushStage(stage) },
    }) : disablePush(context.client, context.ownerId)
    void operation.then(() => {
      if (!current()) return
      setLocalPush(enable)
      setPushServer({ client: context.client, ownerId: context.ownerId, status: enable ? 'registered' : 'missing' })
      notify(enable ? '서버 등록을 확인했습니다. 이 기기로 새 메모 알림을 받습니다.' : '이 기기의 알림을 껐습니다.')
    }).catch((error: unknown) => {
      if (!current()) return
      const message = error instanceof Error ? error.message : '알림 설정을 변경하지 못했습니다. 다시 시도해 주세요.'
      setPushServer({ client: context.client, ownerId: context.ownerId, status: 'error' })
      pushErrorSource.current = 'mutation'
      setPushError(message)
      notify(message)
    }).finally(() => {
      if (pushJob.current !== job) return
      pushJob.current = null
      if (!pushAlive.current) return
      setBusy(null)
      setPushStage(null)
      if (typeof Notification !== 'undefined') setPermission(Notification.permission)
      void refreshPush.current()
    })
  }

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialog.current?.querySelector<HTMLButtonElement>('[data-dialog-close]')?.focus()
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); close.current(); return }
      if (event.key !== 'Tab' || !dialog.current) return
      const focusable = [...dialog.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),a[href],summary,[tabindex="0"]',
      )].filter(element => element.getClientRects().length > 0 && element.tabIndex >= 0)
      if (!focusable.length) { event.preventDefault(); dialog.current.focus(); return }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && (document.activeElement === first || !dialog.current.contains(document.activeElement))) {
        event.preventDefault(); last.focus()
      } else if (!event.shiftKey && (document.activeElement === last || !dialog.current.contains(document.activeElement))) {
        event.preventDefault(); first.focus()
      }
    }
    document.addEventListener('keydown', keydown)
    return () => { document.removeEventListener('keydown', keydown); previous?.focus() }
  }, [])

  useEffect(() => {
    if (!initialSection) { showedInitialSection.current = false; return }
    if (showedInitialSection.current) return
    if (tab !== 'general') { setTab('general'); return }
    if (desktopSection.current) {
      showedInitialSection.current = true
      desktopSection.current.scrollIntoView?.({ block: 'start' })
    }
  }, [initialSection, tab])

  function dismiss() {
    desktopPairAttempt.current?.abort()
    onClose()
  }

  function startDesktopPairing(event: MouseEvent<HTMLAnchorElement>) {
    if (!desktopAgent?.pairingUrl || occupied || desktopPairAttempt.current || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
      event.preventDefault()
      return
    }
    const attempt = new AbortController()
    desktopPairAttempt.current = attempt
    setDesktopPairingUrl(desktopAgent.pairingUrl)
    setDesktopPairError('')
    // Keep the same anchor and href through this update so its default action
    // opens the approval window using the browser's current user gesture.
    void desktopAgent.connect(attempt.signal).then(() => {
      if (!attempt.signal.aborted) notify('이 PC의 에이전트 연결이 완료됐어요.')
    }).catch(error => {
      if (!attempt.signal.aborted) setDesktopPairError(error instanceof Error ? error.message : '에이전트 연결을 완료하지 못했어요.')
    }).finally(() => {
      if (desktopPairAttempt.current === attempt) {
        desktopPairAttempt.current = null
        setDesktopPairingUrl(null)
      }
    })
  }

  async function run(name: string, action: () => Promise<unknown>, success?: string) {
    if (occupied) return
    setBusy(name)
    try {
      await action()
      if (success) notify(success)
    } catch (error) {
      notify(error instanceof Error ? error.message : '작업을 완료하지 못했습니다. 다시 시도해 주세요.')
    } finally {
      setBusy(null)
      if (typeof Notification !== 'undefined') setPermission(Notification.permission)
    }
  }

  function saveConfig(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void run('config', () => onSaveConfig(draft), '동기화 연결 정보를 저장했습니다.')
  }

  const permissionLabel = permission === 'unsupported' ? '이 브라우저에서 지원하지 않음'
    : permission === 'denied' ? '브라우저에서 차단됨'
      : permission === 'granted' ? '알림 권한 허용됨' : '아직 알림을 허용하지 않음'
  const pushStatusLabel = pushServerStatus === 'registered' ? '서버 등록 완료'
    : pushChecking || pushServerStatus === 'checking' ? '서버 확인 중…'
      : pushServerStatus === 'missing' ? '서버 미등록' : '서버 확인 필요'

  return <div className="modal-backdrop settings-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) dismiss() }}>
    <section className="settings-dialog" role="dialog" aria-modal="true" aria-labelledby={`${dialogId}-title`} ref={dialog} tabIndex={-1}>
      <header className="settings-header">
        <div><h2 id={`${dialogId}-title`}>설정</h2><p>이 기기의 저장과 연결을 관리하세요.</p></div>
        <button type="button" className="icon-button" aria-label="설정 닫기" data-dialog-close onClick={dismiss}><X size={20} /></button>
      </header>

      <nav className="settings-tabs" role="tablist" aria-label="설정 항목">
        {tabs.map(({ id, label, icon: Icon }, index) => <button key={id} type="button" role="tab"
          className={tab === id ? 'active' : ''} id={`${dialogId}-tab-${id}`} aria-selected={tab === id}
          aria-controls={`${dialogId}-panel-${id}`} tabIndex={tab === id ? 0 : -1}
          onClick={() => setTab(id)} onKeyDown={event => {
            const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
              : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
                : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1
            if (next >= 0) { event.preventDefault(); setTab(tabs[next].id); document.getElementById(`${dialogId}-tab-${tabs[next].id}`)?.focus() }
          }}><Icon size={17} aria-hidden="true" />{label}</button>)}
      </nav>

      <div className="settings-content">
        <div className="settings-panel" role="tabpanel" id={`${dialogId}-panel-${tab}`} aria-labelledby={`${dialogId}-tab-${tab}`}>
          {tab === 'general' && <>
            <ThemeSettings />
            <section className="settings-section settings-note-size">
              <h3 id={`${dialogId}-note-open-size`}>메모 열기 크기</h3>
              <p className="settings-help" id={`${dialogId}-note-open-size-help`}>PC에서 메모를 열 때 적용되며 기기별로 저장됩니다.</p>
              <select aria-labelledby={`${dialogId}-note-open-size`} aria-describedby={`${dialogId}-note-open-size-help`} value={noteOpenSize}
                onChange={event => onNoteOpenSizeChange(event.currentTarget.value === 'maximized' ? 'maximized' : 'normal')}>
                <option value="normal">일반 크기</option>
                <option value="maximized">최대화</option>
              </select>
            </section>
            <section className="settings-section">
              <div className="settings-section-heading"><h3>이 기기의 보관함</h3><span className="settings-status">로컬 저장</span></div>
              <p className="settings-help">작성한 내용은 이 기기에 먼저 저장됩니다.</p>
              <div className="settings-storage-grid">
                <div className="storage-stat"><strong>{stats ? stats.notes.toLocaleString() : '…'}</strong><span>메모</span></div>
                <div className="storage-stat"><strong>{stats ? stats.images.toLocaleString() : '…'}</strong><span>첨부 파일</span></div>
                <div className="storage-stat"><strong>{stats ? formatBytes(stats.imageBytes) : '…'}</strong><span>첨부 파일 용량</span></div>
              </div>
            </section>
            <section className="settings-section">
              <h3>백업과 가져오기</h3>
              <p className="settings-help">현재 계정과 로컬 전용 메모를 이미지·녹화와 함께 ZIP 파일로 보관하세요. 현재 백업 파일은 50MB까지 지원합니다.</p>
              <div className="settings-actions">
                <button type="button" className="button secondary" disabled={occupied} onClick={() => { void run('export', () => exportBackup(ownerId), '백업 파일을 내려받았습니다.') }}>
                  <Download size={16} />{busy === 'export' ? '백업 만드는 중…' : '백업 내보내기'}</button>
                <button type="button" className="button secondary" disabled={occupied} onClick={() => fileInput.current?.click()}>
                  <Upload size={16} />{busy === 'import' ? '가져오는 중…' : '백업 가져오기'}</button>
                <input ref={fileInput} type="file" accept=".zip,application/zip" hidden aria-label="백업 ZIP 파일" onChange={event => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file) void run('import', async () => {
                    const result = await importBackup(file)
                    notify(`메모 ${result.notes.toLocaleString()}개와 첨부 파일 ${(result.images + (result.recordings ?? 0)).toLocaleString()}개를 이 기기에 가져왔습니다.`)
                  })
                }} />
              </div>
              <p className="settings-help">가져온 메모는 새 메모로 추가됩니다. 동기화 탭에서 이 기기의 메모를 계정에 연결할 수 있습니다.</p>
            </section>
            <section className="settings-section">
              <h3>안심하고 보관하기</h3>
              <p className="settings-help">브라우저가 저장공간을 정리할 때 메모를 보호하도록 요청할 수 있습니다. 중요한 기록은 백업도 함께 보관하세요.</p>
              <button type="button" className="button secondary" disabled={occupied || persistent} onClick={() => {
                void run('persist', async () => {
                  const allowed = await requestDurableStorage()
                  setPersistent(allowed)
                  notify(allowed ? '저장공간 보호가 허용되었습니다.' : '이 브라우저에서는 저장공간 보호를 보장할 수 없습니다. 백업을 함께 사용해 주세요.')
                })
              }}>{persistent ? <Check size={16} /> : <ShieldCheck size={16} />}{persistent ? '저장공간 보호 허용됨' : '저장공간 보호 요청'}</button>
            </section>
            <section className="settings-section">
              <h3>앱으로 설치하기</h3>
              <p className="settings-help">휴대폰에서는 브라우저 메뉴의 ‘홈 화면에 추가’를, PC에서는 주소창의 설치 버튼을 이용하세요. 설치 후에는 인터넷 연결이 없어도 메모할 수 있습니다.</p>
            </section>
            {onWindowsCapture && /Windows/i.test(navigator.userAgent) && <section className="settings-section">
              <h3>모아 캡처</h3>
              <p className="settings-help">Chrome 또는 Edge에서 모아를 앱으로 설치한 뒤 모아 캡처를 실행하세요. 화면의 반투명 버튼을 눌러 영역, 전체 화면, 창 캡처 또는 화면 녹화를 선택하세요. 결과는 모아에서 바로 열립니다. 처음 연결 앱이나 파일 열기 권한을 묻는다면 모아를 선택하고 허용하세요.</p>
              <div className="settings-actions">
                <a className="button primary" href="https://github.com/starry-asterisk/pwa/releases/latest/download/Moa-Setup.exe"><Download size={16} aria-hidden="true" />Windows 보조 앱 설치 파일</a>
                <button type="button" className="button secondary" onClick={() => captureInput.current?.click()}><Upload size={16} aria-hidden="true" />캡처 파일 열기</button>
                <input ref={captureInput} type="file" accept=".moacapture" hidden aria-label="모아 캡처 파일" onChange={event => {
                  const file = event.currentTarget.files?.[0]
                  event.currentTarget.value = ''
                  if (file) onWindowsCapture(file)
                }} />
              </div>
              <p className="settings-help">Windows x64용입니다. 보조 앱을 실행하면 새 버전을 자동으로 확인합니다.</p>
            </section>}
            {desktopAgent && /Windows/i.test(navigator.userAgent) && <section ref={desktopSection} className="settings-section" aria-labelledby={`${dialogId}-desktop-agent`}>
              <div className="settings-section-heading">
                <h3 id={`${dialogId}-desktop-agent`}>에이전트 연결</h3>
                <span className={'settings-status' + (desktopAgent.local === 'connected' ? ' connected' : '')} role="status">
                  {desktopPairingUrl ? '승인 대기 중' : desktopAgent.local === 'connected' ? '로컬 연결됨' : desktopAgent.local === 'unavailable' ? '연결 확인 필요' : '연결 전'}
                </span>
              </div>
              <p className="settings-help">모아 캡처에서 Codex 연결을 승인하면 모아 창을 닫아도 에이전트가 메모를 작성할 수 있어요. 오프라인에서는 로컬 모델이 필요합니다.</p>
              {desktopAgent.local === 'connected' && !desktopPairingUrl ? <>
                <p className="settings-help">
                  {desktopAgent.cloud === 'connected' ? '동기화를 켰어요. PC가 다시 연결되면 에이전트의 변경 사항을 전송합니다.'
                    : desktopAgent.cloud === 'unavailable' ? '로컬 저장은 사용할 수 있어요. Supabase 동기화 설정을 확인해 주세요.'
                    : '휴대폰에서도 변경을 보려면 동기화 탭에서 같은 계정으로 로그인하세요.'}
                </p>
                {desktopAgent.cloud === 'unavailable' && <button type="button" className="button secondary" disabled={occupied} onClick={() => void run('desktop-retry', desktopAgent.retry)}>
                  <RefreshCw size={16} /> 동기화 다시 확인
                </button>}
              </> : <>
                <div className="settings-actions">
                  {pairingLink ? <a className="button primary settings-pair-link" href={pairingLink}
                    aria-disabled={occupied || undefined} onClick={startDesktopPairing}>이 PC에서 연결</a>
                    : !desktopAgent.pairingPreparationError && <button type="button" className="button primary" disabled>연결 준비 중…</button>}
                  {desktopPairingUrl && <button type="button" className="button secondary" onClick={() => desktopPairAttempt.current?.abort()}>연결 취소</button>}
                </div>
                {desktopPairingUrl && <p className="settings-help settings-approval-status" role="status">모아 캡처에서 연결을 승인해 주세요.</p>}
                {(desktopPairError || desktopAgent.pairingPreparationError) && <p className="settings-callout" role="alert">{desktopPairError || desktopAgent.pairingPreparationError}</p>}
                <p className="settings-help">브라우저가 모아 캡처 열기나 로컬 네트워크 접근을 묻으면 허용해 주세요. 연결 화면이 열리지 않으면 모아 캡처를 최신 버전으로 업데이트해 주세요.</p>
              </>}
            </section>}
          </>}

          {tab === 'sync' && <>
            <section className="settings-section">
              <div className="settings-section-heading"><h3>내 기기끼리 연결</h3><span className={`settings-status${authenticated ? ' connected' : ''}`}>{user ? authenticated ? '계정 연결됨' : '오프라인 보관함' : client ? '로그인 대기' : '로컬 전용'}</span></div>
              <p className="settings-help">같은 계정으로 로그인하면 휴대폰과 PC의 메모를 함께 사용할 수 있습니다.</p>
              {client && user ? <>
                <div className="settings-account"><Mail size={19} /><div><strong>{user.email || '로그인한 계정'}</strong><span>이 계정의 메모만 동기화합니다.</span></div></div>
                {!authenticated && <p className="settings-help">이 기기에 보관된 메모를 사용하고 있습니다. 인터넷에 연결해 로그인을 확인하면 동기화와 알림을 사용할 수 있습니다.</p>}
                <div className="settings-actions">
                  <button type="button" className="button primary" disabled={occupied || syncing || !authenticated} onClick={() => { void run('sync', onSync) }}>
                    <RefreshCw size={16} className={syncing ? 'spinning' : ''} />{syncing || busy === 'sync' ? '동기화 중…' : '지금 동기화'}</button>
                  <button type="button" className="button secondary" disabled={occupied || syncing || !authenticated} onClick={() => { void run('adopt', onAdopt) }}><Cloud size={16} />이 기기의 로컬 메모도 연결</button>
                </div>
                <p className="settings-help">로컬 전용 메모와 가져온 백업은 위 버튼을 눌러 계정에 연결하세요.</p>
                <button type="button" className="button ghost" disabled={occupied || syncing} onClick={() => { void run('logout', onSignOut, '이 기기에서 로그아웃했습니다.') }}><LogOut size={16} />로그아웃</button>
              </> : client ? <form className="settings-inline-form" onSubmit={event => {
                event.preventDefault()
                void run('login', async () => { await sendMagicLink(client, email); setMailSent(true) }, '로그인 링크를 보냈습니다. 메일을 확인해 주세요.')
              }}>
                <label className="settings-field"><span>이메일 주소</span><input type="email" autoComplete="email" value={email} required placeholder="you@example.com" disabled={occupied} onChange={event => { setEmail(event.target.value); setMailSent(false) }} /></label>
                <button type="submit" className="button primary" disabled={occupied}><Mail size={16} />{busy === 'login' ? '보내는 중…' : '로그인 링크 보내기'}</button>
                {mailSent && <p className="settings-callout" role="status">메일의 로그인 링크를 이 기기에서 열어 주세요.</p>}
              </form> : <div className="settings-callout">아래에서 연결 정보를 저장하면 이메일로 로그인할 수 있습니다.</div>}
            </section>
            <section className="settings-section">
              <h3>연결 설정</h3>
              <p className="settings-help">준비한 프로젝트의 공개 연결 정보를 입력하세요. 이 기기에 저장됩니다.</p>
              <form onSubmit={saveConfig}>
                <label className="settings-field"><span>프로젝트 주소</span><input type="url" autoComplete="off" spellCheck={false} value={draft.url} required placeholder="https://your-project.supabase.co" disabled={occupied || syncing} onChange={event => setDraft({ ...draft, url: event.target.value })} /></label>
                <label className="settings-field"><span>공개 연결 키</span><input type="password" autoComplete="off" spellCheck={false} value={draft.anonKey} required placeholder="프로젝트의 공개 키" disabled={occupied || syncing} onChange={event => setDraft({ ...draft, anonKey: event.target.value })} /></label>
                <div className="settings-actions">
                  <button type="submit" className="button primary" disabled={occupied || syncing}><Save size={16} />{busy === 'config' ? '저장 중…' : '연결 정보 저장'}</button>
                  {client && <button type="button" className="button ghost" disabled={occupied || syncing} onClick={() => { void run('disconnect', () => onSaveConfig(null), '연결을 해제했습니다. 메모는 이 기기에 보관됩니다.') }}>연결 해제</button>}
                </div>
              </form>
            </section>
          </>}

          {tab === 'notifications' && <>
            <section className="settings-section">
              <div className="settings-section-heading"><h3>다른 기기의 새 메모 알림</h3><span className={`settings-status${pushRegistered ? ' connected' : ''}`} role="status">{pushStatusLabel}</span></div>
              <p className="settings-help">새 메모 알림에 제목, 본문 일부, 첨부 개수를 표시합니다. 잠금 화면에 표시되는 범위는 기기의 알림 설정을 따릅니다.</p>
              <div className="settings-callout"><Bell size={18} /><span>{permissionLabel}</span></div>
              <p className="settings-help">{localPush ? '이 브라우저에 알림 구독이 있습니다.' : '이 브라우저에 알림 구독이 없습니다.'} 서버 등록이 완료되어야 새 메모 알림을 받을 수 있습니다.</p>
              {(!authenticated || !online) && <p className="settings-help">온라인에서 로그인을 확인한 뒤 서버 등록을 확인하고 알림을 켤 수 있습니다.</p>}
              {pushError && <p className="settings-callout" role="alert">{pushError}</p>}
              {pushStage && <p className="settings-help" role="status">{pushStageLabels[pushStage]}</p>}
              <div className="settings-actions">
                <button type="button" className="button primary" disabled={occupied || pushChecking || !client || !user || !authenticated || !online || !pushSupported || !preparedPush.current?.registration?.active || !config.vapidPublicKey.trim() || permission === 'denied' || pushRegistered}
                  onClick={() => changePush(true)}><Bell size={16} />{busy === 'push-enable' ? '알림 등록 중…' : localPush ? '서버에 다시 등록' : '이 기기에서 알림 켜기'}</button>
                <button type="button" className="button secondary" disabled={occupied || pushChecking || !client || !user || !authenticated || !online || !pushSupported || !localPush}
                  onClick={() => changePush(false)}>알림 끄기</button>
                <button type="button" className="button secondary" disabled={occupied || pushChecking || !client || !user || !authenticated || !online || !pushSupported}
                  onClick={() => { void refreshPush.current(true) }}><RefreshCw size={16} className={pushChecking ? 'spinning' : ''} />{pushChecking ? '등록 확인 중…' : '등록 다시 확인'}</button>
              </div>
              <p className="settings-help">iPhone·iPad에서는 홈 화면에 추가한 앱에서 알림을 켜 주세요. 차단된 알림 권한은 브라우저 설정에서 변경할 수 있습니다.</p>
            </section>
            <section className="settings-section">
              <details className="settings-advanced" open={!config.vapidPublicKey.trim()}>
                <summary>알림 연결 설정</summary>
                <p className="settings-help">알림 발송을 준비할 때 생성한 VAPID 공개 키를 입력하세요.</p>
                <form onSubmit={event => {
                  event.preventDefault()
                  void run('vapid', () => onSaveConfig({ ...config, vapidPublicKey: vapidKey }), '알림 연결 정보를 저장했습니다.')
                }}>
                  <label className="settings-field"><span>VAPID 공개 키</span><input type="text" autoComplete="off" spellCheck={false} value={vapidKey} disabled={occupied} onChange={event => setVapidKey(event.target.value)} /></label>
                  <button type="submit" className="button secondary" disabled={occupied || !client}><Save size={16} />공개 키 저장</button>
                </form>
              </details>
            </section>
          </>}
        </div>
      </div>
      <footer className="settings-version">
        <span>모아 버전</span><span>v{version}{buildRevision && ` · ${buildRevision}`}</span>
      </footer>
    </section>
  </div>
}
