import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron'
import type { AutoDraftRequest } from '@shared/auto-draft'
import type { WorkspacePayload } from '../workspace-types'
import { DraftInputError, generateCodexDraftText } from './auto-draft-codex'

// CLI 的原始错误可能带代理地址、命令输出等信息，不直接穿过 IPC。
function publicError(error: unknown): Error {
  if (error instanceof DraftInputError) return error
  const message = error instanceof Error ? error.message : ''
  if (/未找到.*Codex CLI|Codex CLI 路径/.test(message)) return new Error('请检查弧光设置中的 Codex CLI 路径。')
  if (/尚未登录|not authenticated|login|unauthorized/i.test(message)) return new Error('请先登录本机 Codex CLI。')
  if (/rate limit|quota|usage limit|429/i.test(message)) return new Error('Codex 使用额度或频率已达上限，请稍后重试。')
  if (/模型|model|reasoning effort/i.test(message)) return new Error('请检查 Codex 模型与推理强度设置。')
  return new Error('Codex 自动续写失败，请检查本机 Codex CLI 和网络连接。')
}

export function registerAutoDraftIpc(
  ipc: Pick<IpcMain, 'handle'>,
  getSettings: () => WorkspacePayload['appSettings'] | undefined,
  rendererUrl: string
): void {
  const owners = new WeakMap<WebContents, Map<string, AbortController>>()
  const trustedPage = new URL(rendererUrl).href.split(/[?#]/, 1)[0]

  function ownerOf(event: IpcMainInvokeEvent): WebContents {
    const { sender, senderFrame } = event
    if (sender.isDestroyed() || !senderFrame || senderFrame !== sender.mainFrame
      || senderFrame.url.split(/[?#]/, 1)[0] !== trustedPage) {
      throw new Error('请从弧光主窗口发起自动续写。')
    }
    return sender
  }

  ipc.handle('characterarc:auto-draft-generate', async (event, request: AutoDraftRequest & { id: string }) => {
    const owner = ownerOf(event)
    const id = request?.id
    if (typeof id !== 'string' || !id.trim()) throw new Error('缺少自动续写任务标识。')
    const settings = getSettings()
    if (!settings) throw new Error('工作区设置尚未加载。')
    const tasks = owners.get(owner) ?? new Map<string, AbortController>()
    if (tasks.has(id)) throw new Error('该续写任务正在运行。')

    const controller = new AbortController()
    owners.set(owner, tasks)
    tasks.set(id, controller)
    const abort = () => controller.abort()
    owner.once('destroyed', abort)
    owner.once('render-process-gone', abort)
    owner.once('did-navigate', abort)
    try {
      const { stage, system, user } = request
      return await generateCodexDraftText({ ...settings, embeddingModel: '' }, { stage, system, user }, controller.signal)
    } catch (error) {
      if (controller.signal.aborted) throw new Error('自动续写已取消。')
      throw publicError(error)
    } finally {
      owner.removeListener('destroyed', abort)
      owner.removeListener('render-process-gone', abort)
      owner.removeListener('did-navigate', abort)
      tasks.delete(id)
    }
  })

  ipc.handle('characterarc:auto-draft-cancel', (event, id: string) => {
    owners.get(ownerOf(event))?.get(id)?.abort()
  })
}
