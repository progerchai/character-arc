import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import test from 'node:test'
import './test-module-resolution.mjs'

// 只替换 CLI 传输，真实执行配置选路、请求校验、IPC 隔离与取消逻辑。
const stubUrl = 'data:text/javascript,' + encodeURIComponent(`
  export const calls = []
  export async function runCodexCli(settings, prompt, {signal}) {
    calls.push({ settings, prompt, signal })
    if (prompt.user === '等待') {
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    }
    if (prompt.user === '报错') throw new Error('阶段或提示词无效：不应传给渲染进程的内容')
    return { text: ' 生成结果 ' }
  }
`)
const hooks = registerHooks({
  resolve(specifier, ctx, next) {
    if (specifier === './codex-cli' && ctx.parentURL?.endsWith('/auto-draft-codex.ts')) {
      return { url: stubUrl, shortCircuit: true }
    }
    return next(specifier, ctx)
  }
})
const { calls } = await import(stubUrl)
const { generateCodexDraftText } = await import('./auto-draft-codex.ts')
const { registerAutoDraftIpc } = await import('./auto-draft-ipc.ts')
hooks.deregister()

const settings = {
  provider: 'codex-cli', model: 'manual', codexReasoningEffort: 'minimal', codexCliPath: '/saved/codex',
  apiKey: 'other-api', imageApiKey: 'other-image', activeAiProfileId: 'local',
  aiProfiles: [{ id: 'local', provider: 'codex-cli', codexRouting: { enabled: true, rules: {
    draft: { model: 'novel', effort: 'medium' }, audit: { model: 'check', effort: 'high' }
  } } }]
}
const request = { id: 'job', stage: 'draft', system: '要求', user: '正文' }
const url = 'file:///fixture/index.html'
function page() {
  const senderFrame = { url: url + '#/chapters' }
  const sender = Object.assign(new EventEmitter(), { mainFrame: senderFrame, isDestroyed: () => false })
  return { sender, senderFrame }
}
function setup(getSettings = () => settings) {
  const map = new Map()
  registerAutoDraftIpc({ handle: (name, handler) => map.set(name, handler) }, getSettings, url)
  return { generate: map.get('characterarc:auto-draft-generate'), cancel: map.get('characterarc:auto-draft-cancel') }
}

test('三阶段按已有配置分别选路，手动模式继承当前模型，不下传其他凭据', async () => {
  const signal = new AbortController().signal
  for (const [stage, model, effort] of [
    ['draft', 'novel', 'medium'], ['review', 'check', 'high'], ['repair', 'check', 'high']
  ]) {
    const before = calls.length
    assert.equal(await generateCodexDraftText(settings, { ...request, stage }, signal), '生成结果')
    assert.equal(calls.length, before + 1)
    const call = calls.at(-1)
    assert.equal(call.signal, signal)
    assert.deepEqual(call.prompt, { system: '要求', user: '正文' })
    assert.equal(call.settings.model, model)
    assert.equal(call.settings.codexReasoningEffort, effort)
    assert.equal(call.settings.apiKey + call.settings.imageApiKey, '')
    assert.equal(call.settings.aiProfiles, undefined)
  }
  await generateCodexDraftText({ ...settings, aiProfiles: [] }, request, signal)
  assert.equal(calls.at(-1).settings.model, 'manual')
  assert.equal(calls.at(-1).settings.codexReasoningEffort, 'minimal')
})

test('已取消、配置不符、无效阶段、空正文均不启动 CLI', async () => {
  const before = calls.length
  const signal = new AbortController().signal
  await assert.rejects(generateCodexDraftText(settings, request, AbortSignal.abort()), { name: 'AbortError' })
  await assert.rejects(generateCodexDraftText({ ...settings, provider: 'openai' }, request, signal), /Codex CLI/)
  for (const patch of [{ stage: 'other' }, { stage: 'constructor' }, { user: ' ' }, { system: 1 }]) {
    await assert.rejects(generateCodexDraftText(settings, { ...request, ...patch }, signal), /无效/)
  }
  assert.equal(calls.length, before)
})

test('IPC 仅采信应用设置，拒绝外部页面和子帧，过滤 CLI 错误', async () => {
  let current = { ...settings, aiProfiles: [] }
  const { generate } = setup(() => current)
  const owner = page()
  await assert.rejects(generate({ ...owner, senderFrame: { url } }, request), /主窗口/)
  const external = page()
  external.senderFrame.url = 'https://example.test/'
  await assert.rejects(generate(external, request), /主窗口/)
  await assert.rejects(generate(owner, { ...request, id: '' }), /标识/)
  await generate(owner, { ...request, model: 'ignored', codexCliPath: '/bad', settings: { provider: 'other' } })
  assert.equal(calls.at(-1).settings.codexCliPath, '/saved/codex')
  current = { ...current, model: 'changed' }
  await generate(owner, request)
  assert.equal(calls.at(-1).settings.model, 'changed')
  await assert.rejects(generate(owner, { ...request, user: '报错' }), err =>
    err.message.includes('自动续写失败') && !err.message.includes('不应传给'))
  assert.deepEqual(owner.sender.eventNames(), [])
})

test('不同窗口可以复用标识，取消互不影响；重载、崩溃和关闭时清理任务', async () => {
  const { generate, cancel } = setup()
  const a = page()
  const b = page()
  const waiting = { ...request, user: '等待' }
  const first = generate(a, waiting)
  await assert.rejects(generate(a, waiting), /正在运行/)
  const second = generate(b, waiting)
  const otherSignal = calls.at(-1).signal
  await cancel(a, waiting.id)
  await assert.rejects(first, /已取消/)
  assert.equal(otherSignal.aborted, false)
  b.sender.emit('destroyed')
  await assert.rejects(second, /已取消/)
  assert.deepEqual(b.sender.eventNames(), [])
  for (const event of ['render-process-gone', 'did-navigate']) {
    const pending = generate(a, waiting)
    a.sender.emit(event)
    await assert.rejects(pending, /已取消/)
    assert.deepEqual(a.sender.eventNames(), [])
  }
  await cancel(a, waiting.id)
  assert.equal(await generate(a, request), '生成结果')
})
