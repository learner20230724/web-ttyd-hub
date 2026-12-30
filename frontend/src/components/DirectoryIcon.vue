<script setup>
defineProps({ name: String })
const paths = {
  terminal: 'M4 6l6 6-6 6M13 18h7',
  close: 'M6 6l12 12M6 18L18 6',
  fold: 'M9 5l7 7-7 7',
  folder: 'M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7ZM3 10h18',
  chat: 'M21 11.5a9 8.5 0 0 1-9 8.5 10 10 0 0 1-4-.8L3 21l1.4-5A8.5 8.5 0 0 1 3 11.5a9 8.5 0 0 1 18 0Z',
  plus: 'M12 5v14M5 12h14',
  tick: 'M4 12l5 5L20 6',
  refresh: 'M20 10A8 8 0 1 0 20 15M20 4v6h-6',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6',
  help: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM9.5 9a2.6 2.6 0 1 1 4 2.2c-1 .7-1.5 1-1.5 2.3M12 17h.01',
  pin: 'M15 3l6 6-3 1-4 4v4l-8-8h4l4-4zM10 14l-7 7',
  back: 'M20 12H4m7-7-7 7 7 7'
}
</script>
<template>
  <svg width="19" height="19" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    <path :d="paths[name]" />
  </svg>
</template>
