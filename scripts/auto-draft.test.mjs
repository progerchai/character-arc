import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runQueue } from './auto-draft.mjs'

const { normalizeWorkspacePayload } = await import('../electron/main/workspace-types.ts')
const { ensureWorkspaceDb, readWorkspaceSnapshot, writeWorkspaceSnapshot, closeWorkspaceDbForRollback } =
  await import('../electron/main/workspace-store.ts')
const signal = new AbortController().signal
const args = { project: '测试书', range: '续写第1～3章' }
const original = '<p>保留的原文。</p>'
const noLog = () => {}

async function fresh(t) {
  const before = process.env.CHARACTERARC_WORKSPACE_DIR
  const folder = mkdtempSync(join(tmpdir(), 'arc-queue-'))
  process.env.CHARACTERARC_WORKSPACE_DIR = folder
  t.after(() => {
    closeWorkspaceDbForRollback()
    if (before === undefined) delete process.env.CHARACTERARC_WORKSPACE_DIR
    else process.env.CHARACTERARC_WORKSPACE_DIR = before
    rmSync(folder, { recursive: true, force: true })
  })
  const db = await ensureWorkspaceDb()
  const outlineItems = [1, 2, 3].map(n => ({
    id: 'o' + n, volumeId: n < 3 ? 'v1' : 'v2', title: '第' + n + '章：雨声',
    summary: '他把灯挂到第' + n + '根柱子上。', conflict: '风很大', status: 'planned', wordTarget: '500', sortOrder: n
  }))
  const snapshot = normalizeWorkspacePayload({
    theme: 'light', projects: [{ id: 'p', title: args.project, genre: '悬疑', cover: '' }], selectedProjectId: 'p',
    outlineVolumes: ['v1', 'v2'].map(id => ({ id, title: id, wordTarget: '500', summary: '旧宅' })),
    outlineItems, chapters: [
      { ...outlineItems[0], id: 'a', outlineItemId: 'o1', status: 'draft', content: original },
      { ...outlineItems[2], id: 'b', outlineItemId: 'o3', status: 'draft', content: '<p></p>' }
    ], appSettings: { provider: 'codex-cli' }
  })
  writeWorkspaceSnapshot(db, snapshot)
  return { db, file: join(folder, 'workspace.db'), read: () => readWorkspaceSnapshot(db).workspaces.p }
}

async function answer(_settings, request) {
  if (request.stage === 'review') return JSON.stringify({ note: '他把灯留在屋檐下。', issues: [] })
  const start = request.user.includes('第3章') ? '雷声未住，' : '又'
  return Array.from({ length: 25 }, (_, i) => start + '传来第' + (i+1) + '声响，他举灯往漆黑的院落里瞧去。').join('\n')
}

test('CLI skips existing prose, saves only completed chapters and resumes across volumes', async t => {
  const { db, file, read } = await fresh(t)
  const readonly = new DatabaseSync(file, { readOnly: true })
  try {
    await runQueue(readonly, { ...args, 'dry-run': true }, signal, assert.fail, noLog)
  } finally { readonly.close() }
  await assert.rejects(runQueue(db, args, signal, (s, req) => {
    if (req.user.includes('第3章')) throw new Error('网络中断')
    assert.match(req.user, /保留的原文/)
    return answer(s, req)
  }, noLog), /网络中断/)
  const partial = read().chapters
  assert.equal(partial[0].content, original)
  assert.match(partial[1].content, /院落/)
  assert.equal(partial[2].content, '<p></p>')
  await runQueue(db, args, signal, (s, req) => {
    assert.match(req.user, /他把灯留在屋檐下/)
    assert.match(req.user, /第25声响/)
    return answer(s, req)
  }, noLog)
  const completed = read()
  assert.deepEqual(completed.chapters.map(c => c.outlineItemId), ['o1','o2','o3'])
  assert.equal(completed.chapters[2].id, 'b')
  assert.deepEqual(completed.outlineItems.map(c => c.status), ['planned','drafting','drafting'])
  await runQueue(db, args, signal, assert.fail, noLog)
  assert.deepEqual(read().chapters, completed.chapters)
})

test('CLI detects outside saves during generation and never overwrites them', async t => {
  const { db, file, read } = await fresh(t)
  await assert.rejects(runQueue(db, { ...args, range: '3' }, signal, (s, req) => {
    if (req.stage === 'draft') {
      const second = new DatabaseSync(file)
      second.function('chapter_character_count', value => value.length)
      try { second.prepare("UPDATE chapters SET content='手稿' WHERE id='b'").run() }
      finally { second.close() }
    }
    return answer(s, req)
  }, noLog), /其他窗口/)
  assert.equal(read().chapters[1].content, '手稿')
  assert.equal(read().outlineItems[2].status, 'planned')
})

test('CLI cancellation during review leaves neither a chapter nor a status change', async t => {
  const { db, read } = await fresh(t)
  const before = read()
  const cancel = new AbortController()
  await assert.rejects(runQueue(db, args, cancel.signal, (s, req) => {
    if (req.stage === 'review') cancel.abort()
    return answer(s, req)
  }, noLog), { name: 'AbortError' })
  assert.deepEqual(read(), before)
})
