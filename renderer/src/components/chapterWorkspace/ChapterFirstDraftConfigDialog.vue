<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { BookOpen, CircleAlert, CircleHelp, Feather, Library, ListChecks, Sparkles, X } from 'lucide-vue-next'
import { NButton, NCheckbox, NCheckboxGroup, NInputNumber, NInput, NModal, NSelect, NSwitch, NTooltip } from 'naive-ui'
import { buildChapterReferencePreview, buildOutlineItemContext } from '@/features/ai/chapterAssistantContext'
import { getChapterPreviewText, getPlainTextFromEditorContent } from '@/features/chapters/editorContent'
import { useAppStore } from '@/stores/app'
import { parseChapterWordTarget } from '@/features/chapters/wordTarget'
import type { NovelWorkflowStageId, ProjectSkillItem } from '@/types/app'
import FirstDraftContextPreview from './FirstDraftContextPreview.vue'
import {
  createDefaultFirstDraftSteps,
  FIRST_DRAFT_STEP_DEFINITIONS,
  type FirstDraftConfig,
  type FirstDraftFailurePolicy,
  type FirstDraftSkillMode,
  type FirstDraftStepConfig,
  type FirstDraftStepId
} from './useChapterFirstDraft'

const props = defineProps<{ show: boolean }>()
const emit = defineEmits<{
  (e: 'confirm', config: FirstDraftConfig): void
  (e: 'cancel'): void
}>()

const appStore = useAppStore()

const chapter = computed(() => appStore.selectedChapter)
const project = computed(() => appStore.currentProject)

const panel = ref<'context' | 'workflow' | 'references'>('context')
const targetWordCount = ref(3000)
const selectedRefIds = ref<string[]>([])
const userPrompt = ref('')
const expandedStepId = ref<FirstDraftStepId | null>('draft')
const discoveredProjectSkills = ref<ProjectSkillItem[]>([])
const hasScannedProjectSkills = ref(false)
const isLoadingProjectSkills = ref(false)
const projectSkillsLoadError = ref('')
const steps = reactive<Record<FirstDraftStepId, FirstDraftStepConfig>>(createDefaultFirstDraftSteps())

const referenceWorks = computed(() => appStore.referenceWorks)
const projectSkills = computed(() => {
  const savedSkills = project.value?.projectSkills ?? []
  if (!hasScannedProjectSkills.value) return savedSkills

  const savedSkillById = new Map(savedSkills.map((skill) => [skill.id, skill]))
  return discoveredProjectSkills.value.map((skill) => {
    const savedSkill = savedSkillById.get(skill.id)
    return {
      ...skill,
      enabled: skill.compatibility === 'external-only'
        ? false
        : (savedSkill?.enabled ?? skill.enabled),
      stageIds: savedSkill?.stageIds ?? skill.stageIds
    }
  })
})
const selectableProjectSkills = computed(() =>
  projectSkills.value.filter((skill) =>
    skill.enabled
    && skill.category !== 'tool'
    && skill.category !== 'cover'
    && skill.compatibility !== 'external-only'
  )
)

const skillCategoryLabels = {
  market: '通用',
  analysis: '分析',
  writing: '写作',
  polish: '润色',
  cover: '封面',
  tool: '工具'
} as const

const skillCategoryUsage: Record<NonNullable<ProjectSkillItem['category']>, string> = {
  market: '用于扫榜、市场趋势、题材卖点和读者期待分析。',
  analysis: '用于拆解参考作品、章节结构、节奏和叙事手法。',
  writing: '用于正文起草，影响情节推进、角色表达和场景写法。',
  polish: '用于润色、改写、去 AI 味和统一文风。',
  cover: '用于封面方向、视觉关键词和图片提示词。',
  tool: '用于调用外部工具或补充专门处理能力。'
}
const defaultSkillUsage = '用于补充当前步骤的专门提示词和写作约束。'

const workflowStageLabels: Record<NovelWorkflowStageId, string> = {
  reference: '拆书',
  premise: '立意',
  setting: '设定',
  outline: '大纲',
  draft: '初稿'
}

function getSkillCategoryLabel(skill: ProjectSkillItem): string {
  return skill.category ? skillCategoryLabels[skill.category] : '通用'
}

