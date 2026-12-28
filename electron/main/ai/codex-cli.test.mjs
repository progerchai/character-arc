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
