<script setup>
import MessageImages from './MessageImages.vue'
defineProps({ pendingMessages: Array, session: Object })
const emit = defineEmits(['loaded', 'dismiss'])
</script>

<template>
  <article v-for="item in pendingMessages" :key="item.id" class="pending-message" :class="item.status" :role="item.status === 'uncertain' ? 'alert' : 'status'">
    <div class="pending-text">{{ item.text }}</div>
    <MessageImages v-if="item.images?.length" :images="item.images" :session-name="session.name" :generation="session.createdAt" @loaded="emit('loaded')" />
    <div class="pending-status">
      <span>{{ item.status === 'sending' ? '发送中…' : item.status === 'delivered' ? (item.codex ? '已送达终端 · 等待 Codex 确认接收' : '已发送到终端') : item.error || '发送结果未确认，请查看全文模式后再决定是否重发' }}</span>
      <button v-if="item.status !== 'sending'" type="button" aria-label="关闭发送提示" @click="emit('dismiss', item.id)">×</button>
    </div>
  </article>
</template>

<style scoped>
.pending-message { margin:16px 0; padding:12px 14px; border:1px dashed #52729b; border-radius:14px; background:#18273d; }
.pending-text { font-size:var(--reading-size); white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.6; }
.pending-status { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-top:8px; font-size:12px; color:#93c5fd; }
.pending-status button { min-height:32px; min-width:32px; padding:0; background:transparent; font-size:20px; }
.pending-message.uncertain { border-color:#fda4af; }.uncertain .pending-status { color:#fda4af; }
</style>
