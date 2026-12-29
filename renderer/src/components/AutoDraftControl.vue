<script setup lang="ts">
import { computed, ref } from 'vue'
import { NAlert, NButton, NInput, NInputNumber, NModal, NPopconfirm, NProgress, useMessage } from 'naive-ui'
import { BookOpenText, Pause, PenLine, Play } from 'lucide-vue-next'
import { useAppStore } from '@/stores/app'
import { useAutoDraftStore } from '@/stores/autoDraft'
import { draftRangeError, parseDraftRange } from '@/features/chapters/autoDraft'

const app = useAppStore()
const queue = useAutoDraftStore()
const message = useMessage()
const show = ref(false)
const command = ref('')
const start = ref<number | null>(1)
const end = ref<number | null>(1)
const target = ref<number | null>(null)
const instructions = ref('')
const labels = { running: '续写中', paused: '已暂停', cancelled: '已取消', error: '等待重试', completed: '已完成' }
const total = computed(() => queue.ordered.length)
const task = computed(() => queue.job)
const locked = computed(() => queue.pending || queue.busy)
const commandError = computed(() => command.value.trim() && !parseDraftRange(command.value)
  ? '请输入类似「续写第1～20章」或「21-30」的范围。' : '')
const error = computed(() => commandError.value || draftRangeError(
  { start: start.value ?? 0, end: end.value ?? 0 }, total.value
) || (target.value != null && (target.value < 500 || target.value > 10000 || !Number.isInteger(target.value))
  ? '统一字数请填写 500 到 10000 之间的整数。' : ''))
const preview = computed(() => {
  if (error.value || !start.value || !end.value) return ''
  const first = queue.ordered[start.value - 1].title
  return start.value === end.value ? first : first + '　至　' + queue.ordered[end.value - 1].title
})
const actionText = computed(() => {
  const job = task.value
  return job && queue.pending ? labels[job.status] + ' ' + queue.done + '/' + job.ids.length : '自动续写'
})

function open(): void {
  if (task.value) {
    const job = task.value
    start.value = job.start
    end.value = job.end
    target.value = job.target
    instructions.value = job.instructions
    command.value = ''
  }
  show.value = true
}

function applyCommand(text: string): void {
  command.value = text
  const parsed = parseDraftRange(text)
  if (parsed) {
    start.value = parsed.start
    end.value = parsed.end
  }
}

function submit(): void {
  if (!start.value || !end.value || error.value || locked.value) return
  try {
    queue.start({ start: start.value, end: end.value, target: target.value, instructions: instructions.value.trim() })
  } catch (err) {
    message.error(err instanceof Error ? err.message : '无法启动自动续写。')
  }
}
</script>

