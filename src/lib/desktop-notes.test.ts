import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Note } from '../types'
import { completeDesktopPairing, type DesktopChanges, type DesktopContext } from './desktop-client'
import { connectDesktopNotes, getDesktopPairing, refreshDesktopNotes } from './desktop-notes'
import { createNote, db, trashNotes, updateNote } from './db'

const bearer = 'test-only-agent-token-' + 'a'.repeat(21)
const verifier = 'ab'.repeat(32)
const ownerId = 'f485e060-eef0-4f14-9742-57d0891a7cab'
const otherOwner = 'e485e060-eef0-4f14-9742-57d0891a7cab'
const deviceId = 'efde59dd-c1dc-4c0b-bbfc-60a89d065a65'
const native = new Map<string, Note>()
let context: DesktopContext | null
const fetchBridge = vi.fn(async (url: string, request: RequestInit) => {
  const path = new URL(url).pathname
  const headers = new Headers(request.headers)
  if (path === '/v1/pair/complete') {
    return JSON.parse(String(request.body)).verifier === verifier
      ? Response.json({ token: bearer }) : new Response(null, { status: 401 })
  }
  if (path !== '/v1/state' || headers.get('authorization') !== 'Bearer ' + bearer) return new Response(null, { status: 401 })
  if (request.method === 'POST') {
    const changes = JSON.parse(String(request.body)) as DesktopChanges
    if (changes.upserts.some(change => (native.get(change.note.id)?.version ?? null) !== change.expectedVersion)
      || changes.deletes.some(change => native.get(change.id)?.version !== change.expectedVersion)) return new Response(null, { status: 409 })
    if (changes.context) context = changes.context
    for (const change of changes.upserts) native.set(change.note.id, change.note)
    for (const change of changes.deletes) native.delete(change.id)
  }
  return Response.json({ context, notes: [...native.values()].filter(note => note.cloudOwnerId === null || note.cloudOwnerId === context?.ownerId) })
})

beforeEach(async () => {
  native.clear()
  context = null
  fetchBridge.mockClear()
  vi.stubGlobal('fetch', fetchBridge)
  await Promise.all([db.notes.clear(), db.settings.clear(), db.images.clear()])
})

afterEach(() => vi.unstubAllGlobals())

describe('Windows desktop note pairing', () => {
  it('preserves IDs and revisions, rejects stale writes and refreshes an agent trash operation', async () => {
    const draft = await createNote(ownerId, { title: 'Keep the ID' })
    const baseVersion = crypto.randomUUID()
    await db.notes.update(draft.id, { baseVersion })
    expect(fetchBridge).not.toHaveBeenCalled()
    await connectDesktopNotes(await completeDesktopPairing(verifier, new AbortController().signal), { ownerId, deviceId, syncEnabled: true })
    expect((await getDesktopPairing())?.token).toBe(bearer)
    expect(native.get(draft.id)).toMatchObject({ version: draft.version, baseVersion, cloudOwnerId: ownerId })

    const agentVersion = crypto.randomUUID()
    native.set(draft.id, { ...native.get(draft.id)!, body: 'offline edit', version: agentVersion, agentMutation: 'update', agentEditVersion: agentVersion })
    await expect(updateNote(draft.id, { body: 'stale browser edit' })).rejects.toThrow('다른 프로그램')
    expect((await db.notes.get(draft.id))?.body).toBe('')
    await refreshDesktopNotes()
    expect(await db.notes.get(draft.id)).toMatchObject({ body: 'offline edit', version: agentVersion, agentMutation: 'update' })

    native.set(draft.id, { ...native.get(draft.id)!, deletedAt: new Date().toISOString(), version: crypto.randomUUID(), agentMutation: 'trash', agentEditVersion: null })
    await refreshDesktopNotes()
    expect((await db.notes.get(draft.id))?.deletedAt).toBeTruthy()
    expect(await trashNotes([draft.id], ownerId)).toBe(0)
  })

  it('preserves other account cache when the bridge returns only the current account', async () => {
    const own = await createNote(ownerId, { title: 'first account' })
    const other = await createNote(otherOwner, { title: 'second account' })
    const browserLocal = await createNote(null, { title: 'device local' })
    const token = await completeDesktopPairing(verifier, new AbortController().signal)
    await connectDesktopNotes(token, { ownerId, deviceId, syncEnabled: true })
    expect(native.has(own.id)).toBe(true)
    expect(native.has(browserLocal.id)).toBe(true)
    expect(native.has(other.id)).toBe(false)
    await connectDesktopNotes(token, { ownerId: otherOwner, deviceId, syncEnabled: true })
    expect(native.has(other.id)).toBe(true)
    expect(await db.notes.get(own.id)).toMatchObject({ id: own.id, title: own.title })
    await updateNote(other.id, { title: 'edited in PWA' })
    expect(native.get(other.id)?.title).toBe('edited in PWA')
    expect(native.get(own.id)?.title).toBe(own.title)
  })

  it('does not persist a pairing when its account or approval stops being current during migration', async () => {
    let current = true
    fetchBridge.mockImplementationOnce(async () => {
      current = false
      return Response.json({ context: { ownerId, deviceId, syncEnabled: true }, notes: [] })
    })
    const ensureCurrent = () => { if (!current) throw new Error('Pairing cancelled') }
    await expect(connectDesktopNotes(bearer, { ownerId, deviceId, syncEnabled: true }, ensureCurrent)).rejects.toThrow('Pairing cancelled')
    expect(await getDesktopPairing()).toBeNull()
    expect(fetchBridge).toHaveBeenCalledTimes(1)
  })
})
