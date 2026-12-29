import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { isCodexCliProvider } from '@shared/ai-provider-catalog'
import { generateAutoDraft, type AutoDraftInput, type AutoDraftRequest } from '@shared/auto-draft'
import { buildProjectWritingStyleContext } from '@shared/writing-styles'
import { useAppStore } from '@/stores/app'
import {
  draftContinuity, draftOutlines, draftRangeError, draftReferences, draftSlot,
  hasDraftBody, precedingDrafts, type DraftOptions
} from '@/features/chapters/autoDraft'
import { parseChapterWordTarget } from '@/features/chapters/wordTarget'
import type { ChapterDraft } from '@/types/app'

type JobStatus = 'running' | 'paused' | 'error' | 'completed' | 'cancelled'
type DraftJob = DraftOptions & {
  projectId: string
  ids: string[]
  written: number
  skipped: number
  status: JobStatus
  stage: string
  error: string
}

const stageText = { draft: '撰写初稿', review: '校审情节与衔接', repair: '修订正文' }
const checkpointKey = (id: string) => 'characterarc:autodraft:v1:' + id
const count = (task: DraftJob) => task.written + task.skipped
const finished = (task: DraftJob) => task.status === 'completed' || task.status === 'cancelled'

function restore(projectId: string): DraftJob | null {
  try {
    const raw = localStorage.getItem(checkpointKey(projectId))
    if (!raw) return null
    const data = JSON.parse(raw) as DraftJob
    if (data.projectId !== projectId || !Array.isArray(data.ids) || data.ids.length !== data.end - data.start + 1 ||
      draftRangeError(data, data.end) || typeof data.instructions !== 'string' || !Number.isSafeInteger(data.written) ||
      !Number.isSafeInteger(data.skipped) || data.skipped < 0 || data.written < 0 || count(data) >= data.ids.length) return null
    return { ...data, status: 'paused', stage: '', error: '' }
  } catch {
    return null
  }
}