function getSkillSourceLabel(skill: ProjectSkillItem): string {
  return skill.scope === 'project' ? '导入' : '内置'
}

function getSkillUsageText(skill: ProjectSkillItem): string {
  const description = skill.description?.trim()
  const fallback = skill.category ? skillCategoryUsage[skill.category] : defaultSkillUsage
  const stages = skill.stageIds
    .map((stageId) => workflowStageLabels[stageId])
    .filter(Boolean)
    .join('、')
  const stageText = stages ? `适用：${stages}。` : ''
  return [description || fallback, stageText].filter(Boolean).join(' ')
}

const skillById = computed(() => new Map(projectSkills.value.map((skill) => [skill.id, skill])))

const skillModeOptions: Array<{ label: string; value: FirstDraftSkillMode }> = [
  { label: '自动匹配', value: 'auto' },
  { label: '仅使用指定', value: 'only' },
  { label: '不使用', value: 'off' }
]

const activeStep = computed(() =>
  FIRST_DRAFT_STEP_DEFINITIONS.find((step) => step.id === expandedStepId.value) ?? FIRST_DRAFT_STEP_DEFINITIONS[1]
)
const enabledStepCount = computed(() => FIRST_DRAFT_STEP_DEFINITIONS.filter(step => steps[step.id].enabled).length)
const invalidStep = computed(() =>
  FIRST_DRAFT_STEP_DEFINITIONS.find((definition) => {
    const step = steps[definition.id]
    return step.enabled && step.skillMode === 'only' && step.skillIds.length === 0
  })
)

const currentOutlineItem = computed(() => {
  const currentChapter = chapter.value
  if (!currentChapter) return null
  const volumeOutlineItems = appStore.outlineItems.filter((item) => item.volumeId === currentChapter.volumeId)
  return currentChapter.outlineItemId
    ? volumeOutlineItems.find((item) => item.id === currentChapter.outlineItemId) ?? null
    : volumeOutlineItems.find((item) => item.title.trim() === currentChapter.title.trim()) ?? null
})

const contextPreview = computed(() => {
  const currentChapter = chapter.value
  if (!currentChapter) {
    return buildChapterReferencePreview({
      chapterContent: '',
      currentOutlineItem: null,
      relatedChapters: [],
      userPrompt: userPrompt.value,
      worldviewEntries: [],
      characters: [],
      organizations: [],
      characterRelationships: [],
      organizationMemberships: []
    })
  }
  const currentChapterIndex = appStore.chapters.findIndex((item) => item.id === currentChapter.id)
  const precedingChapters = currentChapterIndex >= 0 ? appStore.chapters.slice(0, currentChapterIndex) : []
  const relatedChapters = precedingChapters
    .slice(-4)
    .map((item) => ({
      title: item.title,
      summary: item.summary,
      preview: getChapterPreviewText(item.content ?? '').slice(0, 800)
    }))
  return buildChapterReferencePreview({
    chapter: currentChapter,
    chapterContent: getPlainTextFromEditorContent(currentChapter.content ?? ''),
    currentOutlineItem: buildOutlineItemContext(currentOutlineItem.value, {
      characters: appStore.characters,
      organizations: appStore.organizations,
      worldviewEntries: appStore.worldviewEntries
    }),
    relatedChapters,
    userPrompt: userPrompt.value,
    worldviewEntries: appStore.worldviewEntries,
    characters: appStore.characters,
    organizations: appStore.organizations,
    characterRelationships: appStore.characterRelationships,
    organizationMemberships: appStore.organizationMemberships
  })
})

function showInvalidStep(): void {
  if (!invalidStep.value) return
  expandedStepId.value = invalidStep.value.id
  panel.value = 'workflow'
}

function getSkillModeText(stepId: FirstDraftStepId): string {
  const step = steps[stepId]
  if (step.skillMode === 'auto') return '自动匹配技巧'
  if (step.skillMode === 'off') return '不使用技巧'
  return `仅使用：${step.skillIds.length} 个技巧`
}

