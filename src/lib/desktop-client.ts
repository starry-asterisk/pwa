import type { Note } from '../types'

const bridge = 'http://127.0.0.1:41737'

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

async function request<T>(path: string, method: 'GET' | 'POST', token?: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {}
  if (token) headers.Authorization = 'Bearer ' + token
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const options: RequestInit & { targetAddressSpace: 'loopback' } = {
    method, headers, cache: 'no-store', credentials: 'omit', redirect: 'error', targetAddressSpace: 'loopback',
    signal: AbortSignal.timeout(3500),
  }
  if (body !== undefined) options.body = JSON.stringify(body)
  let response: Response
  try {
    response = await fetch(bridge + '/v1/' + path, options)
  } catch {
    throw new DesktopBridgeError(0, '모아 캡처의 로컬 연결을 확인해 주세요. 브라우저에서 로컬 네트워크 접근을 허용해야 합니다.')
  }
  if (!response.ok) {
    if (response.status === 409) throw new DesktopBridgeError(409, '다른 프로그램에서 메모를 변경했어요. 최신 내용으로 다시 시도해 주세요.')
    if (response.status === 401) throw new DesktopBridgeError(401, '연결 코드가 만료됐거나 기존 연결이 해제되었어요. 모아 캡처에서 새 코드를 확인해 주세요.')
    throw new DesktopBridgeError(response.status, '모아 캡처 로컬 요청을 처리하지 못했습니다.')
  }
  return (response.status === 204 ? undefined : await response.json()) as T
}

export async function pairDesktop(code: string) {
  if (!/^\d{8}$/.test(code)) throw new Error('모아 캡처에 표시된 숫자 8자리를 입력해 주세요.')
  const result = await request<{ token: string }>('pair', 'POST', undefined, { code })
  if (typeof result.token !== 'string' || result.token.length < 24) throw new Error('모아 캡처 연결을 확인하지 못했습니다.')
  return result.token
}

export function readDesktop(token: string) { return request<DesktopState>('state', 'GET', token) }
export function writeDesktop(token: string, changes: DesktopChanges) { return request<DesktopState>('state', 'POST', token, changes) }
export function configureDesktopCloud(token: string, config: DesktopCloud | null) {
  return request<unknown>('cloud', 'POST', token, config)
}
