import test from 'node:test'
import assert from 'node:assert/strict'
import { createPinia, setActivePinia } from 'pinia'
import { registerHooks } from 'node:module'
import { existsSync } from 'node:fs'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@/')) return next(new URL('../../' + specifier.slice(2) + '.ts', import.meta.url).href, context)
    if (specifier.startsWith('@shared/')) return next(new URL('../../../../electron/shared/' + specifier.slice(8) + '.ts', import.meta.url).href, context)
    if (specifier.startsWith('.') && context.parentURL && !specifier.endsWith('.ts')) {
      const url = new URL(specifier + '.ts', context.parentURL)
      if (existsSync(url)) return next(url.href, context)
    }
    return next(specifier, context)
  }
})
const { useAppStore } = await import('../../stores/app.ts')
const { useAutoDraftStore } = await import('../../stores/autoDraft.ts')
const { draftSlot, draftRangeError, draftContinuity, precedingDrafts, draftOutlines,
  hasDraftBody, draftHtml, draftReferences, parseDraftRange } = await import('./autoDraft.ts')

const volumes = [{ id: 'a', title: '山' }, { id: 'b', title: '海' }]
const outline = n => ({
  id: 'o' + n, title: '第' + n + '章：山海', summary: '山林试炼', status: 'planned',
  volumeId: n < 3 ? 'a' : 'b', wordTarget: '500', sortOrder: n, conflict: '何时下山'
})
const chapter = (n, content = '') => ({
  id: 'c' + n, title: outline(n).title, summary: '自写摘要', outlineItemId: 'o' + n,
  volumeId: outline(n).volumeId, wordTarget: '500', status: 'draft', content, sortOrder: n * 1024
})
const options = { start: 1, end: 3, instructions: '慢叙', target: null }
const body = n => '山风吹来' + String(n) + '。' + '一二三四五六七八九十'.repeat(50)
const review = JSON.stringify({ issues: [], note: '山顶已过夜。' })

test('按分卷和序号排序，解析一基范围和全角命令', () => {
  for (const command of ['续写第1～20章', '１—２０', '第1章至第20章', '1-20']) {
    assert.deepEqual(parseDraftRange(command), { start: 1, end: 20 })
  }
  assert.deepEqual(parseDraftRange('第8章'), { start: 8, end: 8 })
  assert.equal(parseDraftRange('1-2-3'), null)
  for (const range of ['0-1', '4-2', '1-4']) assert.ok(draftRangeError(parseDraftRange(range), 3))
  assert.deepEqual(draftOutlines(volumes, [3, 2, 1].map(outline)).map(x => x.id), ['o1', 'o2', 'o3'])
})

test('不覆盖未加载的正文、图片或多重匹配的同章空稿', () => {
  assert.ok(hasDraftBody({ contentLoaded: false, content: '', contentLength: 4 }))
  assert.ok(hasDraftBody({ content: '<p><img src="art"></p>' }))
  assert.ok(!hasDraftBody({ content: '<p>&nbsp;<br></p>' }))
  assert.equal(draftHtml('一\n二<&'), '<p>一</p><p>二&lt;&amp;</p>')
  const other = { ...chapter(1), id: 'other', outlineItemId: '', title: '第1章：新章节' }
  assert.throws(() => draftSlot(outline(1), [chapter(1), other]), /绑定冲突/)
  assert.equal(draftSlot(outline(1), [other]).id, 'other')
})

test('摘要优先承接记录，隔章不当作上章，按角色名关联导入的人物卡', () => {
  const old = { ...chapter(1, '旧章末尾'), summary: '旧摘要\n\n【承接记录】新日志' }
  const rows = [1, 2, 3].map(outline)
  const previous = draftContinuity(precedingDrafts(rows, 3, [old]))
  assert.match(previous[0], /新日志/)
  assert.doesNotMatch(previous[0], /旧摘要/)
  assert.doesNotMatch(previous.at(-1), /旧章末尾/)
  assert.match(previous.at(-1), /尚无正文/)
  const data = { characters: [{ id: 'new', name: '小李', role: '甲', description: '性格。' }],
    organizations: [], worldviewEntries: [], characterRelationships: [] }
  assert.match(draftReferences({ ...outline(1), relatedCharacterIds: ['小李'] }, data)[0], /小李/)
})

async function setup({ initial = [], items = [1, 2, 3].map(outline), generate, storage = new Map() } = {}) {
  let saved = 0
  const requests = [], cancelled = []
  let workspace = { outlineVolumes: volumes, outlineItems: items, chapters: initial }
  const api = {
    loadWorkspace: async () => ({ success: true, payload: {
      appSettings: { provider: 'codex-cli' }, projects: [{ id: 'p', title: '书名' }],
      workspaces: { p: workspace }, selectedProjectId: 'p'
    } }),
    readChapterFromDb: async (project, id) => ({ success: true, result: workspace.chapters.find(c => c.id === id) }),
    async saveWorkspace(payload) {
      saved++
      workspace = structuredClone(payload.workspaces.p)
      return { success: true }
    },
    async generateAutoDraftText(req) {
      requests.push(req)
      return generate ? generate(req) : req.stage === 'review' ? review : body(requests.length)
    },
    async cancelAutoDraftText(id) { cancelled.push(id) }
  }
  globalThis.localStorage = { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) }
  globalThis.window = { setTimeout() { return 1 }, clearTimeout() {},
    characterArc: new Proxy(api, { get(o, k) { return k.startsWith('on') ? () => () => {} : o[k] } }) }
  setActivePinia(createPinia())
  const app = useAppStore()
  assert.ok(await app.initialize())
  app.currentView = 'workbench'
  return { app, queue: useAutoDraftStore(), requests, storage, cancelled,
    saved: () => saved, chapters: () => workspace.chapters }
}

