<script setup lang="ts">
import { computed } from 'vue'
import { NButton, NSelect, NSwitch } from 'naive-ui'
import { RefreshCw, RotateCcw, Workflow } from 'lucide-vue-next'
import type { AiProfile } from '@/types/app'
import {
  CODEX_EFFORTS, CODEX_GROUPS, normalizeCodexRouting,
  type CodexGroup, type CodexRouting, type CodexRule
} from '@shared/codex-routing'

const props = defineProps<{
  profile: AiProfile
  models: Array<{ id: string; efforts?: string[] }>
  loading: boolean
}>()
const emit = defineEmits<{ change: [value: CodexRouting]; refresh: [] }>()
const routing = computed(() => normalizeCodexRouting(props.profile.codexRouting))
const available = computed(() => props.models.filter(model => model.id !== 'default'))
const modelOptions = computed(() => {
  const known = available.value.length
    ? available.value.map(item => item.id)
    : CODEX_GROUPS.map(group => group.model)
  const saved = Object.values(routing.value.rules).map(rule => rule.model)
  const models = new Set([...known, ...saved, props.profile.model])
  models.delete('default')
  models.delete('inherit')
  models.delete('')
  return [
    { label: '跟随当前模型', value: 'inherit' },
    { label: 'Codex 默认', value: 'default' },
    ...Array.from(models, id => ({ label: id, value: id }))
  ]
})
const rows = computed(() => CODEX_GROUPS.map(group => {
  const rule = routing.value.rules[group.id]
  const id = rule.model === 'inherit' ? props.profile.model : rule.model
  const model = available.value.find(item => item.id === id)
  const efforts = model?.efforts
  const allowed = (level: string) => !efforts?.length || level === 'default' || efforts.includes(level)
  const effective = rule.effort === 'inherit' ? props.profile.codexReasoningEffort ?? 'default' : rule.effort
  const warn = available.value.length && id && id !== 'default' && !model
    ? '本机列表中未找到该模型，请核对名称'
    : !allowed(effective) ? '该模型未列出此推理强度，请调整' : ''
  const options = [
    { label: '跟随当前强度', value: 'inherit' },
    ...CODEX_EFFORTS.filter(level => allowed(level) || level === rule.effort).map(level => ({
      label: level === 'default' ? 'Codex 默认' : level[0].toUpperCase() + level.slice(1),
      value: level, disabled: !allowed(level)
    }))
  ]
  return { ...group, rule, warn, options }
}))

function toggle(enabled: boolean) {
  emit('change', { ...routing.value, enabled })
}

function update(id: CodexGroup, patch: Partial<CodexRule>) {
  const draft = normalizeCodexRouting(routing.value)
  const rule = { ...draft.rules[id], ...patch }
  if (patch.model) {
    const modelId = patch.model === 'inherit' ? props.profile.model : patch.model
    const levels = available.value.find(item => item.id === modelId)?.efforts
    if (levels?.length && !['inherit', 'default'].includes(rule.effort) && !levels.includes(rule.effort)) {
      rule.effort = 'default'
    }
  }
  draft.rules[id] = rule
  emit('change', draft)
}
</script>

<template>
  <section class="routing" :class="{ enabled: routing.enabled }">
    <div class="heading">
      <Workflow :size="18" aria-hidden="true" />
      <strong>按创作任务自动切换</strong>
      <n-switch :value="routing.enabled" aria-label="按创作任务自动切换" @update:value="toggle" />
    </div>
    <p class="hint">{{ routing.enabled
      ? '每次生成只使用对应行的设置。选「跟随当前」可沿用上方的模型或推理强度。'
      : '开启后，大纲、写作、润色等步骤可分别指定模型和推理强度。' }}</p>
    <template v-if="routing.enabled">
      <div class="grid header"><span>创作任务</span><span>Codex 模型</span><span>推理强度</span></div>
      <div v-for="row in rows" :key="row.id" class="grid rule">
        <div>
          <strong>{{ row.label }}</strong>
          <small>{{ row.detail }}</small>
        </div>
        <n-select
          size="small" filterable tag :aria-label="row.label + '模型'"
          :options="modelOptions" :value="row.rule.model"
          @update:value="(model: string) => update(row.id, { model })"
        />
        <n-select
          size="small" :aria-label="row.label + '推理强度'"
          :options="row.options" :value="row.rule.effort"
          @update:value="(effort: CodexRule['effort']) => update(row.id, { effort })"
        />
        <span v-if="row.warn" class="warning">{{ row.warn }}</span>
      </div>
      <div class="actions">
        <n-button text size="small" :loading="loading" @click="emit('refresh')">
          <template #icon><RefreshCw :size="14" /></template>刷新本机模型
        </n-button>
        <n-button text size="small" @click="emit('change', normalizeCodexRouting({ enabled: true }))">
          <template #icon><RotateCcw :size="14" /></template>恢复推荐配置
        </n-button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.routing {
  margin: 0 0 18px;
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--arc-border);
  color: var(--arc-text-primary);
  background: var(--arc-bg-surface);
  container-type: inline-size;
}
.enabled { border-color: color-mix(in srgb, var(--arc-primary) 28%, var(--arc-border)); }
.heading, .actions { display: flex; gap: 9px; align-items: center; }
.heading svg { color: var(--arc-primary); }
.heading strong { flex: 1; font-size: 14px; }
.hint, small, .header { font-size: 12px; color: var(--arc-text-secondary); line-height: 1.55; }
.hint { margin: 6px 0 0; }
.grid {
  display: grid;
  grid-template-columns: 1.18fr minmax(144px, 1fr) minmax(124px, .72fr);
  gap: 5px 12px;
  align-items: center;
}
.grid > * { min-width: 0; }
.header { margin: 15px 0 6px; font-weight: 600; }
.rule { border-top: 1px solid var(--arc-border); padding: 8px 0; font-size: 13px; }
.rule strong { font-weight: 550; }
small { display: block; margin-top: 2px; }
.warning { grid-column: 1 / -1; color: var(--n-warning-color, #b77819); font-size: 12px; }
.actions { padding-top: 12px; border-top: 1px solid var(--arc-border); justify-content: space-between; }
@container (max-width: 465px) {
  .header { display: none; }
  .rule { grid-template-columns: minmax(0,1.2fr) minmax(0,1fr); margin-top: 8px; }
  .rule > div:first-child { grid-column: 1 / -1; }
}
</style>