function getSkillModeHint(stepId: FirstDraftStepId): string {
  if (steps[stepId].skillMode === 'auto') return '由系统按当前步骤、项目启用状态和适用阶段自动匹配。'
  if (steps[stepId].skillMode === 'off') return '本步骤完全不加载任何 Skill。'
  return '严格只使用你勾选的 Skill，不会混入其他默认或必选 Skill。'
}

function getSelectedSkills(stepId: FirstDraftStepId): ProjectSkillItem[] {
  const selected: ProjectSkillItem[] = []
  for (const skillId of steps[stepId].skillIds) {
    const skill = skillById.value.get(skillId)
    if (skill && isSelectableSkill(skill)) selected.push(skill)
  }
  return selected
}

function isSkillSelected(stepId: FirstDraftStepId, skillId: string): boolean {
  return steps[stepId].skillIds.includes(skillId)
}

function isSelectableSkill(skill: ProjectSkillItem): boolean {
  return selectableProjectSkills.value.some((item) => item.id === skill.id)
}

function toggleStepSkill(stepId: FirstDraftStepId, skillId: string): void {
  const skill = skillById.value.get(skillId)
  if (!skill || !isSelectableSkill(skill)) return
  const current = steps[stepId].skillIds
  steps[stepId].skillIds = current.includes(skillId)
    ? current.filter((id) => id !== skillId)
    : [...current, skillId]
}

const failureOptions: Array<{ label: string; value: FirstDraftFailurePolicy }> = [
  { label: '跳过并继续', value: 'skip' },
  { label: '停止流程', value: 'stop' }
]

let projectSkillsScanRequestId = 0

async function scanAvailableProjectSkills(): Promise<void> {
  const projectId = project.value?.id
  const requestId = ++projectSkillsScanRequestId
  discoveredProjectSkills.value = []
  hasScannedProjectSkills.value = false
  projectSkillsLoadError.value = ''

  if (!projectId) {
    isLoadingProjectSkills.value = false
    return
  }

  isLoadingProjectSkills.value = true
  try {
    const result = await window.characterArc.scanProjectSkills(projectId)
    if (requestId !== projectSkillsScanRequestId || !props.show || project.value?.id !== projectId) return
    if (!result.success) {
      throw new Error(result.error ?? 'skills 加载失败')
    }
    discoveredProjectSkills.value = result.skills ?? []
    hasScannedProjectSkills.value = true
  } catch (error) {
    if (requestId !== projectSkillsScanRequestId || !props.show || project.value?.id !== projectId) return
    projectSkillsLoadError.value = error instanceof Error ? error.message : 'skills 加载失败'
  } finally {
    if (requestId === projectSkillsScanRequestId) {
      isLoadingProjectSkills.value = false
    }
  }
}

watch(() => props.show, (visible) => {
  if (!visible) {
    projectSkillsScanRequestId += 1
    isLoadingProjectSkills.value = false
    return
  }
  panel.value = 'context'
  targetWordCount.value = parseChapterWordTarget(chapter.value?.wordTarget) || 3000
  selectedRefIds.value = [...(project.value?.selectedReferenceWorkIds ?? [])]
  userPrompt.value = ''
  expandedStepId.value = 'draft'
  Object.assign(steps, createDefaultFirstDraftSteps())
  void scanAvailableProjectSkills()
})

function toggleStep(stepId: FirstDraftStepId, value: boolean): void {
  const meta = FIRST_DRAFT_STEP_DEFINITIONS.find((item) => item.id === stepId)
  steps[stepId].enabled = meta?.required ? true : value
}

function toggleExpanded(stepId: FirstDraftStepId): void {
  expandedStepId.value = stepId
}

function handleConfirm(): void {
  const selectableSkillIds = new Set(selectableProjectSkills.value.map((skill) => skill.id))
  emit('confirm', {
    targetWordCount: targetWordCount.value,
    selectedReferenceWorkIds: selectedRefIds.value,
    userPrompt: userPrompt.value.trim(),
    steps: FIRST_DRAFT_STEP_DEFINITIONS.reduce((acc, item) => {
      acc[item.id] = {
        ...steps[item.id],
        id: item.id,
        enabled: item.required ? true : steps[item.id].enabled,
        skillMode: steps[item.id].skillMode,
        skillIds: steps[item.id].skillIds.filter((skillId) => selectableSkillIds.has(skillId)),
        userPrompt: steps[item.id].userPrompt.trim()
      }
      return acc
    }, {} as Record<FirstDraftStepId, FirstDraftStepConfig>)
  })
}
</script>