<template>
  <button class="auto-trigger" :class="{ active: queue.pending }" @click="open" title="自动续写">
    <PenLine :size="16" />
    <span>{{ actionText }}</span>
  </button>
  <n-modal v-model:show="show" preset="card" :bordered="false"
    style="width: min(620px, calc(100vw - 32px))" title="自动续写">
    <div class="auto-body">
      <div class="book-line">
        <BookOpenText :size="17" />
        <strong>{{ app.currentProject?.title }}</strong>
        <span>全书 {{ total }} 个大纲节点</span>
      </div>
      <n-alert v-if="!queue.isCodex" type="warning">
        请在窗口顶部选择 Codex CLI 配置，再开始续写。
      </n-alert>
      <n-alert v-if="queue.storageWarning" type="warning">{{ queue.storageWarning }}</n-alert>
      <section v-if="task" class="progress" aria-live="polite">
        <div class="split">
          <strong>第 {{ task.start }}–{{ task.end }} 章 · {{ labels[task.status] }}</strong>
          <span>{{ queue.done }} / {{ task.ids.length }}</span>
        </div>
        <n-progress type="line" :show-indicator="false" :percentage="Math.round(queue.done * 100 / task.ids.length)"
          :status="task.error ? 'error' : 'default'" />
        <div v-if="queue.pending" class="current">
          <b>{{ task.stage || '下次继续' }}</b>
          {{ queue.ordered[queue.position - 1]?.title || '请检查大纲顺序' }}
        </div>
        <div class="muted">
          已写 {{ task.written }} 章　跳过 {{ task.skipped }} 章　{{ task.target ? '每章约 ' + task.target + ' 字' : '沿用大纲字数' }}
        </div>
        <n-alert v-if="task.error" type="error" :show-icon="false">{{ task.error }}</n-alert>
      </section>
      <template v-if="!locked">
        <label class="field">快速指定范围
          <n-input :value="command" clearable placeholder="粘贴指令，例如：续写第1～20章"
            @update:value="applyCommand" />
        </label>
        <div class="number-grid">
          <label class="field">起始章
            <n-input-number v-model:value="start" :min="1" :precision="0" :show-button="false"
              @update:value="command = ''" />
          </label>
          <label class="field">结束章
            <n-input-number v-model:value="end" :min="1" :precision="0" :show-button="false"
              @update:value="command = ''" />
          </label>
          <label class="field">每章目标字数
            <n-input-number v-model:value="target" clearable placeholder="沿用大纲"
              :precision="0" :show-button="false" />
          </label>
        </div>
        <div v-if="error" class="hint error">{{ error }}</div>
        <div v-else class="hint">{{ preview }}</div>
        <label class="field">补充创作要求（可选）
          <n-input v-model:value="instructions" type="textarea" :maxlength="2000" show-count
            :autosize="{ minRows: 3, maxRows: 6 }" placeholder="例如：用第三人称，保持上章视角，避免提前揭露身世。" />
        </label>
        <p class="muted">按全书大纲顺序从 1 计数。已有正文、非草稿或已完成节点会跳过。无需预建空章，初稿校审通过后逐章保存。</p>
      </template>
      <template v-else>
        <p v-if="task?.instructions" class="instructions">{{ task.instructions }}</p>
        <p class="muted">关闭弹窗后继续运行。切换作品或退出会暂停，回到这本书可从未完成的章节继续。已保存的章节不会因取消而删除。</p>
      </template>
    </div>
    <template #footer>
      <div class="footer">
        <n-popconfirm v-if="queue.pending" @positive-click="queue.stop(true)" positive-text="取消任务" negative-text="保留任务">
          <template #trigger><n-button type="error" text>取消任务</n-button></template>
          停止后会清除这次任务的断点，已保存章节会保留。
        </n-popconfirm>
        <div class="footer-right">
          <n-button @click="show = false">{{ task?.status === 'running' ? '后台继续' : '关闭' }}</n-button>
          <n-button v-if="task?.status === 'running'" @click="queue.stop()">
            <template #icon><Pause :size="16" /></template>暂停
          </n-button>
          <n-button v-else-if="queue.pending" type="primary" :disabled="queue.busy || !queue.isCodex" @click="queue.resume()">
            <template #icon><Play :size="16" /></template>
            {{ task?.error ? '重试本章' : '继续续写' }}
          </n-button>
          <n-button v-else type="primary" :disabled="locked || !!error || !queue.isCodex" @click="submit">
            <template #icon><PenLine :size="16" /></template>开始续写
          </n-button>
        </div>
      </div>
    </template>
  </n-modal>
</template>

<style scoped>
.auto-trigger {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 9px 14px;
  border-radius: var(--arc-radius-md);
  border: 1px solid color-mix(in srgb, var(--arc-primary) 24%, transparent);
  background: color-mix(in srgb, var(--arc-primary) 9%, var(--arc-bg-surface));
  color: var(--arc-primary);
  cursor: pointer;
  font-size: 13px;
  font-weight: 600;
}
.auto-trigger:hover, .auto-trigger.active { color: white; background: var(--arc-primary); }
.auto-body, .field, .progress { display: grid; gap: 14px; min-width: 0; }
.auto-body { max-height: 65vh; overflow-y: auto; padding: 2px 5px 3px 2px; overflow-wrap: anywhere; }
.book-line, .split, .footer, .footer-right { display: flex; align-items: center; gap: 10px; }
.book-line strong { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.split, .footer { justify-content: space-between; flex-wrap: wrap; }
.footer-right { margin-left: auto; }
.number-grid { display: grid; grid-template-columns: 1fr 1fr 1.3fr; gap: 12px; }
.field { gap: 7px; font-size: 13px; }
.hint, .muted, .book-line span { color: var(--arc-text-secondary); font-size: 13px; margin: 0; line-height: 1.75; }
.error { color: var(--arc-danger, #c04738); }
.progress { border-radius: 12px; background: color-mix(in srgb, var(--arc-primary) 7%, transparent); padding: 16px; gap: 9px; }
.current b { color: var(--arc-primary); margin-right: 10px; }
.instructions { margin: 0; white-space: pre-wrap; max-height: 120px; overflow-y: auto; }
@media (max-width: 510px) {
  .number-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .number-grid .field:last-child { grid-column: 1 / -1; }
}
</style>
