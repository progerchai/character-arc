<script setup lang="ts">
import { computed, ref } from 'vue'
import { BookMarked, Building2, Library, Link2, Network, UsersRound } from 'lucide-vue-next'
import type { ChapterReferencePreview } from '@/features/ai/chapterAssistantContext'

const props = defineProps<{ preview: ChapterReferencePreview }>()
type Group = keyof ChapterReferencePreview['counts']
const groups = [
  { id: 'characters', label: '角色', icon: UsersRound },
  { id: 'organizations', label: '组织', icon: Building2 },
  { id: 'worldviewEntries', label: '设定', icon: Library },
  { id: 'characterRelationships', label: '关系', icon: Link2 },
  { id: 'organizationMemberships', label: '归属', icon: Network }
] as const
const selected = ref<Group>()
const active = computed(() =>
  groups.find(group => group.id === selected.value)
  ?? groups.find(group => props.preview.counts[group.id])
  ?? groups[0]
)
const items = computed(() => props.preview[active.value.id].map(item => ({
  id: item.id,
  title: 'label' in item ? item.label : 'name' in item ? item.name : item.title,
  detail: 'role' in item ? item.role : 'type' in item ? item.type : ''
})))
const outline = computed(() => props.preview.currentOutlineItem)
const links = computed(() => [
  { label: '角色', names: outline.value?.relatedCharacterNames },
  { label: '组织', names: outline.value?.relatedOrganizationNames },
  { label: '设定', names: outline.value?.relatedWorldviewTitles }
].filter(group => group.names?.length))
</script>

<template>
  <div class="context-preview">
    <section class="outline-pane">
      <h3><BookMarked :size="16" />章节大纲</h3>
      <div class="outline-body arc-scrollbar" tabindex="0" aria-label="大纲内容">
        <h4>{{ outline?.title || (outline ? '未命名大纲' : '未绑定大纲') }}</h4>
        <p>{{ outline ? outline.summary || '这份大纲暂时没有摘要。' : '将根据章节标题、摘要和正文自动匹配相关资料。' }}</p>
        <dl v-if="links.length">
          <div v-for="link in links" :key="link.label">
            <dt>{{ link.label }}</dt>
            <dd>{{ link.names?.join('、') }}</dd>
          </div>
        </dl>
      </div>
    </section>

    <section class="reference-pane" aria-label="本章相关资料">
      <div class="categories" role="group" aria-label="资料分类">
        <button
          v-for="group in groups"
          :key="group.id"
          type="button"
          :aria-pressed="active.id === group.id"
          @click="selected = group.id"
        >
          {{ group.label }} <span>{{ preview.counts[group.id] }}</span>
        </button>
      </div>
      <ul
        v-if="items.length"
        :key="active.id"
        class="entries arc-scrollbar"
        :class="{ characters: active.id === 'characters' }"
        tabindex="0"
        :aria-label="active.label"
      >
        <li v-for="item in items" :key="item.id">
          <span class="entry-icon" aria-hidden="true">
            <template v-if="active.id === 'characters' && item.title">{{ Array.from(item.title)[0] }}</template>
            <component v-else :is="active.icon" :size="15" />
          </span>
          <span class="entry-name">{{ item.title }}</span>
          <span v-if="item.detail" class="entry-detail">{{ item.detail }}</span>
        </li>
      </ul>
      <div v-else class="empty">
        <component :is="active.icon" :size="26" :stroke-width="1.5" />
        暂无匹配的{{ active.label }}
      </div>
    </section>
  </div>
</template>

<style scoped>
.context-preview {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.06fr);
  grid-template-rows: minmax(0, 1fr);
  gap: 24px;
  height: 100%;
  overflow-wrap: anywhere;
}

.outline-pane, .reference-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}

.outline-pane {
  background: color-mix(in srgb, var(--arc-primary) 3%, var(--arc-bg-weak));
  border: 1px solid color-mix(in srgb, var(--arc-primary) 8%, var(--arc-border));
  border-radius: 12px;
}

h3, h4, p, ul, dl, dd { margin: 0; }
h3 {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 16px 20px 10px;
  color: var(--draft-accent);
  font-size: 13px;
  font-weight: 600;
}
.outline-body, .entries {
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.outline-body {
  margin-bottom: 14px;
  padding: 0 20px;
  line-height: 1.88;
  font-size: 14px;
  user-select: text;
}
/* 有溢出时淡出下沿，滚动到末尾后显示完整的最后一行。 */
@supports (animation-timeline: scroll()) {
  .outline-body, .entries {
    animation: reveal-end steps(1, end) both;
    animation-timeline: scroll(self block);
  }
  @keyframes reveal-end {
    from { mask-image: linear-gradient(to bottom, #000 calc(100% - 28px), transparent); }
    to { mask-image: none; }
  }
}
h4 {
  margin-bottom: 9px;
  font-size: 17px;
  line-height: 1.55;
  letter-spacing: .01em;
}
p {
  color: color-mix(in srgb, var(--arc-text-primary) 50%, var(--arc-text-secondary));
  white-space: pre-line;
}
dl {
  display: grid;
  gap: 7px;
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px solid var(--arc-border);
  color: var(--arc-text-secondary);
  font-size: 13px;
  line-height: 1.65;
}
dl > div { display: flex; gap: 12px; }
dt { flex: none; font-weight: 600; }

.categories {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  padding: 4px;
  background: var(--arc-bg-body);
  border-radius: 10px;
}
.categories button {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 32px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--arc-text-secondary);
  cursor: pointer;
  font-size: 13px;
}
.categories button:hover { color: var(--draft-accent); }
.categories button[aria-pressed="true"] {
  background: var(--arc-bg-surface);
  color: var(--draft-accent);
  font-weight: 600;
  box-shadow: var(--arc-shadow-sm);
}
.categories span { font-size: 12px; font-variant-numeric: tabular-nums; }
.entries {
  list-style: none;
  margin-top: 6px;
  padding: 0 5px;
}
li {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 49px;
  padding: 10px 4px;
  font-size: 14px;
  line-height: 1.55;
}
li + li { border-top: 1px solid var(--arc-border); }
.entry-icon {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  flex: none;
  border-radius: 50%;
  background: var(--arc-primary-soft);
  color: var(--draft-accent);
  font-size: 13px;
  font-weight: 600;
}
.entry-name { font-weight: 550; }
.entry-name:has(+ .entry-detail) { flex: 0 0 38%; }
.characters .entry-name:has(+ .entry-detail) { flex-basis: 5em; }
.entry-name:last-child { font-weight: 400; }
.entry-detail { color: var(--arc-text-secondary); font-size: 13px; }
.empty {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  min-height: 120px;
  font-size: 13px;
  color: var(--arc-text-secondary);
}
.empty svg { color: var(--arc-text-hint); }

@media (max-width: 760px), (max-height: 560px) {
  .context-preview {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto;
    height: auto;
    gap: 18px;
  }
  .outline-body { max-height: clamp(130px, 22dvh, 190px); overscroll-behavior: auto; }
  .categories { position: sticky; top: 32px; }
  .entries { overflow: visible; }
}

@media (max-width: 460px) {
  .categories button { gap: 3px; font-size: 12px; }
  li { gap: 8px; padding-inline: 0; }
  .characters .entry-name:has(+ .entry-detail) { flex-basis: 4em; }
}
</style>
