#!/usr/bin/env node
// Node 24+. Use the same outline order, context, review and provider routing as the desktop queue.
import '../electron/main/ai/test-module-resolution.mjs'
import { parseArgs } from 'node:util'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const { buildProjectWritingStyleContext } = await import('../electron/shared/writing-styles.ts')
const { parseChapterWordTarget } = await import('../renderer/src/features/chapters/wordTarget.ts')
const { readWorkspaceSnapshot } = await import('../electron/main/workspace-store.ts')
const { countChapterCharacters } = await import('../electron/main/chapter-content-metadata.ts')
const { shutdownCodexCli } = await import('../electron/main/ai/codex-cli.ts')
const { generateCodexDraftText } = await import('../electron/main/ai/auto-draft-codex.ts')
const { generateAutoDraft, buildAutoDraftRequest } = await import('../electron/shared/auto-draft.ts')
const {
  draftContinuity, draftHtml, draftInsertionIndex, draftOutlines, draftRangeError,
  draftReferences, draftSlot, hasDraftBody, parseDraftRange, precedingDrafts
} = await import('../renderer/src/features/chapters/autoDraft.ts')

const version = db => db.prepare('PRAGMA data_version').get().data_version

// Never hold a transaction open during a network request. Check for *any* other writer after
// taking the write lock, including an editor that saved while the model was working.
export function commitDraft(db, revision, projectId, ordered, workspace, item, slot, result, target) {
  const content = draftHtml(result.text)
  const summary = slot?.summary && slot.summary !== '待补充章节摘要' && slot.summary !== item.summary ? slot.summary + '\n\n【承接记录】' + result.note : result.note
  const chapter = {
    id: slot?.id ?? 'chapter-' + randomUUID(), volumeId: item.volumeId, outlineItemId: item.id,
    title: slot?.outlineItemId ? slot.title : item.title, summary, content, status: 'draft',
    wordTarget: String(target), sortOrder: slot?.sortOrder ?? 0
  }
  const chapters = workspace.chapters.slice()
  if (slot) {
    if (hasDraftBody(slot) || slot.status !== 'draft') throw new Error('已有内容或受保护的章节不能替换')
    chapters[chapters.indexOf(slot)] = chapter
  } else {
    const at = draftInsertionIndex(item, ordered, workspace.outlineVolumes, chapters)
    chapters.splice(at, 0, chapter)
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    if (version(db) !== revision) throw new Error('书库已被其他窗口修改，已停止。请核对后重跑原范围。')
    if (slot) {
      const update = db.prepare(`UPDATE chapters SET outline_item_id=?,title=?,summary=?,word_target=?,content=?
        WHERE id=? AND project_id=? AND content=? AND status='draft'`)
      const { changes } = update.run(item.id, chapter.title, summary, String(target), content, slot.id, projectId, slot.content)
      if (changes !== 1) throw new Error('章节已变化，写入已取消')
    } else {
      const sort = db.prepare('UPDATE chapters SET sort_order=? WHERE id=? AND project_id=?')
      for (const [index, c] of chapters.entries()) {
        const order = (index + 1) * 1024
        if (c !== chapter && c.sortOrder !== order) sort.run(order, c.id, projectId)
      }
      chapter.sortOrder = (chapters.indexOf(chapter) + 1) * 1024
      db.prepare(`INSERT INTO chapters (id,project_id,volume_id,outline_item_id,title,summary,status,word_target,content,sort_order)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(chapter.id, projectId, item.volumeId, item.id, chapter.title, summary,
        chapter.status, chapter.wordTarget, content, chapter.sortOrder)
    }
    const outline = db.prepare(`UPDATE outline_items SET status='drafting'
      WHERE id=? AND project_id=? AND status!='done'`).run(item.id, projectId)
    if (outline.changes !== 1) throw new Error('大纲已删除或已完成')
    const total = db.prepare('SELECT sum(content_length) AS n FROM chapters WHERE project_id=?').get(projectId).n
    db.prepare('UPDATE projects SET word_count=?,last_edited=? WHERE id=?')
      .run(total.toLocaleString('zh-CN') + ' 字', new Date().toISOString(), projectId)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  if (!slot) chapters.forEach((c, index) => { c.sortOrder = (index + 1) * 1024 })
  workspace.chapters = chapters
  return countChapterCharacters(content)
}

export async function runQueue(db, args, signal, generate = generateCodexDraftText, log = console.log) {
  const revision = version(db)
  const snapshot = readWorkspaceSnapshot(db, { migrateAiRuns: false })
  const projects = snapshot?.projects.filter(p => p.id === args.project || p.title === args.project)
  if (projects?.length !== 1) throw new Error('请用 --project 指定唯一的书名或项目 ID')
  const [project] = projects
  const workspace = snapshot.workspaces[project.id]
  const style = buildProjectWritingStyleContext(project).prompt
  const ordered = draftOutlines(workspace.outlineVolumes, workspace.outlineItems)
  const range = parseDraftRange(args.range || '')
  if (!range) throw new Error('示例范围 --range 1-20')
  const error = draftRangeError(range, ordered.length)
  if (error) throw new Error(error)
  const settings = snapshot.appSettings
  if (!args['dry-run'] && settings.provider !== 'codex-cli') throw new Error('此书库尚未启用 Codex CLI')
  // Optional private notes allow an author to use spoiler-free cards instead of end-of-book bios.
  const brief = args.brief ? JSON.parse(readFileSync(args.brief, 'utf8')) : {}
  for (let number = range.start; number <= range.end; number++) {
    signal.throwIfAborted()
    if (version(db) !== revision) throw new Error('检测到书库外部修改，请核对后重跑')
    const item = ordered[number - 1]
    const slot = draftSlot(item, workspace.chapters)
    const label = item.title
    if (item.status === 'done' || (slot && (hasDraftBody(slot) || slot.status !== 'draft'))) {
      log(label, '跳过已有正文或已完成章节')
      continue
    }
    const volume = workspace.outlineVolumes.find(v => v.id === item.volumeId)
    if (!volume || !item.summary.trim()) throw new Error(label + ' 缺失分卷或细纲')
    const target = Number(args.target ?? parseChapterWordTarget(item.wordTarget))
    if (!Number.isInteger(target) || target < 500 || target > 10000) throw new Error(label + ' 目标字数应为 500 至 10000')
    const notes = brief.chapters?.[number] ?? {}
    const references = notes.references ?? draftReferences(item, workspace)
    if (!Array.isArray(references) || !references.every(v => typeof v === 'string')) throw new Error('请检查参考资料格式')
    if (style) references.push('本书文风：' + style.slice(0, 1200))
    const title = /^第\s*\d+\s*章/.test(item.title) ? item.title : '第' + number + '章：' + item.title
    const input = {
      number, title, summary: item.summary, conflict: item.conflict, target,
      book: [project.title, project.genre].filter(Boolean).join(' · '), volume: volume.title, references,
      previous: draftContinuity(precedingDrafts(ordered, number, workspace.chapters)),
      instructions: [brief.instructions, notes.instructions].filter(Boolean).join('\n')
    }
    if (args['dry-run']) {
      buildAutoDraftRequest(input)
      log(label, '待生成', target)
      continue
    }
    const result = await generateAutoDraft(input, {
      generate: (request, cancel) => generate(settings, request, AbortSignal.any([cancel, AbortSignal.timeout(600_000)])),
      signal, onProgress: (stage, attempt) => log(new Date().toISOString(), label, stage, attempt)
    })
    signal.throwIfAborted()
    const length = commitDraft(db, revision, project.id, ordered, workspace, item, slot, result, target)
    log(label, '已保存', length)
  }
}

// An older desktop client can flush a stale full snapshot after the worker exits.
// On macOS refuse a live workspace before opening it. On every OS data_version also
// detects an independent writer between reading the outline and accepting a draft.
function checkClosed(file) {
  if (process.platform !== 'darwin') return
  let owners
  try {
    owners = execFileSync('/usr/sbin/lsof', ['-t', '--', file], { encoding: 'utf8', timeout: 5000 }).trim()
  } catch (error) {
    if (error.status === 1 && !error.stderr?.trim()) return
    throw new Error('无法检查书库是否正在使用，请从弧光窗口启动队列')
  }
  if (owners) throw new Error('书库正被占用，请从弧光窗口启动队列或先保存并退出对应书库')
}

async function main() {
  const { values } = parseArgs({ options: {
    workspace: { type: 'string' }, project: { type: 'string' }, range: { type: 'string' },
    target: { type: 'string' }, brief: { type: 'string' }, 'dry-run': { type: 'boolean' }
  } })
  if (!values.workspace || !values.project || !values.range) {
    throw new Error('用法：node scripts/auto-draft.mjs --workspace 书库目录 --project 书名 --range 1-20 [--dry-run] [--target 2500] [--brief 私有说明.json]')
  }
  const file = join(realpathSync(values.workspace), 'workspace.db')
  if (!existsSync(file)) throw new Error('找不到 ' + basename(file))
  if (!values['dry-run']) checkClosed(file)
  process.env.CHARACTERARC_WORKSPACE_DIR = realpathSync(values.workspace)
  const controller = new AbortController()
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => controller.abort())
  const db = new DatabaseSync(file, { readOnly: Boolean(values['dry-run']) })
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
    db.function('chapter_character_count', countChapterCharacters)
    await runQueue(db, values, controller.signal)
  } finally {
    shutdownCodexCli()
    db.close()
  }
}

if (import.meta.main) main().catch(error => {
  console.error(error.name === 'AbortError' ? '已暂停，可用原范围恢复。' : error.message)
  process.exitCode = 1
})
