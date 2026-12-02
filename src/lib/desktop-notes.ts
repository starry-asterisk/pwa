import Dexie from 'dexie'
import { readDesktop, writeDesktop, type DesktopChanges, type DesktopContext, type DesktopPairing, type DesktopState } from './desktop-client'
import type { Note } from '../types'
import { db, getSetting, setSetting } from './db'

const pairingKey = 'desktop-note-pairing'

export function getDesktopPairing() {
  return getSetting<DesktopPairing | null>(pairingKey, null)
}

function sameState(left: Note | undefined, right: Note | undefined) {
  return left === right || (left !== undefined && right !== undefined
    && left.version === right.version && left.baseVersion === right.baseVersion
    && left.dirty === right.dirty && left.cloudOwnerId === right.cloudOwnerId
    && left.agentMutation === right.agentMutation && left.agentEditVersion === right.agentEditVersion)
}

/** Called inside the IndexedDB write transaction. SQLite accepts this revision before the cache commits. */
export async function mirrorNoteWrites<T>(ids: string[] | null, execute: () => Promise<T>): Promise<T> {
  const pairing = await getDesktopPairing()
  if (!pairing) return execute()
  const snapshot = async () => {
    const notes = ids ? await db.notes.bulkGet([...new Set(ids)]) : await db.notes.toArray()
    return new Map(notes.flatMap(note => note ? [[note.id, note]] : []))
  }
  const previous = await snapshot()
  const result = await execute()
  const next = await snapshot()
  const known = new Map(Object.entries(pairing.nativeNotes))
  const upserts: DesktopChanges['upserts'] = []
  const deletes: DesktopChanges['deletes'] = []
  for (const [id, note] of next) {
    const before = previous.get(id)
    if (sameState(before, note)) continue
    upserts.push({ note, expectedVersion: known.has(id) ? before?.version ?? null : null })
  }
  for (const [id, note] of previous) if (!next.has(id) && known.has(id)) deletes.push({ id, expectedVersion: note.version })
  if (!upserts.length && !deletes.length) return result
  await Dexie.waitFor(writeDesktop(pairing.token, { upserts, deletes }))
  for (const { note } of upserts) known.set(note.id, note.cloudOwnerId)
  // Keep deletion IDs so a stale browser copy cannot be re-imported on reconnect.
  await setSetting(pairingKey, { ...pairing, nativeNotes: Object.fromEntries(known) })
  return result
}

async function applyDesktopState(pairing: DesktopPairing, remote: DesktopState) {
  if (!Array.isArray(remote.notes)) throw new Error('모아 캡처의 메모 목록을 읽지 못했습니다.')
  const local = new Map((await db.notes.toArray()).map(note => [note.id, note]))
  const nativeIds = new Set(remote.notes.map(note => note.id))
  const owner = remote.context?.ownerId ?? null
  const changed = remote.notes.filter(note => !sameState(local.get(note.id), note))
  const removed = Object.entries(pairing.nativeNotes).flatMap(([id, noteOwner]) =>
    local.has(id) && (noteOwner === null || noteOwner === owner) && !nativeIds.has(id) ? [id] : [])
  if (changed.length) await db.notes.bulkPut(changed)
  if (removed.length) await db.notes.bulkDelete(removed)
  // Preserve the browser's attachment cache and unlinked account records.
  if (remote.notes.some(note => pairing.nativeNotes[note.id] !== note.cloudOwnerId)) {
    const native = new Map(Object.entries(pairing.nativeNotes))
    for (const note of remote.notes) native.set(note.id, note.cloudOwnerId)
    await setSetting(pairingKey, { ...pairing, nativeNotes: Object.fromEntries(native) })
  }
}

export async function connectDesktopNotes(token: string, context: DesktopContext, ensureCurrent = () => {}): Promise<void> {
  ensureCurrent()
  await db.transaction('rw', db.notes, db.settings, async () => {
    const previous = await getDesktopPairing()
    const pairing: DesktopPairing = { token, nativeNotes: previous?.nativeNotes ?? {} }
    ensureCurrent()
    let native = await Dexie.waitFor(writeDesktop(token, { context, upserts: [], deletes: [] }))
    const nativeIds = new Set(native.notes.map(note => note.id))
    const local = (await db.notes.toArray()).filter(note => (note.cloudOwnerId === null || note.cloudOwnerId === context.ownerId)
      && !nativeIds.has(note.id) && !Object.hasOwn(pairing.nativeNotes, note.id))
    // Existing native revisions are authoritative if an earlier pairing already migrated the note.
    const encoder = new TextEncoder()
    let upserts: DesktopChanges['upserts'] = []
    let bytes = 0
    const send = async () => {
      ensureCurrent()
      if (upserts.length) native = await Dexie.waitFor(writeDesktop(token, { upserts, deletes: [] }))
      upserts = []
      bytes = 0
    }
    for (const note of local) {
      const size = encoder.encode(JSON.stringify(note)).length + 50
      if (upserts.length >= 200 || bytes + size > 8 * 1024 * 1024) await send()
      upserts.push({ note, expectedVersion: null })
      bytes += size
    }
    await send()
    ensureCurrent()
    await setSetting(pairingKey, pairing)
    await applyDesktopState(pairing, native)
    ensureCurrent()
  })
}

export async function refreshDesktopNotes(): Promise<boolean> {
  if (!await getDesktopPairing()) return false
  return db.transaction('rw', db.notes, db.settings, async () => {
    const pairing = await getDesktopPairing()
    if (!pairing) return false
    const remote = await Dexie.waitFor(readDesktop(pairing.token))
    await applyDesktopState(pairing, remote)
    return true
  })
}
