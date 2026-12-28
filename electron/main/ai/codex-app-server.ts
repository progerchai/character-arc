import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import type { AiRunUsage, AiStreamHandlers } from './shared-types'

type Reply = { thread?: { id: string }; turn?: { id: string } }
type Event = {
  threadId: string
  willRetry?: boolean
  error?: { message: string }
  turn?: { id: string; status: string; error?: { message: string } }
  item?: { type: string; phase?: string; text?: string }
  delta?: string
  tokenUsage?: { total: { inputTokens: number; outputTokens: number; totalTokens: number; cachedInputTokens: number; reasoningOutputTokens: number } }
}
type Pending = {
  resolve: (result: Reply) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}
type Subscription = { notify: (method: string, event: Event) => void; reject: (error: Error) => void }
type Generation = {
  text: string
  model?: string
  effort?: string
  imagePaths: string[]
  handlers?: AiStreamHandlers
  signal?: AbortSignal
}
type Result = { text: string; usage?: AiRunUsage }

function abortError(): Error {
  return new DOMException('任务已取消。', 'AbortError')
}

// 取消等待不终止共享进程。尚在创建的线程由调用方在收到 id 后释放。
function waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortError())
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/** 仅共享 stdio 连接。每个任务独立创建临时线程，正文不复用，也不写入 Codex 历史。 */
export class CodexAppServer {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly onClose: () => void
  private readonly pending = new Map<number, Pending>()
  private readonly threads = new Map<string, Subscription>()
  private readonly initialized: Promise<void>
  private nextId = 0
  private stopped = false
  private warming?: Promise<void>
  private idleTimer?: NodeJS.Timeout
  private active = 0

  constructor(program: string, prefixArgs: string[], env: NodeJS.ProcessEnv, onClose: () => void) {
    this.child = spawn(program, [
      ...prefixArgs, 'app-server', '--listen', 'stdio://',
      '-c', 'features.shell_tool=false', '-c', 'web_search="disabled"'
    ], { cwd: tmpdir(), env, stdio: 'pipe', windowsHide: true })
    this.child.stderr.resume()
    const lines = createInterface({ input: this.child.stdout })
    lines.on('line', line => this.receive(line))
    this.child.once('error', error => this.close(error))
    this.child.stdin.on('error', error => this.close(error))
    this.child.stdout.on('error', error => this.close(error))
    this.child.once('close', () => {
      lines.close()
      this.close()
    })
    this.onClose = onClose
    this.initialized = this.request('initialize', {
      clientInfo: { name: 'characterarc', title: 'CharacterArc', version: '1.0' }
    }, 8000).then(() => this.write({ method: 'initialized', params: {} }))
  }

  private write(payload: object): void {
    if (this.stopped) throw new Error('Codex CLI 连接已关闭。')
    this.child.stdin.write(JSON.stringify(payload) + '\n')
  }

