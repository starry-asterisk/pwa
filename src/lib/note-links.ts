const noteLinkPattern = /^\?note=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

export function formatNoteLink(id: string, label: string): string {
  const text = (label.trim().replace(/\s+/g, ' ') || '제목 없는 메모').replace(/[&<>\\\[\]`*_~]/g, '\\$&')
  return `[${text}](?note=${encodeURIComponent(id)})`
}

export function linkedNoteId(href: string | undefined): string | null {
  return href?.match(noteLinkPattern)?.[1].toLowerCase() ?? null
}
