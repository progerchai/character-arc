import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildAutoDraftRequest, buildAutoReviewRequest, buildAutoRepairRequest,
  countAutoDraftCharacters, generateAutoDraft, normalizeAutoDraftText,
  parseAutoDraftReview, validateAutoDraftText
} from './auto-draft.ts'

const input = {
  number: 4, title: '第4章：翻过矮墙', book: '归巷 · 悬疑', volume: '雨巷', target: 500,
  summary: '她把旧钥匙交给看门人，翻墙回到旧宅。', conflict: '她不能惊动邻居。',
  references: ['她左手提灯。\n第５章：来客现身。\n此人是失踪的兄长。', '【结局】凶手逃走。'],
  previous: ['第2章 · 锁已换过。', '第3章 · 门上了锁。', '“钥匙呢？”他伸出手。'],
  instructions: '保持第三人称。'
}
const body = Array.from({ length: 25 }, (_, n) => `她走到第${n + 1}级石阶前，回头朝巷口望了一眼。`).join('\n')
const note = '钥匙交给看门人，她翻墙进了旧宅。'
const clean = JSON.stringify({ issues: [], note })

function sequence(...replies) {
  const calls = []
  const progress = []
  const { signal } = new AbortController()
  const options = {
    signal,
    onProgress(stage, attempt) { progress.push([stage, attempt]) },
    async generate(request, passedSignal) {
      assert.equal(passedSignal, signal)
      calls.push(request)
      const next = replies.shift()
      if (next instanceof Error) throw next
      assert.equal(typeof next, 'string', '模拟响应已经用尽')
      return next
    }
  }
  return { calls, options, progress }
}

test('所有阶段沿用本章边界，隔离未来条目，保留上章末句和写作要求', () => {
  const snapshot = structuredClone(input)
  for (const req of [buildAutoDraftRequest(input), buildAutoReviewRequest(input, body), buildAutoRepairRequest(input, body, ['场景断裂'])]) {
    for (const item of [input.book, input.volume, input.title, input.summary, input.conflict, input.instructions, ...input.previous, '她左手提灯。']) {
      assert.ok(req.user.includes(item), item)
    }
    assert.doesNotMatch(req.user, /来客现身|失踪的兄长|凶手逃走/)
    assert.match(req.system, /不揭示/)
  }
  assert.doesNotMatch(buildAutoDraftRequest({ ...input, number: 1, title: '开场' }).user, /锁已换过|他伸出手/)
  assert.deepEqual(input, snapshot)
})

test('正文去掉明确的本章标题与整层代码框，统一换行，按可见字符而非 UTF-16 长度计数', () => {
  const raw = '```text\r\n## 第4章 翻过矮墙\r\n　　她回过头。\r\n\r\n“走。”\n```'
  assert.equal(normalizeAutoDraftText(raw, input.title), '她回过头。\n“走。”')
  assert.equal(countAutoDraftCharacters('𠀀　甲\u200b\u2060\n乙。'), 4)
  assert.deepEqual(validateAutoDraftText('甲'.repeat(400), input), [])
  assert.match(validateAutoDraftText('甲'.repeat(399), input).join(''), /399/)
})

test('说明、审校 JSON、HTML、其他章名和尾注不会通过格式检查', () => {
  for (const invalid of [clean, '以下是完整正文：\n' + body, '<p>' + body + '</p>', body + '\n第5章 下一站', body + '\n【本章完】', body + '\n（约500字）']) {
    assert.ok(validateAutoDraftText(invalid, input).length)
  }
  assert.throws(() => parseAutoDraftReview('{"note":"只给日志"}'), /校审/)
  assert.throws(() => parseAutoDraftReview('{"note":"  ","issues":[]}'), /校审/)
})

test('生成和校审独立调用，只交付正文与承接日志', async () => {
  const mock = sequence(input.title + '\n' + body, '```json\n' + clean + '\n```')
  assert.deepEqual(await generateAutoDraft(input, mock.options), { text: body, note })
  assert.deepEqual(mock.progress, [['draft', 1], ['review', 1]])
  assert.ok(mock.calls[1].user.includes(body))
})

