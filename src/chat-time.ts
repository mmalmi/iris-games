const defaultClockFormat = new Intl.DateTimeFormat(undefined, {
  timeStyle: 'short',
})

const defaultTooltipFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'medium',
})

const defaultSameYearDayFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
})

const defaultOtherYearDayFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})

function validMs(ms: number | undefined): ms is number {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0
}

export function formatChatTime(ms: number | undefined, locale?: string): string {
  if (!validMs(ms)) return ''
  try {
    const date = new Date(ms)
    if (locale) {
      return new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(date)
    }
    return defaultClockFormat.format(date)
  } catch {
    return ''
  }
}

export function formatChatTooltip(ms: number | undefined, locale?: string): string {
  if (!validMs(ms)) return ''
  try {
    const date = new Date(ms)
    if (locale) {
      return new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'medium',
      }).format(date)
    }
    return defaultTooltipFormat.format(date)
  } catch {
    return ''
  }
}

export function formatChatIso(ms: number | undefined): string {
  if (!validMs(ms)) return ''
  try {
    return new Date(ms).toISOString()
  } catch {
    return ''
  }
}

export function isSameLocalDay(aMs: number | undefined, bMs: number | undefined): boolean {
  if (!validMs(aMs) || !validMs(bMs)) return false
  const a = new Date(aMs)
  const b = new Date(bMs)
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

export function formatChatDayLabel(
  ms: number | undefined,
  nowMs = Date.now(),
  locale?: string,
): string {
  if (!validMs(ms)) return ''
  try {
    const date = new Date(ms)
    const now = new Date(nowMs)
    if (isSameLocalDay(ms, nowMs)) return 'Today'
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
    if (
      date.getFullYear() === yesterday.getFullYear() &&
      date.getMonth() === yesterday.getMonth() &&
      date.getDate() === yesterday.getDate()
    ) {
      return 'Yesterday'
    }
    const sameYear = date.getFullYear() === now.getFullYear()
    if (locale) {
      return new Intl.DateTimeFormat(locale, {
        month: 'short',
        day: 'numeric',
        ...(sameYear ? {} : { year: 'numeric' }),
      }).format(date)
    }
    return (sameYear ? defaultSameYearDayFormat : defaultOtherYearDayFormat).format(date)
  } catch {
    return ''
  }
}

/**
 * Returns a day divider label for a DM message list item, keeping same-day threads
 * uncluttered (no divider when all messages are from today) while marking transitions
 * and threads that start on an earlier day.
 */
export function chatDayDivider(
  ms: number | undefined,
  prevMs: number | undefined,
  nowMs = Date.now(),
  locale?: string,
): string {
  if (!validMs(ms)) return ''
  if (!validMs(prevMs)) {
    return isSameLocalDay(ms, nowMs) ? '' : formatChatDayLabel(ms, nowMs, locale)
  }
  return isSameLocalDay(prevMs, ms) ? '' : formatChatDayLabel(ms, nowMs, locale)
}