async function idle(queue) {
  for (let n = 0; queue.busy && n < 30; n++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(queue.busy, false)
}

test('书库无正文即可开始，错卷或跨页不会抢焦点，每章保存后再读取上一章', async () => {
  const { app, queue, requests, saved, chapters } = await setup()
  queue.start(options)
  await idle(queue)
  assert.equal(queue.job.status, 'completed', queue.job.error)
  assert.equal(app.currentView, 'workbench')
  assert.equal(saved(), 3)
  assert.equal(requests.length, 6)
  assert.match(requests[2].user, /山顶已过夜/)
  assert.match(requests[2].user, /山风吹来1/)
  assert.deepEqual(chapters().map(c => c.outlineItemId), ['o1', 'o2', 'o3'])
})

test('中间插入，空稿保留手写摘要，已有正文及已完成大纲自动跳过', async () => {
  const { queue, requests, chapters } = await setup({ initial: [chapter(2), chapter(3, '不动的正文')],
    items: [outline(1), outline(2), outline(3), { ...outline(4), status: 'done' }] })
  queue.start({ ...options, end: 4 })
  await idle(queue)
  assert.equal(queue.job.status, 'completed', queue.job.error)
  assert.equal(queue.job.skipped, 2)
  assert.equal(requests.length, 4)
  assert.deepEqual(chapters().map(c => c.outlineItemId), ['o1', 'o2', 'o3'])
  assert.equal(chapters()[1].summary, '自写摘要\n\n【承接记录】山顶已过夜。')
  assert.equal(chapters()[2].content, '不动的正文')
})

test('暂停会取消正在生成的请求，迟到的结果被丢弃，断点可跨实例继续', async () => {
  const gate = Promise.withResolvers()
  const begun = Promise.withResolvers()
  const s = await setup({ generate: () => { begun.resolve(); return gate.promise } })
  s.queue.start(options)
  await begun.promise
  s.queue.stop()
  gate.resolve(body(1))
  await idle(s.queue)
  assert.equal(s.cancelled[0], s.requests[0].id)
  assert.equal(s.saved(), 0)
  const next = await setup({ storage: s.storage })
  assert.equal(next.queue.job.status, 'paused')
  await next.queue.resume()
  assert.equal(next.queue.job.status, 'completed', next.queue.job.error)
  assert.equal(next.saved(), 3)
  assert.equal(s.storage.size, 0)
})

test('生成期间用户改稿，原文不被迟到结果覆盖', async () => {
  const gate = Promise.withResolvers()
  const begun = Promise.withResolvers()
  const s = await setup({ initial: [chapter(1)], generate: req => {
    if (req.stage === 'review') return review
    begun.resolve()
    return gate.promise
  } })
  s.queue.start(options)
  await begun.promise
  s.app.updateChapter('c1', { content: '我的修改' }, { persist: false })
  gate.resolve(body(1))
  await idle(s.queue)
  assert.equal(s.app.chapters[0].content, '我的修改')
  assert.equal(s.saved(), 0)
  assert.match(s.queue.job.error, /已修改/)
  s.queue.stop(true)
  assert.equal(s.storage.size, 0)
})

test('切到其他作品时暂停且隔离断点；未返回的生成结果不能写回', async () => {
  const gate = Promise.withResolvers()
  const begun = Promise.withResolvers()
  const s = await setup({ generate: () => { begun.resolve(); return gate.promise } })
  s.queue.start(options)
  await begun.promise
  s.app.selectedProjectId = 'other'
  gate.resolve(body(1))
  await idle(s.queue)
  assert.equal(s.saved(), 0)
  assert.equal(s.queue.job, null)
  s.app.selectedProjectId = 'p'
  assert.equal(s.queue.job.status, 'paused')
  assert.equal(s.cancelled.length, 1)
})

test('已保存一章后取消不会移除已完成的正文', async () => {
  const begun = Promise.withResolvers()
  let i = 0
  const s = await setup({ generate: req => {
    if (req.stage === 'review') return review
    if (++i === 1) return body(1)
    begun.resolve()
    return new Promise(() => {})
  } })
  s.queue.start(options)
  await begun.promise
  assert.equal(s.saved(), 1)
  assert.equal(s.queue.done, 1)
  s.queue.stop(true)
  await idle(s.queue)
  assert.equal(s.queue.job.status, 'cancelled')
  assert.equal(s.storage.size, 0)
  assert.equal(s.chapters().length, 1)
  assert.match(s.chapters()[0].content, /山风吹来1/)
})

test('错误停在当前章节，恢复后从该章继续，不重复请求先前章节', async () => {
  let failure = true
  const s = await setup({ generate: req => {
    if (req.stage === 'review') return review
    if (req.user.includes('"章号":2') && failure) throw new Error('模拟限额')
    return body(Number(req.user.match(/"章号":(\d+)/)[1]))
  } })
  s.queue.start(options)
  await idle(s.queue)
  assert.equal(s.saved(), 1)
  assert.equal(s.queue.job.status, 'error')
  assert.equal(s.queue.position, 2)
  assert.match(s.queue.job.error, /模拟限额/)
  failure = false
  await s.queue.resume()
  assert.equal(s.queue.job.status, 'completed', s.queue.job.error)
  assert.equal(s.saved(), 3)
  assert.equal(s.requests.filter(r => r.stage === 'draft' && r.user.includes('"章号":1')).length, 1)
})
