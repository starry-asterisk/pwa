import { useEffect, useRef, useState } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CloudConfig } from '../types'
import { getDeviceId, getSetting, setSetting } from './db'
import { completeDesktopPairing, configureDesktopCloud, prepareDesktopPairing, type DesktopPairing, type DesktopPairingRequest } from './desktop-client'
import { connectDesktopNotes, getDesktopPairing, refreshDesktopNotes } from './desktop-notes'

const authorizationKey = 'desktop-agent-cloud'
interface CloudAuthorization {
  ownerId: string
  projectUrl: string
  deviceId: string
}
interface Options {
  ownerId: string | null
  config: CloudConfig
  client: SupabaseClient | null
  authenticated: boolean
  ready: boolean
  canRefresh: () => boolean
}

export interface DesktopAgent {
  local: 'unlinked' | 'connected' | 'unavailable'
  cloud: 'inactive' | 'connected' | 'unavailable'
  pairingUrl: string | null
  pairingPreparationError: string
  connect: (signal: AbortSignal) => Promise<void>
  retry: () => Promise<void>
}

interface PairingPreparation {
  context: Options
  request?: DesktopPairingRequest
  error?: string
}

function withDesktopAuthorization<T>(work: () => Promise<T>) {
  return navigator.locks?.request('moa-agent-authorization', work) ?? work()
}

async function issueCloud(pairing: DesktopPairing, client: SupabaseClient, config: CloudConfig, ownerId: string, deviceId: string, current: () => boolean) {
  const currentAuthorization = await getSetting<CloudAuthorization | null>(authorizationKey, null)
  if (currentAuthorization?.ownerId === ownerId && currentAuthorization.projectUrl === config.url && currentAuthorization.deviceId === deviceId) return
  if (!current()) return
  const { data, error } = await client.rpc('create_moa_agent_token', { p_device_id: deviceId })
  if (error || typeof data !== 'string' || !data) throw new Error('에이전트의 Supabase 동기화 설정을 확인해 주세요.')
  if (!current()) {
    await client.rpc('revoke_moa_agent_token', { p_device_id: deviceId })
    return
  }
  try {
    await configureDesktopCloud(pairing.token, { ownerId, deviceId, projectUrl: config.url, publicKey: config.anonKey, agentToken: data })
  } catch (error) {
    await client.rpc('revoke_moa_agent_token', { p_device_id: deviceId })
    throw error
  }
  await setSetting(authorizationKey, { ownerId, projectUrl: config.url, deviceId })
}

export async function disableDesktopAgentCloud(client: SupabaseClient | null, ownerId: string | null) {
  const pairing = await getDesktopPairing()
  if (!pairing) return
  const deviceId = await getDeviceId()
  await withDesktopAuthorization(async () => {
    const current = await getSetting<CloudAuthorization | null>(authorizationKey, null)
    const revoke = current && client && current.ownerId === ownerId
      ? client.rpc('revoke_moa_agent_token', { p_device_id: current.deviceId })
      : Promise.resolve(null)
    const results = await Promise.allSettled([
      revoke,
      configureDesktopCloud(pairing.token, null),
      connectDesktopNotes(pairing.token, { ownerId: null, deviceId, syncEnabled: false }),
    ])
    await setSetting(authorizationKey, null)
    // Retry the permission change when the local bridge is reachable again.
    await setSetting('desktop-agent-clear-account', results.slice(1).some(result => result.status === 'rejected'))
  })
}

