import assert from 'node:assert/strict'
import test from 'node:test'

import './test-module-resolution.mjs'
const { buildCodexExecArgs, parseCodexJsonLine, resolveCodexCommand } = await import('./codex-cli.ts')
const { normalizeSettings, validateSettings } = await import('./settings.ts')
import { getAiProviderCatalogEntry, shouldTryStreamingAgent } from '../../shared/ai-provider-catalog.ts'

const codexSettings = {
  provider: 'codex-cli',
  model: '',
  apiKey: '',
  baseUrl: '',
  codexCliPath: '',
  codexReasoningEffort: 'default',
  embeddingModel: '',
  imageModel: '',
  imageApiKey: '',
  imageBaseUrl: ''
}

test('Codex CLI 预设不要求 API 地址或 Key，并使用 default 模型', () => {
  const preset = getAiProviderCatalogEntry('codex-cli')
  const normalized = normalizeSettings(codexSettings)

  assert.equal(preset?.transport, 'codex-cli')
  assert.equal(preset?.supportsEmbedding, false)
  assert.equal(normalized.model, 'default')
  assert.equal(normalized.baseUrl, '')
  assert.doesNotThrow(() => validateSettings(normalized))
  assert.equal(shouldTryStreamingAgent('global-assistant', 'codex-cli', 'default'), false)
})

test('Codex exec 使用只读 JSONL 与 stdin，并传递模型和推理强度', () => {
  const args = buildCodexExecArgs({
    ...codexSettings,
    model: 'gpt-5.6-sol',
    codexReasoningEffort: 'high'
  })

  assert.deepEqual(args.slice(0, 6), [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--sandbox',
    'read-only',
    '-c'
  ])
  assert.ok(args.includes('features.shell_tool=false'))
  assert.ok(args.includes('model_reasoning_effort="high"'))
  assert.deepEqual(args.slice(-3), ['--model', 'gpt-5.6-sol', '-'])
})

test('Codex exec 将图片路径作为初始提示附件传入', () => {
  const args = buildCodexExecArgs(codexSettings, [
    'C:\\Temp\\scene.png',
    'C:\\Temp\\character.jpg'
  ])

  assert.deepEqual(args.slice(-5), [
    '--image',
    'C:\\Temp\\scene.png',
    '--image',
    'C:\\Temp\\character.jpg',
    '-'
  ])
})

test('Codex CLI 路径拒绝混入 shell 环境变量', () => {
  assert.throws(
    () => resolveCodexCommand({
      ...codexSettings,
      codexCliPath: 'HTTPS_PROXY=http://127.0.0.1:7890 /opt/homebrew/bin/codex'
    }),
    /只能填写可执行文件路径/
  )
})

test('Codex JSONL 事件转换为正文、推理和 token 用量', () => {
  const reasoning = []
  assert.deepEqual(
    parseCodexJsonLine(
      '{"type":"item.completed","item":{"type":"reasoning","text":"分析中"}}',
      { onTextDelta() {}, onReasoningDelta: (delta) => reasoning.push(delta) }
    ),
    {}
  )
  assert.deepEqual(reasoning, ['分析中'])
  assert.deepEqual(
    parseCodexJsonLine('{"type":"item.completed","item":{"type":"agent_message","text":"完成"}}'),
    { text: '完成' }
  )
  assert.deepEqual(
    parseCodexJsonLine('{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":8}}'),
    { usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 } }
  )
})

