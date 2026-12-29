import type { AutoDraftRequest } from '@shared/auto-draft'
import { isCodexCliProvider } from '@shared/ai-provider-catalog'
import { runCodexCli } from './codex-cli'
import { normalizeTaskSettings } from './codex-task-settings'
import type { AiTaskName, AppSettings } from './shared-types'

export class DraftInputError extends Error {}

const TASKS = {
  draft: 'chapter-first-draft',
  review: 'chapter-audit',
  repair: 'chapter-repair'
} as const satisfies Record<AutoDraftRequest['stage'], AiTaskName>

/** CLI 和桌面端共用。每次按原始配置选路，由上层负责写回、审阅与重试。 */
export async function generateCodexDraftText(
  settings: AppSettings,
  request: AutoDraftRequest,
  signal: AbortSignal
): Promise<string> {
  signal.throwIfAborted()
  if (!request || typeof request.stage !== 'string' || !Object.hasOwn(TASKS, request.stage)
    || typeof request.system !== 'string' || !request.system.trim()
    || typeof request.user !== 'string' || !request.user.trim()) {
    throw new DraftInputError('自动续写的阶段或提示词无效。')
  }

  const selected = normalizeTaskSettings(settings, TASKS[request.stage])
  if (!isCodexCliProvider(selected.provider)) {
    throw new DraftInputError('请先在弧光中选用 Codex CLI 配置，再开始自动续写。')
  }
  if (/^-|[\s\x00-\x1f]/.test(selected.model)) throw new DraftInputError('请检查 Codex 模型名称。')
  const { text } = await runCodexCli(
    { ...selected, apiKey: '', imageApiKey: '' },
    { system: request.system, user: request.user },
    { signal }
  )
  signal.throwIfAborted()
  if (!text.trim()) throw new DraftInputError('Codex CLI 未返回可用文本。')
  return text.trim()
}