<template>
  <n-modal :show="show" @update:show="(visible) => { if (!visible) emit('cancel') }">
    <div class="draft-dialog" role="dialog" aria-modal="true" aria-label="生成初稿配置">
      <header class="dialog-header">
        <span class="title-icon"><Feather :size="20" /></span>
        <h2>生成初稿配置</h2>
        <n-button quaternary circle aria-label="关闭" @click="emit('cancel')">
          <template #icon><X :size="18" /></template>
        </n-button>
      </header>

      <div class="dialog-body arc-scrollbar">
        <div class="overview-grid">
          <div class="overview-field">
            <label for="draft-target">目标字数</label>
            <n-input-number
              v-model:value="targetWordCount"
              :input-props="{ id: 'draft-target' }"
              :min="500"
              :max="10000"
              :step="500"
              button-placement="both"
              class="target-input"
            />
          </div>
          <div class="overview-field">
            <label for="draft-instruction">全局补充指令 <span>可选</span></label>
            <n-input
              v-model:value="userPrompt"
              :input-props="{ id: 'draft-instruction' }"
              type="textarea"
              :rows="2"
              :resizable="false"
              placeholder="例如，加快本章节奏，用对白表现角色之间的冲突。"
            />
          </div>
        </div>

        <div class="panel-switch" role="group" aria-label="初稿配置">
          <button type="button" :aria-pressed="panel === 'context'" @click="panel = 'context'">
            <BookOpen :size="16" />本章上下文
          </button>
          <button type="button" :aria-pressed="panel === 'workflow'" @click="panel = 'workflow'">
            <ListChecks :size="17" />生成步骤
            <span>{{ enabledStepCount }}/{{ FIRST_DRAFT_STEP_DEFINITIONS.length }}</span>
          </button>
          <button
            v-if="referenceWorks.length"
            type="button"
            :aria-pressed="panel === 'references'"
            @click="panel = 'references'"
          >
            <Library :size="16" />参考作品
            <span>{{ selectedRefIds.length }}</span>
          </button>
          <n-tooltip v-if="panel === 'context'" trigger="hover">
            <template #trigger>
              <button type="button" class="field-help" aria-label="上下文来源说明"><CircleHelp :size="15" /></button>
            </template>
            初稿会优先使用从本章、绑定大纲和相邻章节匹配到的资料。
          </n-tooltip>
        </div>

        <FirstDraftContextPreview v-show="panel === 'context'" :preview="contextPreview" />

        <section v-if="panel === 'references'" class="references arc-scrollbar">
          <p>选择要参考的拆书作品。未勾选时，初稿不会参考作品风格。</p>
          <n-checkbox-group v-model:value="selectedRefIds">
            <div class="checkbox-list">
              <n-checkbox v-for="work in referenceWorks" :key="work.id" :value="work.id" :label="work.title" />
            </div>
          </n-checkbox-group>
        </section>

        <div v-if="panel === 'workflow'" class="workflow-layout">
          <div class="step-list arc-scrollbar">
            <article
              v-for="(step, index) in FIRST_DRAFT_STEP_DEFINITIONS"
              :key="step.id"
              class="step-item"
              :class="{ active: expandedStepId === step.id, disabled: !steps[step.id].enabled }"
            >
              <button type="button" class="step-main" :aria-pressed="expandedStepId === step.id" @click="toggleExpanded(step.id)">
                <span class="step-index">{{ index + 1 }}</span>
                <span class="step-copy">
                  <strong>{{ step.label }}</strong>
                  <span>{{ steps[step.id].enabled ? getSkillModeText(step.id) : '未启用' }}</span>
                </span>
              </button>
              <span v-if="step.required" class="required">必选</span>
              <n-switch
                v-else
                :value="steps[step.id].enabled"
                :aria-label="'启用' + step.label"
                size="small"
                @update:value="(value) => toggleStep(step.id, value)"
              />
            </article>
          </div>

          <section v-if="activeStep" :key="activeStep.id" class="step-detail arc-scrollbar">
            <div class="step-detail-head">
              <h3>{{ activeStep.label }}</h3>
              <p>{{ activeStep.description }}</p>
            </div>
            <div class="step-config">
              <section class="field-block">
                <div class="field-block-head">
                  <label class="field-label">提示词技巧</label>
                  <n-tooltip trigger="hover">
                    <template #trigger>
                      <button type="button" class="field-help" aria-label="提示词技巧说明">
                        <CircleHelp :size="14" />
                      </button>
                    </template>
                    {{ getSkillModeHint(activeStep.id) }}
                  </n-tooltip>
                </div>
                <n-select
                  v-model:value="steps[activeStep.id].skillMode"
                  size="small"
                  :options="skillModeOptions"
                />
              </section>

              <template v-if="steps[activeStep.id].skillMode === 'only'">
                <section class="field-block">
                  <div class="field-block-head">
                    <label class="field-label">指定技巧</label>
                    <div class="field-head-actions">
                      <n-tooltip trigger="hover">
                        <template #trigger>
                          <button type="button" class="field-help" aria-label="指定技巧说明">
                            <CircleHelp :size="14" />
                          </button>
                        </template>
                        请至少选择一个技巧。此步骤仅使用所选技巧。
                      </n-tooltip>
                      <span class="field-count">{{ getSelectedSkills(activeStep.id).length }} 个</span>
                    </div>
                  </div>
                  <div v-if="isLoadingProjectSkills" class="skill-picker-empty">
                    正在加载可用技巧…
                  </div>
                  <div v-else-if="selectableProjectSkills.length > 0" class="skill-picker-list arc-scrollbar">
                    <button
                      v-for="skill in selectableProjectSkills"
                      :key="skill.id"
                      type="button"
                      class="skill-picker-card"
                      :class="{ selected: isSkillSelected(activeStep.id, skill.id), muted: !skill.enabled }"
                      @click="toggleStepSkill(activeStep.id, skill.id)"
                    >
                      <span class="skill-picker-head">
                        <strong>{{ skill.name }}</strong>
                        <span>{{ getSkillCategoryLabel(skill) }} · {{ getSkillSourceLabel(skill) }}{{ skill.enabled ? '' : ' · 未启用' }}</span>
                      </span>
                      <span class="skill-picker-desc">{{ getSkillUsageText(skill) }}</span>
                      <span class="skill-picker-mark">{{ isSkillSelected(activeStep.id, skill.id) ? '已选' : '选择' }}</span>
                    </button>
                  </div>
                  <div v-else class="skill-picker-empty" :class="{ error: projectSkillsLoadError }">
                    {{ projectSkillsLoadError || '当前项目还没有适合初稿流程手动指定的技巧。' }}
                  </div>
                </section>
              </template>

              <section class="field-block">
                <div class="field-block-head">
                  <label class="field-label">补充提示词</label>
                  <n-tooltip trigger="hover">
                    <template #trigger>
                      <button type="button" class="field-help" aria-label="补充提示词说明">
                        <CircleHelp :size="14" />
                      </button>
                    </template>
                    只影响当前步骤。
                  </n-tooltip>
                </div>
                <n-input
                  v-model:value="steps[activeStep.id].userPrompt"
                  type="textarea"
                  :rows="3"
                  :input-props="{ 'aria-label': '当前步骤补充提示词' }"
                  size="small"
                  placeholder="例如，尽量保留原有对白，减少旁白。"
                />
              </section>

              <section class="field-block">
                <div class="field-block-head">
                  <label class="field-label">失败时</label>
                  <n-tooltip trigger="hover">
                    <template #trigger>
                      <button type="button" class="field-help" aria-label="失败策略说明">
                        <CircleHelp :size="14" />
                      </button>
                    </template>
                    {{ activeStep.required ? '必选步骤失败时会停止流程。' : '控制当前步骤失败后的流程行为。' }}
                  </n-tooltip>
                </div>
                <n-select
                  v-model:value="steps[activeStep.id].failurePolicy"
                  size="small"
                  :options="failureOptions"
                  :disabled="activeStep.required"
                />
              </section>
            </div>
          </section>
        </div>
      </div>

      <footer class="dialog-footer">
        <button v-if="invalidStep" class="invalid-step" type="button" @click="showInvalidStep">
          <CircleAlert :size="16" />请为「{{ invalidStep.label }}」选择技巧
        </button>
        <div v-else class="generation-summary">
          <ListChecks :size="16" />已启用 {{ enabledStepCount }} 个步骤
          <span v-if="targetWordCount">目标 {{ targetWordCount.toLocaleString('zh-CN') }} 字</span>
        </div>
        <n-button @click="emit('cancel')">取消</n-button>
        <n-button type="primary" :disabled="!!invalidStep" @click="handleConfirm">
          <template #icon><Sparkles :size="16" /></template>
          开始生成
        </n-button>
      </footer>
    </div>
  </n-modal>