// 用独立的 stdio 子进程验证协议和生命周期，不调用真实模型。
const { CodexAppServer } = await import('./codex-app-server.ts')
function mockServer(t, mode = 'ok') {
  const source = `
    const lines = require('node:readline').createInterface({input:process.stdin})
    const send = message => console.log(JSON.stringify(message))
    const mode = ${JSON.stringify(mode)}
    let threads = 0
    let turns = 0
    let interrupted = 0
    let released = 0
    let ready = false
    lines.on('line', line => {
      const {id,method,params:p} = JSON.parse(line)
      const reply = result => send({id, result})
      const error = message => send({id, error:{code:-32000, message}})
      if (method === 'initialize') return mode === 'unsupported' ? error('unsupported') : reply({})
      if (method === 'initialized') {ready = true; return}
      if (!ready) return error('not initialized')
      if (method === 'thread/start') {
        if (p.sandbox !== 'read-only' || !p.ephemeral || p.approvalPolicy !== 'on-request') return error('thread policy')
        const thread = {id:'t'+(++threads)}
        return p.model === 'slow' ? setTimeout(() => reply({thread}), 120) : reply({thread})
      }
      if (method === 'thread/unsubscribe') {released++; return reply({})}
      if (method === 'turn/interrupt') {interrupted++; return reply({})}
      if (method !== 'turn/start') return error('unexpected method')
      const threadId = p.threadId
      const turnId = 'turn'+(++turns)
      const text = p.input[0].text
      const notify = (method, fields) => send({method,params:{threadId,turnId,...fields}})
      if (text === 'rejected') return error('turn rejected')
      if (text === 'disconnect') return process.exit(1)
      reply({turn:{id:turnId}})
      notify('turn/started',{turn:{id:turnId,status:'inProgress'}})
      if (text === 'failed') return notify('turn/completed',{turn:{status:'failed',error:{message:'failed turn'}}})
      if (text === 'inspect') {
        const details = JSON.stringify({turns,threads,released,interrupted,effort:p.effort,image:p.input[1]})
        notify('item/completed',{item:{type:'agentMessage',text:details}})
        return notify('turn/completed',{turn:{status:'completed'}})
      }
      notify('item/started',{item:{type:'agentMessage',phase:'commentary'}})
      notify('item/agentMessage/delta',{delta:'说明'})
      notify('item/completed',{item:{type:'agentMessage',phase:'commentary',text:'说明'}})
      notify('item/started',{item:{type:'agentMessage',phase:'final_answer'}})
      notify('item/agentMessage/delta',{delta:text})
      if (text === 'cancel') return
      setTimeout(() => {
        notify('item/completed',{item:{type:'agentMessage',phase:'final_answer',text:text+'。'}})
        notify('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:5, outputTokens:2,totalTokens:7}}})
        notify('turn/completed',{turn:{status:'completed'}})
      }, text === '甲' ? 40 : 5)
    })
  `
  const server = new CodexAppServer(process.execPath, ['-e', source, '--'], process.env, () => {})
  t.after(() => server.close())
  return (text, options = {}) => text === null ? server.warm() : server.generate({ text, imagePaths: [], ...options })
}

test('Codex 预热只建一个空线程，并行正文互不串写、流式内容不重复', async t => {
  const run = mockServer(t)
  await Promise.all([run(null), run(null)])
  const results = await Promise.all(['甲', '乙'].map(async text => {
    const deltas = []
    const result = await run(text, { handlers: { onTextDelta: value => deltas.push(value) } })
    assert.equal(deltas.join(''), text + '。')
    assert.equal(result.usage.totalTokens, 7)
    return result.text
  }))
  assert.deepEqual(results, ['甲。', '乙。'])
  const info = await run('inspect', { effort: 'medium', imagePaths: ['/tmp/插图.png'] })
  assert.deepEqual(JSON.parse(info.text), {
    turns: 3, threads: 4, released: 3, interrupted: 0, effort: 'medium',
    image: { type: 'localImage', path: '/tmp/插图.png' }
  })
})

test('Codex 仅中断取消的任务，不中断其他并发任务', async t => {
  const run = mockServer(t)
  const controller = new AbortController()
  const cancelled = run('cancel', {
    signal: controller.signal, handlers: { onTextDelta: () => controller.abort() }
  })
  const other = run('乙')
  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.equal((await other).text, '乙。')
  assert.equal(JSON.parse((await run('inspect')).text).interrupted, 1)
})

test('Codex 等待建线程时取消，不提交正文并退订迟到的空线程', async t => {
  const run = mockServer(t)
  await run(null)
  const controller = new AbortController()
  const cancelled = run('不会发送', { model: 'slow', signal: controller.signal })
  setTimeout(() => controller.abort(), 15)
  await assert.rejects(cancelled, { name: 'AbortError' })
  await new Promise(resolve => setTimeout(resolve, 180))
  const info = JSON.parse((await run('inspect')).text)
  assert.equal(info.released, 2)
  assert.equal(info.turns, 1)
})