  private request(method: string, params: object, ms = 15_000): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      this.write({ id, method, params })
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Codex CLI 响应超时（${method}）。`))
      }, ms)
      this.pending.set(id, { resolve, reject, timer })
    })
  }

  private receive(line: string): void {
    if (this.stopped) return
    let msg: { id?: number; method?: string; result?: Reply; error?: { message: string }; params?: Event }
    try { msg = JSON.parse(line) } catch { return }
    if (!msg || typeof msg !== 'object') return
    if (msg.id != null) {
      if (msg.method) {
        // 不向 Codex 授予外部工具、文件修改或其他交互式审批权限。
        this.write({ id: msg.id, error: { code: -32601, message: 'Unsupported client request' } })
        return
      }
      const pending = this.pending.get(msg.id)
      if (!pending) return
      clearTimeout(pending.timer)
      this.pending.delete(msg.id)
      if (msg.error) pending.reject(new Error(msg.error.message))
      else pending.resolve(msg.result ?? {})
    } else if (msg.method && msg.params?.threadId) {
      const target = this.threads.get(msg.params.threadId)
      if (!target) return
      try { target.notify(msg.method, msg.params) } catch (err) { target.reject(err as Error) }
    }
  }

  close(error = new Error('Codex CLI 连接已断开。')): void {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.idleTimer)
    this.onClose()
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    for (const thread of this.threads.values()) thread.reject(error)
    this.threads.clear()
    this.child.stdin.end()
    const child = this.child
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000).unref()
      child.once('exit', () => clearTimeout(timer))
    }
  }

  private async open(model?: string): Promise<string> {
    await this.initialized
    const reply = await this.request('thread/start', {
      cwd: tmpdir(), sandbox: 'read-only', approvalPolicy: 'on-request', ephemeral: true, model
    }, 180_000)
    if (!reply.thread?.id) throw new Error('Codex CLI 未返回临时线程。')
    return reply.thread.id
  }

  private release(threadId: string): void {
    this.threads.delete(threadId)
    void this.request('thread/unsubscribe', { threadId }).catch(() => {})
  }

  private finish(): void {
    if (--this.active === 0 && !this.stopped) {
      this.idleTimer = setTimeout(() => this.close(), 30 * 60_000).unref()
    }
  }

  // 只创建空线程来完成 macOS 文件监听初始化，不提交 turn，也不发送提示词。
  warm(): Promise<void> {
    if (!this.warming) {
      clearTimeout(this.idleTimer)
      this.active++
      this.warming = this.open()
        .then(id => this.release(id))
        .catch(error => {
          this.close()
          throw error
        })
        .finally(() => this.finish())
    }
    return this.warming
  }

  async generate(input: Generation): Promise<Result | null> {
    clearTimeout(this.idleTimer)
    this.active++
    let threadId: string | undefined
    try {
      try {
        if (this.warming) await waitFor(this.warming, input.signal)
        input.signal?.throwIfAborted()
        const opening = this.open(input.model)
        // 若用户在 thread/start 期间取消，迟到的空线程也要退订。
        opening.then(id => { if (input.signal?.aborted) this.release(id) }, () => {})
        threadId = await waitFor(opening, input.signal)
      } catch {
        if (input.signal?.aborted) throw abortError()
        if (this.active === 1) this.close()
        // 只有提交提示词之前才允许上层退回 exec，避免重复生成。
        return null
      }
      input.signal?.throwIfAborted()
      return await this.turn(threadId, input)
    } finally {
      if (threadId) this.release(threadId)
      this.finish()
    }
  }

  private turn(threadId: string, input: Generation): Promise<Result> {
    let turnId: string | undefined
    let usage: AiRunUsage | undefined
    let text = ''
    let partial = ''
    let commentary = false
    let cancelled = false
    let interrupted = false
    let timer: NodeJS.Timeout
    const interrupt = () => {
      if (!turnId || interrupted) return
      interrupted = true
      void this.request('turn/interrupt', { threadId, turnId }).catch(() => {})
    }
    let cancel: () => void
    return new Promise<Result>((resolve, reject) => {
      cancel = () => {
        cancelled = true
        interrupt()
        reject(abortError())
      }
      input.signal?.addEventListener('abort', cancel, { once: true })
      timer = setTimeout(() => {
        cancelled = true
        interrupt()
        reject(new Error('Codex CLI 长时间未响应。'))
      }, 15 * 60_000)
      const notify = (method: string, p: Event) => {
        if (cancelled) return
        if (method === 'thread/closed') return reject(new Error('Codex CLI 临时线程已关闭。'))
        if (method === 'error' && p.willRetry === false) {
          return reject(new Error(p.error?.message || 'Codex CLI 生成失败。'))
        }
        if (method === 'turn/started') turnId = p.turn?.id
        if (method === 'item/started' && p.item?.type === 'agentMessage') {
          commentary = p.item.phase === 'commentary'
          partial = ''
        }
        if (method === 'item/agentMessage/delta' && p.delta && !commentary) {
          partial += p.delta
          input.handlers?.onTextDelta(p.delta)
        }
        if (method === 'item/completed' && p.item?.type === 'agentMessage') {
          if (p.item.phase !== 'commentary' && !commentary) {
            const full = p.item.text || partial
            if (full.length > partial.length) input.handlers?.onTextDelta(full.slice(partial.length))
            text += full
          }
          partial = ''
          commentary = false
        }
        if (method === 'item/reasoning/summaryTextDelta' && p.delta) input.handlers?.onReasoningDelta?.(p.delta)
        if (method === 'thread/tokenUsage/updated' && p.tokenUsage?.total) {
          const u = p.tokenUsage.total
          usage = { promptTokens: u.inputTokens, completionTokens: u.outputTokens, totalTokens: u.totalTokens,
            cachedInputTokens: u.cachedInputTokens, reasoningTokens: u.reasoningOutputTokens }
        }
        if (method === 'turn/completed') {
          if (p.turn?.status === 'interrupted') return reject(abortError())
          if (p.turn?.status !== 'completed') return reject(new Error(p.turn?.error?.message || 'Codex CLI 生成失败。'))
          text += partial
          if (!text.trim()) return reject(new Error('Codex CLI 已结束，但没有返回可见正文。'))
          resolve({ text, usage })
        }
      }
      this.threads.set(threadId, { notify, reject })
      void this.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: input.text }, ...input.imagePaths.map(path => ({ type: 'localImage', path }))],
        effort: input.effort
      }, 60_000).then(reply => {
        turnId = reply.turn?.id ?? turnId
        if (cancelled) interrupt()
      }, reject)
    }).finally(() => {
      clearTimeout(timer)
      input.signal?.removeEventListener('abort', cancel)
    })
  }
}
