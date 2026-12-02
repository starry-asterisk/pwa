import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { linkedNoteId } from '../lib/note-links'

export default function Markdown({ text, onOpenLinkedNote }: { text: string; onOpenLinkedNote: (id: string) => Promise<void> }) {
  return <div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
    a: ({ children, href }) => {
      const noteId = linkedNoteId(href)
      if (!noteId) return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
      return <a href={href} onClick={event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        void onOpenLinkedNote(noteId)
      }}>{children}</a>
    },
    img: ({ alt }) => <span className="external-image-label">[외부 이미지: {alt || '이미지'}]</span>,
  }}>{text}</ReactMarkdown></div>
}