test('Codex 只在提交前兼容回退，提交后遇到错误、断线均不重放', async t => {
  assert.equal(await mockServer(t, 'unsupported')('甲'), null)
  const run = mockServer(t)
  await assert.rejects(run('rejected'), /turn rejected/)
  await assert.rejects(run('failed'), /failed turn/)
  await assert.rejects(run('disconnect'), /断开/)
})

const { normalizeTaskSettings, resolveCodexGroup } = await import('./codex-task-settings.ts')
const { normalizeCodexRouting } = await import('../../shared/codex-routing.ts')

function withRouting(rules = {}) {
  return {
    ...codexSettings, model: 'manual', codexReasoningEffort: 'xhigh', activeAiProfileId: 'local',
    aiProfiles: [
      { ...codexSettings, name: '其他配置', id: 'other', model: 'other' },
      { ...codexSettings, name: '本机', id: 'local', model: 'manual', codexReasoningEffort: 'xhigh',
        codexRouting: normalizeCodexRouting({ enabled: true, rules }) }
    ]
  }
}

test('Codex 自动分配为每个子任务单独选择模型与推理强度，保留顶部选择', () => {
  const raw = withRouting()
  const original = structuredClone(raw)
  for (const [task, group, model, effort] of [
    ['outline-item', 'plan', 'gpt-6.3-astra', 'high'],
    ['character-card', 'setting', 'gpt-6.3-astra', 'medium'],
    ['chapter-first-draft', 'draft', 'gpt-6.3-astra', 'medium'],
    ['premise-enhance', 'polish', 'gpt-6.2-sol', 'low'],
    ['chapter-repair', 'audit', 'gpt-6.3-astra', 'high'],
    ['state-backfill', 'summary', 'gpt-6.2-sol', 'low'],
    ['assistant-intent', 'chat', 'manual', 'xhigh']
  ]) {
    const selected = normalizeTaskSettings(raw, task)
    assert.equal(selected.model, model)
    assert.equal(selected.codexReasoningEffort, effort)
    assert.deepEqual(selected.codexSelection, { group, effort })
    assert.equal(selected.aiProfiles, undefined)
    const args = buildCodexExecArgs(selected)
    assert.ok(args.includes(model))
    assert.ok(args.includes('model_reasoning_effort="' + effort + '"'))
  }
  assert.deepEqual(raw, original)
})

test('Codex 旧配置、手动模式、非 Codex、非当前配置和封面不改变选择', () => {
  const raw = withRouting()
  for (const settings of [codexSettings, { ...raw, provider: 'openai' }, { ...raw, activeAiProfileId: 'other' },
    { ...raw, activeAiProfileId: 'missing' }]) {
    assert.deepEqual(normalizeTaskSettings(settings, 'chapter-audit'), normalizeSettings(settings))
  }
  assert.deepEqual(normalizeTaskSettings(raw, 'cover-generate'), normalizeSettings(raw))
  raw.aiProfiles[1].codexRouting.enabled = false
  assert.deepEqual(normalizeTaskSettings(raw, 'chapter-audit'), normalizeSettings(raw))
})

test('Codex 允许独立跟随模型或强度、使用 CLI 默认，并修复非法选项', () => {
  const raw = withRouting({
    draft: { model: ' custom ', effort: 'inherit' },
    plan: { model: 'inherit', effort: 'low' },
    audit: { model: 'default', effort: 'default' },
    polish: { model: '--bad', effort: 'invalid' }
  })
  for (const [task, model, effort] of [
    ['chapter-first-draft', 'custom', 'xhigh'], ['outline-batch', 'manual', 'low'],
    ['chapter-audit', 'default', 'default'], ['chapter-humanize', 'gpt-6.2-sol', 'low']
  ]) {
    const selected = normalizeTaskSettings(raw, task)
    assert.equal(selected.model, model)
    assert.equal(selected.codexReasoningEffort, effort)
  }
  const args = buildCodexExecArgs(normalizeTaskSettings(raw, 'chapter-audit'))
  assert.ok(!args.includes('--model') && !args.some(arg => arg.startsWith('model_reasoning_effort=')))
})

