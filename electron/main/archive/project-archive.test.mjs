import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import JSZip from 'jszip'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@shared/')) {
      return nextResolve(new URL(`../../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    }
    if (specifier.startsWith('.') && context.parentURL) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(candidate)) return nextResolve(candidate.href, context)
    }
    return nextResolve(specifier, context)
  }
})

const { importProjectArchive } = await import('./project-archive.ts')

test('导入带有跨卷排序冲突的旧归档后，新三章仍在末卷末尾', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'characterarc-chapter-order-archive-'))
  try {
    const zip = new JSZip()
    zip.file('manifest.json', JSON.stringify({ app: 'CharacterArc', archiveVersion: '1.0' }))
    zip.file('project.json', JSON.stringify({ id: 'source', title: '旧工程' }))
    zip.file('workspace/outline.json', JSON.stringify({
      outlineVolumes: [{ id: 'v1', title: '第一卷' }, { id: 'v2', title: '末卷' }], outlineItems: []
    }))
    const oldChapters = Array.from({ length: 60 }, (_, i) => ({
      id: `old-${i + 1}`, volumeId: 'v1', title: `旧第${i + 1}章`, content: `正文${i + 1}`, sortOrder: (i + 1) * 1024
    }))
    const newChapters = Array.from({ length: 3 }, (_, i) => ({
      id: `new-${i + 61}`, volumeId: 'v2', title: `第${i + 61}章`, content: `末卷正文${i + 61}`, sortOrder: i
    }))
    zip.file('workspace/chapters.json', JSON.stringify([...newChapters, ...oldChapters]))
    const filePath = join(directory, 'old.carc')
    await writeFile(filePath, await zip.generateAsync({ type: 'nodebuffer' }))
    let saved
    const result = await importProjectArchive({
      db: {}, filePath, mode: 'new-project', modules: ['project', 'outline', 'chapters'],
      readWorkspaceSnapshot: () => ({ projects: [], workspaces: {}, knowledgeDocuments: [], referenceWorks: [] }),
      writeWorkspaceSnapshot: (_db, payload) => { saved = payload }
    })
    const chapters = saved.workspaces[result.selectedProjectId].chapters
    assert.equal(chapters.length, 63)
    assert.deepEqual(chapters.slice(-3).map(item => item.title), ['第61章', '第62章', '第63章'])
    assert.equal(chapters[60].content, '末卷正文61')
    assert.equal(chapters[62].content, '末卷正文63')
    assert.ok(chapters.every((item, index) => index === 0 || item.sortOrder > chapters[index - 1].sortOrder))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

for (const { name, premise, modules, expected } of [
  { name: '覆盖项目资料时更新独立简介', premise: '归档简介', modules: ['project'], expected: '归档简介' },
  { name: '覆盖项目资料时保留主动清空的简介', premise: '', modules: ['project'], expected: '' },
  { name: '旧归档覆盖项目资料时移除目标项目简介以允许兼容恢复', premise: undefined, modules: ['project'], expected: undefined },
  { name: '未选择项目资料模块时保留目标简介', premise: '归档简介', modules: ['referenceWorks'], expected: '目标简介' }
]) {
  test(name, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'characterarc-premise-archive-'))
    try {
      const zip = new JSZip()
      zip.file('manifest.json', JSON.stringify({ app: 'CharacterArc', archiveVersion: '1.0' }))
      zip.file('project.json', JSON.stringify({ id: 'source', title: '归档项目', premise }))
      const filePath = join(directory, 'project.carc')
      await writeFile(filePath, await zip.generateAsync({ type: 'nodebuffer' }))

      const snapshot = {
        selectedProjectId: 'target',
        projects: [{ id: 'target', title: '目标项目', premise: '目标简介' }],
        workspaces: { target: { chapters: [], aiRuns: [] } },
        knowledgeDocuments: [],
        referenceWorks: []
      }
      let saved
      await importProjectArchive({
        db: {},
        filePath,
        mode: 'overwrite-project',
        targetProjectId: 'target',
        modules,
        readWorkspaceSnapshot: () => snapshot,
        writeWorkspaceSnapshot: (_db, payload) => { saved = payload }
      })

      assert.equal(saved.projects[0].premise, expected)
      assert.equal(saved.projects[0].title, modules.includes('project') ? '归档项目' : '目标项目')
      assert.equal(snapshot.projects[0].premise, '目标简介')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
}

test('整书往返到新项目时按类型重映射大纲引用，部分覆盖不串联未导入的资料', async () => {
  const { exportProjectArchive } = await import('./project-archive.ts')
  const { normalizeWorkspacePayload } = await import('../workspace-types.ts')
  const { ensureWorkspaceDb, closeWorkspaceDbForRollback, readWorkspaceSnapshot, writeWorkspaceSnapshot } =
    await import('../workspace-store.ts')
  const directory = await mkdtemp(join(tmpdir(), 'characterarc-outline-links-'))
  const previousDir = process.env.CHARACTERARC_WORKSPACE_DIR
  process.env.CHARACTERARC_WORKSPACE_DIR = directory
  try {
    const db = await ensureWorkspaceDb()
    const filePath = join(directory, 'outline.carc')
    const source = normalizeWorkspacePayload({
      theme: 'ocean', selectedProjectId: 'source', projects: [{ id: 'source', title: '测试作品' }],
      characters: ['a', 'b'].map(id => ({ id, name: id, role: '', description: '', avatar: '', tags: [] })),
      organizations: [{ id: 'org', name: '山庄', type: '门派', description: '', motto: '', color: '' }],
      worldviewEntries: [{ id: 'rule', title: '禁令', type: '规则', content: '夜禁' }],
      outlineVolumes: [{ id: 'v', title: '卷一', wordTarget: '', summary: '' }],
      outlineItems: [{
        id: 'o', volumeId: 'v', title: '夜行', summary: '', conflict: '', wordTarget: '',
        relatedCharacterIds: ['b', 'missing', 'org', 'a'], relatedOrganizationIds: ['org', 'a'],
        relatedWorldviewIds: ['rule', 'v']
      }]
    })
    writeWorkspaceSnapshot(db, source)

    // Node 测试进程不启动 Electron，仅替代导出清单读取版本号的调用。
    const previousRequire = globalThis.require
    try {
      globalThis.require = name => {
        assert.equal(name, 'electron')
        return { app: { getVersion: () => 'test' } }
      }
      await exportProjectArchive({ db, filePath, projectId: 'source', readWorkspaceSnapshot })
    } finally {
      if (previousRequire === undefined) delete globalThis.require
      else globalThis.require = previousRequire
    }

    const options = { db, filePath, readWorkspaceSnapshot, writeWorkspaceSnapshot }
    const result = await importProjectArchive({ ...options, mode: 'new-project' })
    const saved = readWorkspaceSnapshot(db)
    const copy = saved.workspaces[result.selectedProjectId]
    const [item] = copy.outlineItems
    assert.notEqual(result.selectedProjectId, 'source')
    assert.equal(item.volumeId, copy.outlineVolumes[0].id)
    assert.deepEqual(item.relatedCharacterIds, ['b', 'a'].map(name => copy.characters.find(c => c.name === name).id))
    assert.deepEqual(item.relatedOrganizationIds, [copy.organizations[0].id])
    assert.deepEqual(item.relatedWorldviewIds, [copy.worldviewEntries[0].id])
    assert.deepEqual(saved.workspaces.source.outlineItems[0].relatedCharacterIds, ['b', 'missing', 'org', 'a'])

    // 关系模块会连带导入角色与组织，但不会带入世界观。
    const linked = await importProjectArchive({ ...options, mode: 'new-project', modules: ['outline', 'relations'] })
    const related = readWorkspaceSnapshot(db).workspaces[linked.selectedProjectId]
    const [linkedItem] = related.outlineItems
    assert.deepEqual(linkedItem.relatedCharacterIds, ['b', 'a'].map(name => related.characters.find(c => c.name === name).id))
    assert.deepEqual(linkedItem.relatedOrganizationIds, [related.organizations[0].id])
    assert.deepEqual(linkedItem.relatedWorldviewIds, [])

    // 覆盖源项目时故意让目标保留相同的旧 ID，不能误绑未选中的人物或组织。
    await importProjectArchive({ ...options, mode: 'overwrite-project', targetProjectId: 'source', modules: ['outline', 'worldview'] })
    const partial = readWorkspaceSnapshot(db).workspaces.source
    const [partialItem] = partial.outlineItems
    assert.equal(partial.characters.length, 2)
    assert.equal(partial.organizations[0].id, 'org')
    assert.deepEqual(partialItem.relatedCharacterIds, [])
    assert.deepEqual(partialItem.relatedOrganizationIds, [])
    assert.deepEqual(partialItem.relatedWorldviewIds, [partial.worldviewEntries[0].id])
  } finally {
    closeWorkspaceDbForRollback()
    if (previousDir === undefined) delete process.env.CHARACTERARC_WORKSPACE_DIR
    else process.env.CHARACTERARC_WORKSPACE_DIR = previousDir
    await rm(directory, { recursive: true, force: true })
  }
})
