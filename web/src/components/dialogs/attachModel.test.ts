import { describe, expect, it } from 'vitest'
import {
  MAX_ATTACHMENTS,
  attachmentError,
  canSendFiles,
  carriesFiles,
  formatBytes,
  offerError,
  previewable,
  removeAt,
  transferFiles,
  type TransferLike,
} from './attachModel'

const file = (name: string, type: string, size = 10) => new File([new Uint8Array(size)], name, { type })
const item = (f: File | null, kind = 'file') => ({ kind, getAsFile: () => f })

describe('transferFiles', () => {
  it('takes the files list when there is one', () => {
    const a = file('a.png', 'image/png')
    const b = file('b.txt', 'text/plain')
    expect(transferFiles({ files: [a, b], items: [item(a)], types: ['Files'] })).toEqual([a, b])
  })

  it('falls back to file items when files is empty (a pasted screenshot in some browsers)', () => {
    const shot = file('image.png', 'image/png')
    const dt: TransferLike = { files: [], items: [item(null, 'string'), item(shot), item(null)], types: ['text/html', 'Files'] }
    expect(transferFiles(dt)).toEqual([shot])
  })

  it('is empty for text, links and nothing', () => {
    expect(transferFiles({ files: [], items: [item(null, 'string')], types: ['text/plain'] })).toEqual([])
    expect(transferFiles({ types: ['text/uri-list', 'text/plain'] })).toEqual([])
    expect(transferFiles(null)).toEqual([])
    expect(transferFiles(undefined)).toEqual([])
  })
})

describe('carriesFiles', () => {
  it('sees files by the Files type while their contents are still hidden', () => {
    expect(carriesFiles({ files: [], types: ['Files'] })).toBe(true)
    expect(carriesFiles({ items: [item(null)] })).toBe(true)
  })

  it('ignores dragged text and links', () => {
    expect(carriesFiles({ files: [], items: [item(null, 'string')], types: ['text/plain', 'text/uri-list', 'text/html'] })).toBe(false)
    expect(carriesFiles(null)).toBe(false)
  })
})

describe('attachmentError', () => {
  const max = 4 << 20
  it('takes the server’s raster types up to the limit', () => {
    for (const t of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) expect(attachmentError({ type: t, size: 1000 }, max)).toBeNull()
    expect(attachmentError({ type: 'image/png', size: max }, max)).toBeNull()
  })

  it('says what the attach button says', () => {
    expect(attachmentError({ type: 'application/pdf', size: 10 }, max)).toBe('Only PNG, JPEG, WebP and GIF images can be attached.')
    expect(attachmentError({ type: 'image/svg+xml', size: 10 }, max)).toBe('Only PNG, JPEG, WebP and GIF images can be attached.')
    expect(attachmentError({ type: '', size: 10 }, max)).toBe('Only PNG, JPEG, WebP and GIF images can be attached.')
    expect(attachmentError({ type: 'image/png', size: max + 1 }, max)).toBe('Attachments are limited to 4096 KB.')
  })

  it('refuses an empty file (the server does too)', () => {
    expect(attachmentError({ type: 'image/png', size: 0 }, max)).toBe('This file is empty.')
  })
})

describe('offerError and canSendFiles', () => {
  it('says when the server takes no attachments', () => {
    expect(offerError(1, 0)).toBe('This server does not take attachments.')
    expect(canSendFiles([{ type: 'image/png', size: 1 }], 0)).toBe(false)
  })

  it('caps one message at the server’s count', () => {
    expect(offerError(MAX_ATTACHMENTS, 100)).toBeNull()
    expect(offerError(MAX_ATTACHMENTS + 2, 100)).toBe(`A message takes at most ${MAX_ATTACHMENTS} images. Remove 2 to send the rest.`)
  })

  it('needs every file to be sendable, and at least one', () => {
    const ok = { type: 'image/png', size: 5 }
    expect(canSendFiles([ok, ok], 100)).toBe(true)
    expect(canSendFiles([ok, { type: 'text/plain', size: 5 }], 100)).toBe(false)
    expect(canSendFiles([ok, { type: 'image/gif', size: 101 }], 100)).toBe(false)
    expect(canSendFiles([], 100)).toBe(false)
  })
})

describe('list editing', () => {
  it('removeAt drops one entry and keeps the order', () => {
    const list = ['a', 'b', 'c'] as const
    expect(removeAt(list, 1)).toEqual(['a', 'c'])
    expect(removeAt(list, 0)).toEqual(['b', 'c'])
    expect(removeAt(list, 5)).toEqual(['a', 'b', 'c'])
    expect(list).toEqual(['a', 'b', 'c'])
  })
})

describe('previewable and formatBytes', () => {
  it('tries a picture for images only', () => {
    expect(previewable({ type: 'image/png' })).toBe(true)
    expect(previewable({ type: 'image/heic' })).toBe(true)
    expect(previewable({ type: 'application/pdf' })).toBe(false)
    expect(previewable({ type: '' })).toBe(false)
  })

  it('formats sizes', () => {
    expect(formatBytes(1)).toBe('1 byte')
    expect(formatBytes(512)).toBe('512 bytes')
    expect(formatBytes(12 * 1024 + 100)).toBe('12 KB')
    expect(formatBytes(1024 * 1024)).toBe('1 MB')
    expect(formatBytes(1.5 * 1024 * 1024)).toBe('1.5 MB')
    expect(formatBytes(42 * 1024 * 1024)).toBe('42 MB')
  })
})
