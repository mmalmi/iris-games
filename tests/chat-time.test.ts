import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  chatDayDivider,
  formatChatDayLabel,
  formatChatIso,
  formatChatTime,
  formatChatTooltip,
  isSameLocalDay,
} from '../src/chat-time.ts'

describe('chat-time', () => {
  it('returns empty strings for invalid or missing timestamps', () => {
    for (const bad of [undefined, 0, -1000, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(formatChatTime(bad), '')
      assert.equal(formatChatTooltip(bad), '')
      assert.equal(formatChatIso(bad), '')
      assert.equal(formatChatDayLabel(bad), '')
      assert.equal(chatDayDivider(bad, undefined), '')
    }
  })

  it('formats short clock time, full tooltip, and ISO string', () => {
    const ts = new Date(2026, 11, 17, 14, 4, 43).getTime()
    assert.equal(formatChatTime(ts, 'en-GB'), '14:04')
    const tooltip = formatChatTooltip(ts, 'en-GB')
    assert.match(tooltip, /17/)
    assert.match(tooltip, /2026/)
    assert.match(tooltip, /14:04:43/)
    assert.equal(formatChatIso(ts), new Date(ts).toISOString())
  })

  it('detects same local calendar day and formats day labels', () => {
    const now = new Date(2026, 11, 17, 14, 4, 0).getTime()
    const earlierToday = new Date(2026, 11, 17, 8, 15, 0).getTime()
    const yesterday = new Date(2026, 11, 16, 22, 30, 0).getTime()
    const earlierMonth = new Date(2026, 11, 10, 12, 0, 0).getTime()
    const lastYear = new Date(2025, 11, 10, 12, 0, 0).getTime()

    assert.equal(isSameLocalDay(earlierToday, now), true)
    assert.equal(isSameLocalDay(yesterday, now), false)

    assert.equal(formatChatDayLabel(earlierToday, now, 'en-US'), 'Today')
    assert.equal(formatChatDayLabel(yesterday, now, 'en-US'), 'Yesterday')
    assert.equal(formatChatDayLabel(earlierMonth, now, 'en-US'), 'Dec 10')
    assert.equal(formatChatDayLabel(lastYear, now, 'en-US'), 'Dec 10, 2025')
  })

  it('omits day dividers for same-day threads and marks cross-day transitions', () => {
    const now = new Date(2026, 11, 17, 14, 4, 0).getTime()
    const t1 = new Date(2026, 11, 17, 13, 50, 0).getTime()
    const t2 = new Date(2026, 11, 17, 14, 1, 0).getTime()
    const y1 = new Date(2026, 11, 16, 21, 0, 0).getTime()
    const y2 = new Date(2026, 11, 16, 21, 5, 0).getTime()
    const d1 = new Date(2026, 11, 14, 10, 0, 0).getTime()

    // All today -> no dividers
    assert.equal(chatDayDivider(t1, undefined, now, 'en-US'), '')
    assert.equal(chatDayDivider(t2, t1, now, 'en-US'), '')

    // Yesterday -> Today
    assert.equal(chatDayDivider(y1, undefined, now, 'en-US'), 'Yesterday')
    assert.equal(chatDayDivider(y2, y1, now, 'en-US'), '')
    assert.equal(chatDayDivider(t1, y2, now, 'en-US'), 'Today')
    assert.equal(chatDayDivider(t2, t1, now, 'en-US'), '')

    // Older date -> Yesterday
    assert.equal(chatDayDivider(d1, undefined, now, 'en-US'), 'Dec 14')
    assert.equal(chatDayDivider(y1, d1, now, 'en-US'), 'Yesterday')
  })
})
