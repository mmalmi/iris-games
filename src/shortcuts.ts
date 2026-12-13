export type SocialTab = 'friends' | 'chat' | 'invite'

export function canShortcut(e: KeyboardEvent) {
  return (
    !e.defaultPrevented &&
    !e.isComposing &&
    !e.repeat &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.metaKey &&
    !document.querySelector('dialog[open]') &&
    !(
      e.target instanceof Element &&
      e.target.closest('input, textarea, select, [contenteditable], [role="textbox"]')
    )
  )
}

export function socialShortcut(e: KeyboardEvent): SocialTab | undefined {
  if (!['KeyP', 'KeyJ', 'KeyT', 'Tab'].includes(e.code) || !canShortcut(e)) return
  if (e.shiftKey && e.key === 'Tab' && e.target instanceof HTMLCanvasElement) return 'friends'
  if (e.shiftKey) return
  if (e.code === 'KeyP') return 'friends'
  if (e.code === 'KeyT') return 'chat'
  if (e.code === 'KeyJ') return 'invite'
}