export function useDesktopAgent(options: Options): DesktopAgent {
  const { ownerId, config, client, ready, authenticated } = options
  const current = useRef(options)
  current.current = options
  const [local, setLocal] = useState<DesktopAgent['local']>('unlinked')
  const [cloud, setCloud] = useState<DesktopAgent['cloud']>('inactive')
  const [preparation, setPreparation] = useState<PairingPreparation | null>(null)
  const [preparationCycle, setPreparationCycle] = useState(0)
  const pairingAttempt = useRef<AbortController | null>(null)

  const isPairingContextCurrent = (context: Options) => current.current.ready
    && current.current.ownerId === context.ownerId
    && current.current.client === context.client
    && current.current.config.url === context.config.url
  const currentPreparation = preparation && isPairingContextCurrent(preparation.context) ? preparation : null

  useEffect(() => {
    if (!ready || !/Windows/i.test(navigator.userAgent)) return
    const context = current.current
    let active = true
    void prepareDesktopPairing(location.origin).then(request => {
      if (active) setPreparation({ context, request })
    }).catch(error => {
      if (active) setPreparation({ context, error: error instanceof Error ? error.message : '에이전트 연결을 준비하지 못했어요.' })
    })
    return () => { active = false }
  }, [ready, ownerId, client, config.url, preparationCycle])

  useEffect(() => () => {
    pairingAttempt.current?.abort(new Error('계정 또는 동기화 연결이 바뀌었어요. 에이전트 연결을 다시 시작해 주세요.'))
  }, [ready, ownerId, client, config.url])

  async function updateCloud(pairing: DesktopPairing, context: Options, force = false) {
    if (!context.ready) return
    const deviceId = await getDeviceId()
    await withDesktopAuthorization(async () => {
      if (current.current.client !== context.client || current.current.ownerId !== context.ownerId) return
      if (await getSetting('desktop-agent-clear-account', false)) {
        await configureDesktopCloud(pairing.token, null)
        await connectDesktopNotes(pairing.token, { ownerId: null, deviceId, syncEnabled: false })
        await setSetting('desktop-agent-clear-account', false)
      }
      // An offline session is allowed to keep the permission that was already granted.
      if (!context.authenticated || !context.client || !context.ownerId) {
        const previous = await getSetting<CloudAuthorization | null>(authorizationKey, null)
        setCloud(previous && previous.ownerId === context.ownerId && previous.projectUrl === context.config.url ? 'connected' : 'inactive')
        return
      }
      const active = (await getDesktopPairing())?.token === pairing.token
      if (!active) return
      const previous = await getSetting<CloudAuthorization | null>(authorizationKey, null)
      if (previous && (previous.ownerId !== context.ownerId || previous.projectUrl !== context.config.url || force)) {
        await configureDesktopCloud(pairing.token, null)
        await setSetting(authorizationKey, null)
      }
      await connectDesktopNotes(pairing.token, { ownerId: context.ownerId, deviceId, syncEnabled: true })
      const sameSession = () => current.current.authenticated && current.current.client === context.client && current.current.ownerId === context.ownerId
      await issueCloud(pairing, context.client, context.config, context.ownerId, deviceId, sameSession)
      if (sameSession()) setCloud('connected')
    })
  }

  useEffect(() => {
    if (!/Windows/i.test(navigator.userAgent)) return
    let active = true
    let running = false
    async function refresh() {
      if (running || !current.current.canRefresh()) return
      running = true
      try {
        if (await refreshDesktopNotes()) {
          if (active) setLocal('connected')
          if (await getSetting('desktop-agent-clear-account', false)) {
            const pairing = await getDesktopPairing()
            if (pairing) await updateCloud(pairing, current.current)
          }
        } else if (active) setLocal('unlinked')
      } catch {
        if (active) setLocal('unavailable')
      } finally { running = false }
    }
    void refresh()
    const timer = window.setInterval(() => { void refresh() }, 3000)
    window.addEventListener('focus', refresh)
    return () => { active = false; window.clearInterval(timer); window.removeEventListener('focus', refresh) }
  }, [])

  useEffect(() => {
    if (!ready) return
    let active = true
    void getDesktopPairing().then(async pairing => {
      if (active && pairing) await updateCloud(pairing, current.current)
    }).catch(() => { if (active) setCloud('unavailable') })
    return () => { active = false }
  }, [ready, authenticated, ownerId, client, config.url, config.anonKey])

  async function connect(signal: AbortSignal) {
    const context = current.current
    const request = currentPreparation?.request
    if (!request || !context.ready) throw new Error('연결 준비가 끝나면 다시 시도해 주세요.')
    signal.throwIfAborted()
    if (pairingAttempt.current) throw new Error('이미 연결 승인을 기다리고 있어요.')
    const attempt = new AbortController()
    pairingAttempt.current = attempt
    const waiting = AbortSignal.any([attempt.signal, signal])
    const ensureCurrent = () => {
      waiting.throwIfAborted()
      if (!isPairingContextCurrent(context)) throw new Error('계정이 바뀌었어요. 에이전트 연결을 다시 시작해 주세요.')
    }
    setPreparation(null)
    setPreparationCycle(value => value + 1)
    try {
      const token = await completeDesktopPairing(request.verifier, waiting)
      ensureCurrent()
      const deviceId = await getDeviceId()
      await withDesktopAuthorization(async () => {
        ensureCurrent()
        await connectDesktopNotes(token, { ownerId: context.ownerId, deviceId, syncEnabled: context.ownerId !== null }, ensureCurrent)
      })
      ensureCurrent()
      setLocal('connected')
      const pairing = await getDesktopPairing()
      ensureCurrent()
      if (pairing) {
        try { await updateCloud(pairing, current.current, true) } catch { if (isPairingContextCurrent(context)) setCloud('unavailable') }
      }
    } finally {
      if (pairingAttempt.current === attempt) pairingAttempt.current = null
    }
  }

  async function retry() {
    const pairing = await getDesktopPairing()
    if (!pairing) throw new Error('이 PC에서 연결을 시작해 주세요.')
    try {
      await refreshDesktopNotes()
      setLocal('connected')
      await updateCloud(pairing, current.current, true)
    } catch (error) {
      setCloud('unavailable')
      throw error
    }
  }

  return {
    local, cloud, pairingUrl: currentPreparation?.request?.url ?? null,
    pairingPreparationError: currentPreparation?.error ?? '', connect, retry,
  }
}
