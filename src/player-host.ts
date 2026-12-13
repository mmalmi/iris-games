export type PlayerStatePatch = {
  title?: string
  url?: string
  dockable?: boolean
  muted?: boolean
  toggleMute?: (() => void) | null
}