test('Codex 助手优先使用显式快捷操作，再参考意图、阶段与用户请求', () => {
  const route = context => resolveCodexGroup('chapter-assistant', context)
  assert.equal(route({ quickAction: 'chapter-assistant-v2:polish:with-selection', stageId: 'draft' }), 'polish')
  assert.equal(route({ quickAction: 'diagnose' }), 'audit')
  assert.equal(route({ quickAction: 'continue' }), 'draft')
  assert.equal(route({ quickAction: '改写', userPrompt: '检查逻辑后再写' }), 'polish')
  assert.equal(route({ quickAction: '续写', userPrompt: '根据大纲' }), 'draft')
  assert.equal(route({ quickAction: 'assistant-v2:continue', userPrompt: '检查伏笔' }), 'audit')
  assert.equal(route({ quickAction: 'assistant-v2:continue', userPrompt: '完善大纲' }), 'plan')
  assert.equal(route({ quickAction: '问答', userPrompt: '请勿直接改写。\n\n原始用户请求：\n你好' }), 'chat')
  assert.equal(route({ intent: 'audit', stageId: 'setting' }), 'audit')
  assert.equal(route({ stageId: 'setting' }), 'setting')
  assert.equal(route({ userPrompt: '帮我改写选区，去 AI 味' }), 'polish')
  assert.equal(route({ userPrompt: '生成摘要' }), 'summary')
  assert.equal(route({ userPrompt: '这部小说的大纲怎么样' }), 'plan')
  assert.equal(route({ userPrompt: '你好' }), 'chat')
  assert.equal(resolveCodexGroup('assistant-intent', { userPrompt: '润色' }), 'chat')
  assert.equal(resolveCodexGroup('catalog-batch', { mode: 'inspiration' }), 'plan')
  assert.equal(resolveCodexGroup('chapter-first-draft', { userPrompt: '大纲' }), 'draft')
})

test('Codex 本机模型列表隐藏不可见项并提供每个模型的推理强度', async () => {
  const { parseCodexModels } = await import('./codex-cli.ts')
  const models = parseCodexModels('models\n' + JSON.stringify({ models: [
    { slug: 'private', visibility: 'hide' },
    { slug: 'listed', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }] }
  ] }))
  assert.deepEqual(models.map(model => model.id), ['default', 'listed'])
  assert.deepEqual(models[1].efforts, ['low', 'medium'])
  assert.equal(parseCodexModels('invalid'), null)
})

test('Codex 任务配置与调用日志写入工作区，关闭重开后仍可使用', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const ws = await import('../workspace-store.ts')
  const { buildRunMeta } = await import('./runtime/run-meta.ts')
  const dir = await mkdtemp(join(tmpdir(), 'arc-routing-'))
  const previous = process.env.CHARACTERARC_WORKSPACE_DIR
  process.env.CHARACTERARC_WORKSPACE_DIR = dir
  t.after(async () => {
    ws.closeWorkspaceDbForRollback()
    if (previous === undefined) delete process.env.CHARACTERARC_WORKSPACE_DIR
    else process.env.CHARACTERARC_WORKSPACE_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })
  const db = await ws.ensureWorkspaceDb()
  const raw = withRouting({ draft: { model: 'custom', effort: 'high' } })
  ws.writeAppSettingsRow(db, raw, { theme: 'ocean', selectedProjectId: '' })
  const snapshot = ws.readWorkspaceSnapshot(db)
  const selected = normalizeTaskSettings(snapshot.appSettings, 'chapter-first-draft')
  const now = new Date().toISOString()
  const run = buildRunMeta('chapter-first-draft', '', undefined, selected, 'success', now, now,
    { totalTokens: 42 }, [], [], false, '测试', '')
  snapshot.aiRuns = [{ ...run, id: 'test-id' }]
  ws.writeWorkspaceSnapshot(db, snapshot)
  ws.closeWorkspaceDbForRollback()
  const saved = ws.readWorkspaceSnapshot(await ws.ensureWorkspaceDb())
  assert.deepEqual(saved.appSettings.aiProfiles[1].codexRouting, raw.aiProfiles[1].codexRouting)
  assert.equal(saved.appSettings.model, 'manual')
  assert.equal(saved.aiRuns[0].model, 'custom')
  assert.deepEqual(saved.aiRuns[0].codexSelection, { group: 'draft', effort: 'high' })
  assert.deepEqual(saved.aiRuns[0].usage, { totalTokens: 42 })
})
