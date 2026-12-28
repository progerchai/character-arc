/** 保存到各自的 AI 配置。inherit 继承弧光当前选择，default 交由 CLI 决定。 */
export const CODEX_EFFORTS = ['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
export type CodexEffort = typeof CODEX_EFFORTS[number]
export type CodexRule = { model: string; effort: CodexEffort | 'inherit' }

const astra = 'gpt-6.3-astra'
const sol = 'gpt-6.2-sol'

export const CODEX_GROUPS = [
  { id: 'plan', label: '大纲与构思', detail: '开书、分卷、场景规划、写作备忘', model: astra, effort: 'high' },
  { id: 'setting', label: '人物与设定', detail: '角色、关系、组织、世界观', model: astra, effort: 'medium' },
  { id: 'draft', label: '正文创作', detail: '生成初稿、扩写、续写', model: astra, effort: 'medium' },
  { id: 'polish', label: '润色与改写', detail: '优化简介、改写选区、去 AI 味', model: sol, effort: 'low' },
  { id: 'audit', label: '审校与修复', detail: '章节诊断、伏笔、一致性、全书审核', model: astra, effort: 'high' },
  { id: 'summary', label: '摘要与资料', detail: '章节摘要、状态补录、拆书分析', model: sol, effort: 'low' },
  { id: 'chat', label: '助手对话', detail: '意图识别及未归入其他类型的对话', model: 'inherit', effort: 'inherit' }
] as const
export type CodexGroup = typeof CODEX_GROUPS[number]['id']
export type CodexRouting = { enabled: boolean; rules: Record<CodexGroup, CodexRule> }
export type CodexSelection = { group: CodexGroup; effort: CodexEffort }

export function isCodexEffort(value: unknown): value is CodexEffort {
  return typeof value === 'string' && (CODEX_EFFORTS as readonly string[]).includes(value)
}

export function normalizeCodexRouting(value?: Partial<CodexRouting> | null): CodexRouting {
  const rules = {} as CodexRouting['rules']
  for (const preset of CODEX_GROUPS) {
    const rule = value?.rules?.[preset.id]
    const model = typeof rule?.model === 'string' ? rule.model.trim() : ''
    rules[preset.id] = {
      model: model && model.length <= 160 && !/^[\s-]|[\s\x00-\x1f]/.test(model) ? model : preset.model,
      effort: rule?.effort === 'inherit' || isCodexEffort(rule?.effort) ? rule.effort : preset.effort
    }
  }
  return { enabled: value?.enabled === true, rules }
}