async function requestText(request: AutoDraftRequest, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const id = crypto.randomUUID()
  const abort = () => { void window.characterArc.cancelAutoDraftText(id).catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    const text = await window.characterArc.generateAutoDraftText({ ...request, id })
    signal.throwIfAborted()
    return text
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export const useAutoDraftStore = defineStore('auto-draft', () => {
  const app = useAppStore()
  const ordered = computed(() => draftOutlines(app.outlineVolumes, app.outlineItems))
  const job = ref<DraftJob | null>(null)
  const busy = ref(false)
  const storageWarning = ref('')
  const isCodex = computed(() => isCodexCliProvider(app.appSettings.provider))
  const pending = computed(() => job.value != null && !finished(job.value))
  const done = computed(() => job.value ? count(job.value) : 0)
  const position = computed(() => job.value ? Math.min(job.value.start + done.value, job.value.end) : 0)
  let controller: AbortController | undefined

  function checkpoint(task: DraftJob): void {
    try {
      if (finished(task)) localStorage.removeItem(checkpointKey(task.projectId))
      else {
        // Keep only the range and its stable IDs. Body and continuity notes belong in the book.
        const { projectId, ids, start, end, instructions, target, written, skipped } = task
        localStorage.setItem(checkpointKey(projectId), JSON.stringify({
          projectId, ids, start, end, instructions, target, written, skipped
        }))
      }
      storageWarning.value = ''
    } catch {
      storageWarning.value = '本机无法保存断点。已写章节会保留，重启后请重新选择范围。'
    }
  }

  function stop(cancel = false): void {
    const task = job.value
    if (!task || finished(task)) return
    task.status = cancel ? 'cancelled' : 'paused'
    task.stage = task.error = ''
    controller?.abort()
    checkpoint(task)
  }

  watch(() => app.selectedProjectId, id => {
    if (job.value?.status === 'running') stop()
    job.value = id ? restore(id) : null
    storageWarning.value = ''
  }, { immediate: true, flush: 'sync' })
  watch(() => app.currentView, view => {
    if (view !== 'workbench' && view !== 'chapter-studio' && job.value?.status === 'running') stop()
  }, { flush: 'sync' })
  watch(isCodex, active => {
    if (!active && job.value?.status === 'running') stop()
  }, { flush: 'sync' })

  function assertActive(task: DraftJob, signal: AbortSignal): void {
    signal.throwIfAborted()
    if (!app.hasHydrated || task.projectId !== app.selectedProjectId || app.currentProject?.id !== task.projectId) {
      throw new Error('作品已切换，请回到原作品继续。')
    }
    if (!isCodex.value) throw new Error('请先在顶部切换到 Codex CLI 配置。')
    if (task.ids.some((id, i) => ordered.value[task.start - 1 + i]?.id !== id)) {
      throw new Error('大纲顺序或章节数量发生变化，请取消本次任务并重新选择范围。')
    }
  }

  // Read only the closest preceding body. Inactive chapters normally hold previews, never full prose.
  async function previous(number: number, task: DraftJob): Promise<string[]> {
    const recent = precedingDrafts(ordered.value, number, app.chapters)
    const last = recent.at(-1)
    if (last?.adjacent && last.contentLoaded === false) {
      const loaded = await app.ensureChapterContent(last.id, task.projectId)
      if (!loaded || loaded.contentLoaded === false) throw new Error('无法读取前文，请检查本地书库后重试。')
      recent[recent.length - 1] = { ...loaded, adjacent: true }
    }
    return draftContinuity(recent)
  }

  async function checkStoredEmpty(projectId: string, chapter: ChapterDraft): Promise<void> {
    const { success, result } = await window.characterArc.readChapterFromDb(projectId, chapter.id)
    if (!success || !result || result.id !== chapter.id || result.title !== chapter.title ||
        (result.summary || '待补充章节摘要') !== chapter.summary || result.status !== chapter.status ||
        hasDraftBody({ ...chapter, contentLoaded: true, content: result.content })) {
      throw new Error('书库中的目标章已有内容或已变化。请检查后重试，不会覆盖原稿。')
    }
  }

  async function processOne(task: DraftJob, signal: AbortSignal): Promise<'written' | 'skipped'> {
    assertActive(task, signal)
    const number = task.start + count(task)
    const item = ordered.value[number - 1]
    if (item.status === 'done') return 'skipped'
    const slot = draftSlot(item, app.chapters)
    if (slot && (hasDraftBody(slot) || slot.status !== 'draft')) return 'skipped'
    const volume = app.outlineVolumes.find(v => v.id === item.volumeId)
    if (!volume) throw new Error('当前大纲节点缺少分卷，请先检查。')
    const target = task.target ?? parseChapterWordTarget(item.wordTarget)
    if (!Number.isSafeInteger(target) || target < 500 || target > 10000) {
      throw new Error('字数目标应为 500 到 10000 字，请调整大纲或重新指定统一字数。')
    }
    if (!item.title.trim() || !item.summary.trim()) throw new Error('请先补齐本章标题与剧情细纲。')
    const title = /^第\s*\d+\s*章/.test(item.title) ? item.title : '第' + number + '章：' + item.title
    const before = JSON.stringify([item, slot])
    const verify = () => {
      assertActive(task, signal)
      const current = ordered.value[number - 1]
      if (JSON.stringify([current, draftSlot(current, app.chapters)]) !== before) {
        throw new Error('生成期间大纲或章节已修改，已保留你的更改，未写入本次生成结果。')
      }
    }
    task.stage = '读取前文'
    if (slot) await checkStoredEmpty(task.projectId, slot)
    verify()
    const history = await previous(number, task)
    verify()
    const project = app.currentProject!
    const refs = draftReferences(item, app)
    const style = buildProjectWritingStyleContext(project).prompt
    if (style) refs.push('本书文风：' + style.slice(0, 1200))
    const input: AutoDraftInput = {
      number, title, summary: item.summary, conflict: item.conflict, target,
      book: [project.title, project.genre].filter(Boolean).join(' · '),
      volume: volume.title, references: refs, previous: history, instructions: task.instructions
    }
    const result = await generateAutoDraft(input, {
      generate: requestText, signal,
      onProgress(stage, attempt) {
        task.stage = stageText[stage] + (attempt > 1 ? ' · 第 ' + attempt + ' 次' : '')
      }
    })
    verify()
    task.stage = '核对并保存'
    const latest = await previous(number, task)
    if (JSON.stringify(latest) !== JSON.stringify(history)) throw new Error('生成期间前文已修改，请重新生成本章。')
    if (slot) await checkStoredEmpty(task.projectId, slot)
    verify()
    await app.saveAutoDraftChapter({
      projectId: task.projectId, outlineId: item.id, chapterId: slot?.id, target,
      text: result.text, note: result.note
    })
    return 'written'
  }

  async function run(): Promise<void> {
    const task = job.value
    if (busy.value || !task || finished(task)) return
    const key = 'auto-draft:' + task.projectId
    busy.value = true
    controller = new AbortController()
    const { signal } = controller
    task.status = 'running'
    task.stage = '准备续写'
    task.error = ''
    app.registerManualTask({
      key, kind: 'chapter-draft', panel: 'outline', label: '自动续写 · 第 ' + task.start + '–' + task.end + ' 章',
      description: app.currentProject?.title, onCancel: () => stop(true)
    })
    try {
      assertActive(task, signal)
      checkpoint(task)
      if (app.isPersistencePending || app.persistenceError) await app.persistWorkspace()
      if (app.persistenceError) throw new Error(app.persistenceError)
      while (count(task) < task.ids.length) {
        assertActive(task, signal)
        const outcome = await processOne(task, signal)
        task[outcome]++
        checkpoint(task)
        if (signal.aborted) break
      }
      if (!signal.aborted) task.status = 'completed'
    } catch (error) {
      if (!signal.aborted) {
        task.status = 'error'
        task.error = error instanceof Error ? error.message : '自动续写出错，请稍后重试。'
      }
    } finally {
      task.stage = ''
      checkpoint(task)
      app.finalizeManualTask(key, task.error ? 'error' : 'done', task.error)
      controller = undefined
      busy.value = false
    }
  }

  function start(options: DraftOptions): void {
    if (busy.value || pending.value) return
    const error = draftRangeError(options, ordered.value.length)
    if (error) throw new Error(error)
    if (!isCodex.value) throw new Error('请先选择 Codex CLI 配置。')
    job.value = {
      ...options, ids: ordered.value.slice(options.start - 1, options.end).map(x => x.id),
      projectId: app.selectedProjectId, written: 0, skipped: 0, status: 'paused', stage: '', error: ''
    }
    void run()
  }

  return { ordered, job, busy, isCodex, pending, done, position, storageWarning, start, resume: run, stop }
})
