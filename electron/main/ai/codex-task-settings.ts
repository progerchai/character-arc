import { normalizeCodexRouting, type CodexGroup, type CodexRouting } from '@shared/codex-routing'
import type { AiTaskName, AppSettings } from './shared-types'
import { normalizeSettings } from './settings'

// 穷举任务，新增任务时由类型检查提醒配置。封面仍走独立的图片接口。
export const TASK_GROUP: Record<AiTaskName, CodexGroup | null> = {
  'project-bootstrap': 'plan', 'spiral-seed': 'plan', 'spiral-expand': 'plan',
  'spiral-outline': 'plan', 'outline-item': 'plan', 'outline-batch': 'plan',
  'outline-chain': 'plan', 'outline-enhance': 'plan', 'workflow-documents': 'plan',
  'chapter-scene-plan': 'plan', 'chapter-memo': 'plan', 'inspiration-pack': 'plan',
  'ranking-idea-combinations': 'plan',
  'worldview-entry': 'setting', 'character-card': 'setting', 'character-enhance': 'setting',
  'worldview-enhance': 'setting', 'relation-enhance': 'setting', 'catalog-batch': 'setting',
  'spiral-characters': 'setting', 'spiral-organizations': 'setting',
  'spiral-relationships': 'setting', 'spiral-worldview-expand': 'setting',
  'chapter-first-draft': 'draft', 'chapter-humanize': 'polish', 'premise-enhance': 'polish',
  'chapter-audit': 'audit', 'chapter-analysis': 'audit', 'story-deep-audit': 'audit',
  'chapter-repair': 'audit', 'plot-thread-detect': 'audit', 'spiral-validate': 'audit',
  'chapter-summarize': 'summary', 'chapter-session-note': 'summary', 'state-backfill': 'summary',
  'continuation-import-chunk': 'summary', 'continuation-import-aggregate': 'summary',
  'reference-style-chunk': 'summary', 'reference-style-analysis': 'summary',
  'ranking-style-analysis': 'summary', 'reference-deep-analyze': 'summary',
  'style-fingerprint-extract': 'summary',
  'assistant-intent': 'chat', 'assistant-action-proposal': 'chat',
  'global-assistant': 'chat', 'global-assistant-proposal': 'chat', 'chapter-assistant': 'chat',
  'cover-generate': null
}

type RouteContext = {
  mode?: unknown
  quickAction?: unknown
  stageId?: unknown
  userPrompt?: unknown
  intent?: unknown
}

// 沿用助手的显式模式与意图判断，只影响本轮的模型选择，不改变工具权限。
export function resolveCodexGroup(task: AiTaskName, context: RouteContext = {}): CodexGroup | null {
  if (task === 'catalog-batch' && context.mode === 'inspiration') return 'plan'
  if (TASK_GROUP[task] !== 'chat' || task === 'assistant-intent') return TASK_GROUP[task]
  const hint = String(context.quickAction ?? '').toLowerCase()
  // assistant-v2:continue 可以恢复任何任务，不等同于续写正文。
  const action = hint === 'assistant-v2:continue' ? [] : hint.split(':')
  if (action.includes('polish') || action.includes('rewrite') || action.includes('改写')) return 'polish'
  if (action.includes('diagnose') || action.includes('audit')) return 'audit'
  if (action.includes('continue') || action.includes('write') || action.includes('续写')) return 'draft'
  if (context.intent === 'audit') return 'audit'
  // 旧版面板会在正文之前拼入包含多种操作名称的指令，只分析用户原话。
  const message = typeof context.userPrompt === 'string' ? context.userPrompt : ''
  const prompt = (message.split('\n\n原始用户请求：\n', 2)[1] ?? message).trim().slice(0, 240)
  if (/审计|审校|诊断|检查.{0,16}(漏洞|冲突|逻辑|伏笔|一致性|节奏)/.test(prompt)) return 'audit'
  if (/润色|改写|重写|去\s*AI\s*味|优化简介|精简措辞/i.test(prompt)) return 'polish'
  if (context.stageId === 'outline' || context.stageId === 'premise') return 'plan'
  if (context.stageId === 'setting') return 'setting'
  if (context.stageId === 'reference' || /生成摘要|提取摘要|概括本章/.test(prompt)) return 'summary'
  if (/大纲|卷纲|分卷|剧情规划/.test(prompt)) return 'plan'
  if (/角色卡|人物设定|世界观|人物关系/.test(prompt)) return 'setting'
  if (context.stageId === 'draft' || /续写|扩写|写.{0,8}(章|正文)|创作正文/.test(prompt)) return 'draft'
  return 'chat'
}

type TaskSettings = AppSettings & {
  activeAiProfileId?: string
  aiProfiles?: Array<{ id: string; provider: string; codexRouting?: CodexRouting }>
}

/** 每个子任务从原始配置独立计算，不写回顶部选择，也不把其他接口的凭据传入运行时。 */
export function normalizeTaskSettings(raw: TaskSettings, task: AiTaskName, context?: RouteContext): AppSettings {
  const settings = normalizeSettings(raw)
  if (settings.provider !== 'codex-cli' || !raw.activeAiProfileId || !Array.isArray(raw.aiProfiles)) return settings
  const profile = raw.aiProfiles.find(item => item?.id === raw.activeAiProfileId)
  if (profile?.provider !== 'codex-cli' || profile.codexRouting?.enabled !== true) return settings
  const group = resolveCodexGroup(task, context)
  if (!group) return settings
  const rule = normalizeCodexRouting(profile.codexRouting).rules[group]
  const effort = rule.effort === 'inherit' ? settings.codexReasoningEffort ?? 'default' : rule.effort
  return {
    ...settings,
    model: rule.model === 'inherit' ? settings.model : rule.model,
    codexReasoningEffort: effort,
    codexSelection: { group, effort }
  }
}