test('故障与无效审校共享两次重试，校审重试不会重写正文', async () => {
  const mock = sequence(new Error('断线'), body, '格式不符', clean)
  assert.equal((await generateAutoDraft(input, mock.options)).note, note)
  assert.deepEqual(mock.progress, [['draft', 1], ['draft', 2], ['review', 1], ['review', 2]])
  const failure = sequence('', body, '无', '无')
  await assert.rejects(generateAutoDraft(input, failure.options), /校审/)
  assert.equal(failure.calls.length, 4)
})

test('字数不足时先补足，审出硬伤后再修订，日志对应最终版本', async () => {
  const issue = '首段应当由左手提灯'
  const revised = body.replace('她走到', '她左手提灯走到')
  const mock = sequence(body.slice(0, 310), body, JSON.stringify({ issues: [issue], note: '旧日志' }), revised, clean)
  assert.deepEqual(await generateAutoDraft(input, mock.options), { text: revised, note })
  assert.deepEqual(mock.calls.map(r => r.stage), ['draft', 'repair', 'review', 'repair', 'review'])
  assert.match(mock.calls[1].user, /展开现有情节/)
  assert.ok(mock.calls[3].user.includes(issue))
  assert.ok(mock.calls[4].user.includes(revised))
})

test('修复有上限，持续矛盾或连续超短稿都不能作为成功交付', async () => {
  const failure = JSON.stringify({ issues: ['提前揭开身世'], note })
  const mock = sequence(body, failure, body, failure, body, failure)
  await assert.rejects(generateAutoDraft(input, mock.options), /提前揭开身世/)
  assert.equal(mock.calls.length, 6)
  const short = sequence('正文太短。', '只有两句。', '依旧很短。')
  await assert.rejects(generateAutoDraft(input, short.options), /仅有/)
  assert.equal(short.calls.length, 3)
})

test('启动前取消或输入无效不会调用模型', async () => {
  const mock = sequence()
  await assert.rejects(generateAutoDraft(input, { ...mock.options, signal: AbortSignal.abort() }), { name: 'AbortError' })
  for (const change of [{ number: 0 }, { target: 499 }, { target: 10001 }, { instructions: '字'.repeat(4001) }, { summary: '' }]) {
    await assert.rejects(generateAutoDraft({ ...input, ...change }, mock.options))
  }
  assert.equal(mock.calls.length, 0)
})

test('模型未响应也能立即中止，迟到的正文不会进入校审', async () => {
  const controller = new AbortController()
  const delayed = Promise.withResolvers()
  let calls = 0
  const run = generateAutoDraft(input, {
    signal: controller.signal,
    generate: () => { calls++; return delayed.promise }
  })
  controller.abort()
  await assert.rejects(run, { name: 'AbortError' })
  delayed.resolve(body)
  await Promise.resolve()
  assert.equal(calls, 1)
})

test('中文章号与章节范围也按揭露进度隔离，不能将本章计划当成已发生的历史', () => {
  const request = buildAutoDraftRequest({
    ...input,
    references: ['第二章：她怕黑。', '第十七章：终点甲', '第2章至第六章：终点乙', '角色卡【剧透】终点丙'],
    previous: ['第四章 · 未发生的事', '“钥匙呢？”']
  })
  assert.match(request.user, /她怕黑/)
  assert.doesNotMatch(request.user, /终点|未发生的事/)
})

test('收到模型取消错误不触发重试，校审期间的取消也不能返回稿件', async () => {
  const mock = sequence(new DOMException('中止', 'AbortError'))
  await assert.rejects(generateAutoDraft(input, mock.options), { name: 'AbortError' })
  assert.equal(mock.calls.length, 1)
  const controller = new AbortController()
  const calls = []
  await assert.rejects(generateAutoDraft(input, {
    signal: controller.signal,
    generate: async ({ stage }) => {
      calls.push(stage)
      if (stage === 'draft') return body
      controller.abort()
      return clean
    }
  }), { name: 'AbortError' })
  assert.deepEqual(calls, ['draft', 'review'])
})
