// The words and numbers on the chat's transfer items (sending and
// receiving pictures): title, percentage, bytes, speed, time left.

import { describe, expect, it } from 'vitest'
import { percent, progressDetail, receivingTitle, remainingLabel, sendingTitle } from './transferModel'

describe('transferModel', () => {
  it('percent: whole numbers, 0 for nothing known, never past 100', () => {
    expect(percent(0, 0)).toBe(0)
    expect(percent(1, 3)).toBe(33)
    expect(percent(5, 4)).toBe(100)
  })

  it('sendingTitle: one picture by name, several by count, with the size (the design’s “Copying 24 items (1.2 GB)”)', () => {
    expect(sendingTitle(['photo.jpg'], 1_258_291)).toBe('Sending photo.jpg (1.2 MB)')
    expect(sendingTitle(['a.png', 'b.png', 'c.png'], 4 << 20)).toBe('Sending 3 images (4 MB)')
  })

  it('receivingTitle: “Receiving <image> from <name>”, before the type is known too', () => {
    expect(receivingTitle('image-ab12cd34.png', 'jonas')).toBe('Receiving image-ab12cd34.png from jonas')
    expect(receivingTitle(null, 'jonas')).toBe('Receiving a picture from jonas')
  })

  it('progressDetail: bytes of the size, and the speed once a second has passed', () => {
    expect(progressDetail(1_468_006, 6_710_886, 500)).toBe('1.4 MB of 6.4 MB')
    expect(progressDetail(1_468_006, 6_710_886, 1790)).toBe('1.4 MB of 6.4 MB · 801 KB/s')
  })

  it('remainingLabel: about how long, from the speed so far', () => {
    expect(remainingLabel(0, 1000, 100)).toBe('Working out the time left…')
    expect(remainingLabel(500_000, 1_000_000, 1000)).toBe('About 1 second remaining')
    expect(remainingLabel(100_000, 2_100_000, 1000)).toBe('About 20 seconds remaining')
    expect(remainingLabel(100_000, 100_000_000, 1000)).toBe('About 17 minutes remaining')
    expect(remainingLabel(1000, 1000, 1000)).toBe('Waiting for the server to take it…')
  })
})
