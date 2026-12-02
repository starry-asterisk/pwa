import { describe, expect, it } from 'vitest'
import { formatNoteLink, linkedNoteId } from './note-links'

const id = '97a7c647-280a-4ca7-98b7-624626bc5f77'

describe('note links', () => {
  it('keeps punctuation in a note title as literal Markdown link text', () => {
    expect(formatNoteLink(id, ' 초안 [팀] *메모* & 일정\n공유 ')).toBe(
      String.raw`[초안 \[팀\] \*메모\* \& 일정 공유](?note=${id})`,
    )
    expect(formatNoteLink(id, '   ')).toBe(`[제목 없는 메모](?note=${id})`)
  })

  it('recognizes only canonical same-app note destinations', () => {
    expect(linkedNoteId(`?note=${id.toUpperCase()}`)).toBe(id)
    expect(linkedNoteId('?note=invalid')).toBeNull()
    expect(linkedNoteId(`?note=${id}&redirect=other`)).toBeNull()
    expect(linkedNoteId(`https://example.com/?note=${id}`)).toBeNull()
  })
})
