import { applyCloudPurges, createNote, db } from '../../src/lib/db'
import { connectDesktopNotes, refreshDesktopNotes } from '../../src/lib/desktop-notes'

export async function runDesktopSyncFixture() {
  const ownerId = crypto.randomUUID()
  const note = await createNote(ownerId, { title: 'Cloud-deleted note' })
  await connectDesktopNotes('test-desktop-pairing-token', { ownerId, deviceId: note.originDeviceId, syncEnabled: true })

  const [refreshed, removed] = await Promise.all([
    refreshDesktopNotes(),
    applyCloudPurges(ownerId, [note.id]),
  ])

  return {
    noteId: note.id, refreshed, removed,
    browserNoteExists: Boolean(await db.notes.get(note.id)),
    tombstoneExists: Boolean(await db.tombstones.get([ownerId, note.id])),
  }
}
