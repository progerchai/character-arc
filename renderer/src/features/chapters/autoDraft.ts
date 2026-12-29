import type { ChapterDraft, OutlineItem, OutlineVolume } from '@/types/app'
import { getPlainTextFromEditorContent, serializePlainTextToHtml } from './editorContent'

export interface DraftRange {
  start: number
  end: number
}

export interface DraftOptions extends DraftRange {
  target: number | null
  instructions: string
}

/** One-based positions in the complete outline, independent of the current search and collapsed volumes. */
export function parseDraftRange(command: string): DraftRange | null {
  const m = command.normalize('NFKC').match(
    /^\s*(?:(?:自动)?续写|生成|写)?\s*第?\s*(\d+)\s*章?(?:\s*(?:到|至|[-~—–−])\s*第?\s*(\d+)\s*章?)?\s*[。！!]?\s*$/
  )
  return m ? { start: Number(m[1]), end: Number(m[2] ?? m[1]) } : null
}

export function draftOutlines(volumes: OutlineVolume[], items: OutlineItem[]): OutlineItem[] {
  const rank = new Map(volumes.map((v, i) => [v.id, i]))
  return [...items].sort((a, b) =>
    (rank.get(a.volumeId) ?? Infinity) - (rank.get(b.volumeId) ?? Infinity) || a.sortOrder - b.sortOrder
  )
}

export function draftRangeError({ start, end }: DraftRange, total: number): string {
  if (!total) return '请先添加或导入剧情大纲。'
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end > total || end < start) {
    return '请输入 1 至 ' + total + ' 之间的连续章节范围，结束章不能早于起始章。'
  }
  return ''
}

// Empty rich text may still contain paragraph wrappers. Preserve all non-text objects and formatting
// outside that small allowlist rather than replacing a hand-edited illustration or horizontal rule.
export function hasDraftBody(chapter: ChapterDraft): boolean {
  return Boolean(
    (chapter.contentLoaded === false && chapter.contentLength) ||
    chapter.content.replace(/<\/?(?:p|br|div)\b[^>]*>|&nbsp;|[\s\u200B-\u200D\u2060\uFEFF]/gi, '')
  )
}

export function draftHtml(text: string): string {
  const paragraphs = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (!paragraphs.length) throw new Error('本章没有生成有效正文，未写入。')
  return serializePlainTextToHtml(paragraphs.join('\n\n'))
}

function titleKey(title: string): string {
  return title.normalize('NFKC').replace(/\s/g, '')
}

function chapterNumber(title: string): number | undefined {
  const m = titleKey(title).match(/^第(\d+)章/)
  return m ? Number(m[1]) : undefined
}

export function draftSlot(item: OutlineItem, chapters: ChapterDraft[]): ChapterDraft | undefined {
  const key = titleKey(item.title)
  const n = chapterNumber(item.title)
  const matches = chapters.filter(c => {
    if (c.outlineItemId === item.id) return true
    if (c.volumeId !== item.volumeId) return false
    if (titleKey(c.title) === key) return true
    return !c.outlineItemId && n != null && chapterNumber(c.title) === n
  })
  const current = matches[0]
  if (matches.length > 1 || current && (
    current.volumeId !== item.volumeId || (current.outlineItemId && current.outlineItemId !== item.id)
  )) throw new Error('《' + item.title + '》有重复章节或大纲绑定冲突，请先核对。')
  if (current && !current.outlineItemId && !hasDraftBody(current) && titleKey(current.title) !== key &&
      !/^第\d+章:(?:开篇|新章节)$/.test(titleKey(current.title))) {
    throw new Error('同章号的空稿标题不同，请先绑定大纲或修改标题。')
  }
  return current
}

export function draftInsertionIndex(
  item: OutlineItem, ordered: OutlineItem[], volumes: OutlineVolume[], chapters: ChapterDraft[]
): number {
  const positions = new Map(ordered.map((x, i) => [x.id, i]))
  const rank = new Map(volumes.map((x, i) => [x.id, i]))
  const index = positions.get(item.id)!
  const volume = rank.get(item.volumeId)!
  const next = chapters.findIndex(c => {
    if (c.volumeId !== item.volumeId) return (rank.get(c.volumeId) ?? Infinity) > volume
    const at = positions.get(c.outlineItemId)
    if (at != null) return at > index
    const n = chapterNumber(item.title)
    return n != null && (chapterNumber(c.title) ?? -1) > n
  })
  return next < 0 ? chapters.length : next
}

type ContextChapter = ChapterDraft & { adjacent?: boolean }

export function precedingDrafts(ordered: OutlineItem[], current: number, chapters: ChapterDraft[]): ContextChapter[] {
  const recent: ContextChapter[] = []
  for (let i = current - 2; i >= 0 && recent.length < 4; i--) {
    const chapter = draftSlot(ordered[i], chapters)
    if (chapter && hasDraftBody(chapter) && !recent.some(c => c.id === chapter.id)) {
      recent.unshift({ ...chapter, adjacent: i === current - 2 })
    }
  }
  return recent
}

export function draftContinuity(recent: ContextChapter[]): string[] {
  const result = recent.map(c => c.title + ' · ' + (c.summary.split('【承接记录】').at(-1) || '').trim().slice(0, 500))
  const last = recent.at(-1)
  if (last) {
    if (last.adjacent === false) {
      result.push('紧邻的上一章尚无正文。以上仅为更早章节的记录，不要将其结尾当作上章直接续接。')
    } else {
      result.push(getPlainTextFromEditorContent(last.content).slice(-1600))
    }
  }
  return result
}

type ReferenceSource = Pick<import('@/types/app').ProjectWorkspaceData,
  'characters' | 'worldviewEntries' | 'organizations' | 'characterRelationships'>

/** Archive imports can retain names instead of remapped IDs. Don't send the whole book / future outline. */
export function draftReferences(item: OutlineItem, source: ReferenceSource): string[] {
  const text = [item.title, item.summary, item.conflict].join('\n')
  const linked = (ids: string[] = [], id: string, name: string) =>
    ids.includes(id) || ids.includes(name) || Boolean(name && text.includes(name))
  const cast = source.characters.filter(c => linked(item.relatedCharacterIds, c.id, c.name)).slice(0, 12)
  const names = new Map(cast.map(c => [c.id, c.name]))
  const details = cast.map(c => '角色 ' + c.name + '：' + c.role + '。' + c.description.split(/(?<=。)|\n/)[0].slice(0, 160))
  const rules = source.worldviewEntries.filter(w => linked(item.relatedWorldviewIds, w.id, w.title))
    .slice(0, 6).map(w => w.type + ' ' + w.title + '：' + w.content.slice(0, 360))
  const groups = source.organizations.filter(o => linked(item.relatedOrganizationIds, o.id, o.name))
    .slice(0, 4).map(o => '组织 ' + o.name + '：' + o.description.slice(0, 180))
  const relations = (source.characterRelationships ?? [])
    .filter(r => names.has(r.fromCharacterId) && names.has(r.toCharacterId) && r.type && text.includes(r.type))
    .slice(0, 6).map(r => names.get(r.fromCharacterId) + '与' + names.get(r.toCharacterId) + '：' + r.type)
  return [...details, ...rules, ...groups, ...relations]
}