</template>

<style scoped>
.draft-dialog {
  --gutter: 26px;
  --draft-accent: var(--arc-primary);
  display: flex;
  flex-direction: column;
  width: min(960px, calc(100vw - 40px));
  height: min(740px, calc(100dvh - 48px));
  border-radius: 16px;
  background: var(--arc-bg-surface);
  color: var(--arc-text-primary);
  overflow: hidden;
  box-shadow: 0 18px 64px rgb(0 0 0 / 18%);
}
:global(.dark-mode .draft-dialog) {
  --draft-accent: color-mix(in srgb, var(--arc-primary) 65%, var(--arc-text-primary));
}
.dialog-header, .dialog-footer, .generation-summary, .invalid-step, .panel-switch, .panel-switch button {
  display: flex;
  align-items: center;
  gap: 10px;
}
.dialog-header, .dialog-footer {
  flex: none;
  padding: 16px var(--gutter);
}
.dialog-header { padding-bottom: 0; }
.title-icon {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  background: var(--arc-primary-soft);
  color: var(--draft-accent);
  border-radius: 10px;
}
h2 { flex: 1; margin: 0; font-size: 19px; line-height: 1.5; font-weight: 650; }
.dialog-body {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
  padding: 20px var(--gutter);
}
.overview-grid {
  display: grid;
  flex: none;
  grid-template-columns: 200px minmax(0, 1fr);
  gap: 20px;
}
.overview-field {
  display: grid;
  gap: 8px;
  min-width: 0;
  grid-template-rows: auto 58px;
}
.overview-field label { font-size: 14px; font-weight: 600; }
.overview-field label span { font-size: 12px; font-weight: 400; margin-left: 4px; color: var(--arc-text-secondary); }
.overview-field :deep(.n-input) {
  height: 100%;
  --n-border-radius: 9px !important;
  --n-placeholder-color: color-mix(in srgb, var(--arc-text-secondary) 50%, var(--arc-text-hint)) !important;
}
.target-input { height: 100%; }
.target-input :deep(.n-input-wrapper) { align-items: center; }
.target-input :deep(input) {
  text-align: center;
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  font-size: 20px;
}
.target-input :deep(.n-button) {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  background: var(--arc-bg-body);
}
.target-input :deep(.n-button:hover) { background: var(--arc-primary-soft); }

