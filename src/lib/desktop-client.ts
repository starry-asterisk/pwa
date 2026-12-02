import type { Note } from '../types'

const bridge = 'http://127.0.0.1:41737'
const pairingTimeoutMs = 120_000
const pairingPollMs = 1000

export interface DesktopPairingRequest {
  verifier: string
  url: string
}

export interface DesktopPairing {
  token: string
  nativeNotes: Record<string, string | null>
}
export interface DesktopContext {
  ownerId: string | null
  deviceId: string
  syncEnabled: boolean
}
export interface DesktopState {
  notes: Note[]
  context: DesktopContext | null
}
export interface DesktopChanges {
  context?: DesktopContext
  upserts: Array<{ note: Note; expectedVersion: string | null }>
  deletes: Array<{ id: string; expectedVersion: string }>
}
export interface DesktopCloud {
  projectUrl: string
  publicKey: string
  agentToken: string
  ownerId: string
  deviceId: string
}

class DesktopBridgeError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

async function bridgeResponse(path: string, method: 'GET' | 'POST', token?: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = {}
  if (token) headers.Authorization = 'Bearer ' + token
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const timeout = AbortSignal.timeout(3500)
  const options: RequestInit & { targetAddressSpace: 'loopback' } = {
    method, headers, cache: 'no-store', credentials: 'omit', redirect: 'error', targetAddressSpace: 'loopback',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }
  if (body !== undefined) options.body = JSON.stringify(body)
  try {
    return await fetch(bridge + '/v1/' + path, options)
  } catch {
    signal?.throwIfAborted()
    throw new DesktopBridgeError(0, '모아 캡처의 로컬 연결을 확인해 주세요. 브라우저에서 로컬 네트워크 접근을 허용해야 합니다.')
  }
}

async function request<T>(path: string, method: 'GET' | 'POST', token?: string, body?: unknown): Promise<T> {
  const response = await bridgeResponse(path, method, token, body)
  if (!response.ok) {
    if (response.status === 409) throw new DesktopBridgeError(409, '다른 프로그램에서 메모를 변경했어요. 최신 내용으로 다시 시도해 주세요.')
    if (response.status === 401) throw new DesktopBridgeError(401, '기존 연결이 해제되었어요. 모아 캡처에서 다시 연결해 주세요.')
    throw new DesktopBridgeError(response.status, '모아 캡처 로컬 요청을 처리하지 못했습니다.')
  }
  return (response.status === 204 ? undefined : await response.json()) as T
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function prepareDesktopPairing(origin: string): Promise<DesktopPairingRequest> {
  if (!crypto.subtle) throw new Error('보안 연결(HTTPS)에서 에이전트 연결을 다시 시도해 주세요.')
  const verifier = hex(crypto.getRandomValues(new Uint8Array(32)))
  const challenge = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  return { verifier, url: `moa-agent://connect?challenge=${challenge}&origin=${encodeURIComponent(origin)}` }
}

function waitForNextPairingPoll(signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, pairingPollMs)
    function abort() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

export async function completeDesktopPairing(verifier: string, signal: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(pairingTimeoutMs)
  const waiting = AbortSignal.any([signal, timeout])
  try {
    for (;;) {
      waiting.throwIfAborted()
      let response: Response | undefined
      try {
        response = await bridgeResponse('pair/complete', 'POST', undefined, { verifier }, waiting)
      } catch (error) {
        waiting.throwIfAborted()
        // The bridge may be starting while the approval window opens.
        if (!(error instanceof DesktopBridgeError) || error.status !== 0) throw error
      }
      waiting.throwIfAborted()
      if (response?.status === 200) {
        const result = await response.json().catch(() => null) as { token?: unknown } | null
        waiting.throwIfAborted()
        if (typeof result?.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(result.token)) return result.token
        throw new Error('모아 캡처 연결을 확인하지 못했습니다.')
      }
      if (response?.status === 401 || response?.status === 404) {
        throw new Error('모아 캡처를 최신 버전으로 업데이트한 뒤 다시 연결해 주세요.')
      }
      if (response && response.status !== 202) throw new Error('모아 캡처 로컬 요청을 처리하지 못했습니다.')
      await waitForNextPairingPoll(waiting)
    }
  } catch (error) {
    signal.throwIfAborted()
    if (timeout.aborted) throw new Error('연결 승인 시간이 지났어요. 모아 캡처 실행과 브라우저의 로컬 네트워크 권한을 확인한 뒤 다시 시도해 주세요.')
    throw error
  }
}

export function readDesktop(token: string) { return request<DesktopState>('state', 'GET', token) }
export function writeDesktop(token: string, changes: DesktopChanges) { return request<DesktopState>('state', 'POST', token, changes) }
export function configureDesktopCloud(token: string, config: DesktopCloud | null) {
  return request<unknown>('cloud', 'POST', token, config)
}
