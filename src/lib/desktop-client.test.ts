import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { completeDesktopPairing, prepareDesktopPairing } from './desktop-client'

const origin = 'https://starry-asterisk.github.io'
const verifier = 'cd'.repeat(32)
const token = 'a'.repeat(43)

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('desktop approval handoff', () => {
  it('puts only the challenge and browser origin in the native link', async () => {
    const request = await prepareDesktopPairing(origin)
    const link = new URL(request.url)
    expect(request.verifier).toMatch(/^[0-9a-f]{64}$/)
    expect((await prepareDesktopPairing(origin)).verifier).not.toBe(request.verifier)
    expect(link.protocol).toBe('moa-agent:')
    expect(link.hostname).toBe('connect')
    expect(link.searchParams.get('origin')).toBe(origin)
    expect(link.searchParams.get('challenge')).toBe(createHash('sha256').update(request.verifier, 'ascii').digest('hex'))
    expect(request.url).not.toContain(request.verifier)
  })

  it('waits for native startup and approval, then redeems the token over loopback', async () => {
    vi.useFakeTimers()
    const fetchBridge = vi.fn()
      .mockRejectedValueOnce(new TypeError('Bridge starting'))
      .mockResolvedValueOnce(Response.json({ pending: true }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ token }))
    vi.stubGlobal('fetch', fetchBridge)
    const completion = completeDesktopPairing(verifier, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(2000)
    await expect(completion).resolves.toBe(token)
    expect(fetchBridge).toHaveBeenCalledTimes(3)
    for (const call of fetchBridge.mock.calls) {
      expect(call).toEqual(['http://127.0.0.1:41737/v1/pair/complete', expect.objectContaining({
        method: 'POST', body: JSON.stringify({ verifier }), credentials: 'omit', redirect: 'error',
      })])
    }
  })

  it('stops polling immediately when the approval is cancelled', async () => {
    vi.useFakeTimers()
    const fetchBridge = vi.fn().mockResolvedValue(Response.json({ pending: true }, { status: 202 }))
    vi.stubGlobal('fetch', fetchBridge)
    const cancellation = new AbortController()
    const completion = expect(completeDesktopPairing(verifier, cancellation.signal)).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(0)
    cancellation.abort()
    await completion
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetchBridge).toHaveBeenCalledTimes(1)
  })

  it('gives update guidance for older versions that do not support approval handoff', async () => {
    const fetchBridge = vi.fn().mockResolvedValue(new Response(null, { status: 401 }))
    vi.stubGlobal('fetch', fetchBridge)
    await expect(completeDesktopPairing(verifier, new AbortController().signal)).rejects.toThrow('최신 버전으로 업데이트')
    expect(fetchBridge).toHaveBeenCalledTimes(1)
  })

  it('rejects a response that does not contain a 32-byte Base64URL token', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ token: 'a'.repeat(42) + '+' })))
    await expect(completeDesktopPairing(verifier, new AbortController().signal)).rejects.toThrow('연결을 확인하지 못했습니다')
  })
})