.panel-switch {
  flex: none;
  gap: 26px;
  margin: 14px 0 18px;
  border-bottom: 1px solid var(--arc-border);
}
.panel-switch button, .invalid-step {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--arc-text-secondary);
  cursor: pointer;
}
.panel-switch button[aria-pressed] {
  gap: 7px;
  height: 46px;
  margin-bottom: -1px;
  border-bottom: 2px solid transparent;
  font-size: 14px;
  font-weight: 500;
}
.panel-switch button:hover, .panel-switch button[aria-pressed="true"] { color: var(--draft-accent); }
.panel-switch button[aria-pressed="true"] { border-bottom-color: currentColor; font-weight: 600; }
.panel-switch span {
  padding: 1px 7px;
  background: var(--arc-bg-body);
  border-radius: 6px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.panel-switch button[aria-pressed="true"] span { background: var(--arc-primary-soft); }
.panel-switch .field-help { margin-left: auto; cursor: help; }

.context-preview, .references, .workflow-layout { flex: 1; min-height: 0; }
.references, .step-list, .step-detail { overflow-y: auto; overflow-wrap: anywhere; }
.references p, .step-detail-head p { color: var(--arc-text-secondary); font-size: 13px; line-height: 1.6; margin: 0; }
.checkbox-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr));
  gap: 10px;
  margin-top: 16px;
}
.checkbox-list :deep(.n-checkbox) {
  padding: 12px;
  border: 1px solid var(--arc-border);
  border-radius: 8px;
}
.checkbox-list :deep(.n-checkbox--checked) { border-color: var(--arc-primary); }
.workflow-layout {
  display: grid;
  grid-template-columns: minmax(220px, .62fr) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  gap: 24px;
}
.step-list { display: flex; flex-direction: column; gap: 6px; }
.step-item, .step-main {
  display: flex;
  align-items: center;
  gap: 10px;
}
.step-item {
  padding-right: 14px;
  border-radius: 10px;
  border: 1px solid transparent;
}
.step-item:hover { background: var(--arc-bg-weak); }
.step-item.active {
  border-color: color-mix(in srgb, var(--arc-primary) 25%, var(--arc-border));
  background: color-mix(in srgb, var(--arc-primary) 6%, var(--arc-bg-surface));
}
.step-main {
  flex: 1;
  border: 0;
  min-width: 0;
  text-align: left;
  cursor: pointer;
  color: var(--arc-text-primary);
  background: transparent;
  padding: 9px 0 9px 12px;
}
.step-index {
  display: grid;
  place-items: center;
  flex: none;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--arc-bg-body);
  color: var(--arc-text-secondary);
  font-weight: 600;
  font-size: 12px;
}
.active .step-index { background: var(--draft-accent); color: var(--arc-bg-surface); }
.step-copy { display: grid; gap: 3px; line-height: 1.45; }
.step-copy strong { font-weight: 600; font-size: 14px; }
.step-copy span, .required { font-size: 12px; color: var(--arc-text-secondary); }
.disabled .step-copy strong { color: var(--arc-text-secondary); }
.required { color: var(--draft-accent); }
.step-detail { padding: 0 6px 6px 0; }
.step-detail-head { padding-bottom: 14px; margin-bottom: 14px; border-bottom: 1px solid var(--arc-border); }
.step-detail-head h3 { margin: 0 0 4px; font-size: 16px; }
.step-config, .field-block { display: flex; flex-direction: column; gap: 16px; }
.field-block { min-width: 0; gap: 7px; }
.field-block-head { display: flex; align-items: center; gap: 6px; }
.field-label { font-size: 13px; font-weight: 600; }

.field-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.field-count {
  border: 1px solid var(--arc-border, rgba(120, 120, 120, 0.22));
  border-radius: 999px;
  color: var(--arc-text-hint, #999);
  font-size: 11px;
  line-height: 1;
  padding: 4px 7px;
}

.field-help {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border: 0;
  background: transparent;
  color: var(--arc-text-hint, #999);
  cursor: help;
  padding: 0;
  transition: color 0.16s ease, transform 0.16s ease;
}

.field-help svg {
  display: block;
}

.field-help:hover,
.field-help:focus-visible {
  color: var(--arc-primary, #4f6edb);
  transform: translateY(-1px);
  outline: none;
}

.skill-picker-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
}

.skill-picker-card {
  position: relative;
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 5px;
  border: 1px solid var(--arc-border, rgba(120, 120, 120, 0.22));
  border-radius: 8px;
  background: var(--arc-bg-surface, #fff);
  color: inherit;
  cursor: pointer;
  padding: 9px 58px 9px 10px;
  text-align: left;
  transition: border-color 0.16s ease, background 0.16s ease, box-shadow 0.16s ease;
}

.skill-picker-card:hover {
  border-color: color-mix(in srgb, var(--arc-primary, #6a8cff) 34%, var(--arc-border, rgba(120, 120, 120, 0.22)));
  background: color-mix(in srgb, var(--arc-primary, #6a8cff) 4%, var(--arc-bg-surface, #fff));
}

.skill-picker-card.selected {
  border-color: color-mix(in srgb, var(--arc-primary, #6a8cff) 58%, var(--arc-border, rgba(120, 120, 120, 0.22)));
  background: color-mix(in srgb, var(--arc-primary, #6a8cff) 8%, var(--arc-bg-surface, #fff));
  box-shadow: inset 3px 0 0 var(--arc-primary, #6a8cff);
}

.skill-picker-card.muted {
  opacity: 0.72;
}

.skill-picker-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.skill-picker-head strong {
  min-width: 0;
  overflow: hidden;
  color: var(--arc-text-primary, #222);
  font-size: 12px;
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.skill-picker-head span {
  flex: 0 0 auto;
  color: var(--arc-text-hint, #999);
  font-size: 11px;
}

.skill-picker-desc {
  color: var(--arc-text-secondary, #666);
  font-size: 12px;
  line-height: 1.5;
}

.skill-picker-mark {
  position: absolute;
  top: 9px;
  right: 10px;
  border: 1px solid var(--arc-border, rgba(120, 120, 120, 0.2));
  border-radius: 999px;
  color: var(--arc-text-secondary, #666);
  font-size: 11px;
  line-height: 1;
  padding: 4px 7px;
}

.skill-picker-card.selected .skill-picker-mark {
  border-color: color-mix(in srgb, var(--arc-primary, #6a8cff) 36%, transparent);
  background: color-mix(in srgb, var(--arc-primary, #6a8cff) 12%, transparent);
  color: var(--arc-primary, #4f6edb);
  font-weight: 650;
}

.skill-picker-empty {
  border: 1px dashed var(--arc-border, rgba(120, 120, 120, 0.28));
  border-radius: 8px;
  color: var(--arc-text-hint, #999);
  font-size: 12px;
  padding: 14px;
  text-align: center;
}

.skill-picker-empty.error {
  color: var(--arc-danger, #d03050);
}

.dialog-footer {
  border-top: 1px solid var(--arc-border);
  background: var(--arc-bg-weak);
}
.dialog-footer :deep(.n-button) {
  padding-inline: 20px;
  border-radius: 8px;
  height: 36px;
  font-weight: 500;
}
.dialog-footer :deep(.n-button__border), .dialog-footer :deep(.n-button__state-border) { border-radius: inherit; }
.generation-summary, .invalid-step {
  margin-right: auto;
  gap: 7px;
  color: var(--arc-text-secondary);
  font-size: 13px;
}
.generation-summary span {
  margin-left: 6px;
  padding-left: 13px;
  border-left: 1px solid var(--arc-border-strong);
  line-height: 1.1;
}
.invalid-step { color: var(--arc-danger); text-align: left; }
.invalid-step svg { flex: none; }
.draft-dialog :deep(:focus-visible:not(input, textarea, .n-button)) {
  outline: 2px solid var(--arc-primary);
  outline-offset: -2px;
  border-radius: 6px;
}

@media (max-width: 760px), (max-height: 560px) {
  .draft-dialog {
    --gutter: 18px;
    width: calc(100vw - 24px);
    height: calc(100dvh - 24px);
  }
  .dialog-body { display: block; overflow-y: auto; padding-block: 14px; }
  .dialog-header { padding-top: 12px; }
  .dialog-footer { padding-block: 12px; }
  .panel-switch {
    position: sticky;
    top: -14px;
    z-index: 2;
    gap: 16px;
    background: var(--arc-bg-surface);
  }
  .workflow-layout { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto; gap: 16px; }
  .step-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .step-list, .step-detail { overflow: visible; }
  .overview-grid { grid-template-columns: 160px minmax(0, 1fr); gap: 12px; }
}

@media (max-width: 560px) {
  .draft-dialog { --gutter: 14px; }
  .overview-grid { grid-template-columns: minmax(0, 1fr); }
  .overview-field:first-child { grid-template-columns: 1fr 165px; grid-template-rows: 40px; align-items: center; }
  .panel-switch { gap: 12px; flex-wrap: wrap; row-gap: 0; }
  .panel-switch button[aria-pressed] { font-size: 13px; gap: 4px; }
  .panel-switch button[aria-pressed] svg, .panel-switch .field-help, .generation-summary span, .generation-summary svg { display: none; }
  .dialog-footer { gap: 7px; }
  .dialog-footer :deep(.n-button) { padding-inline: 12px; }
  .step-item { gap: 5px; padding-right: 6px; }
  .step-main { padding-left: 6px; }
  .step-index { display: none; }
}
</style>
