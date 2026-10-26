import { afterEach, describe, expect, it, vi } from 'vitest'
import { openMicrophone } from './devices'

function stubGetUserMedia(impl: (c: MediaStreamConstraints) => Promise<MediaStream>) {
  const getUserMedia = vi.fn(impl)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  return getUserMedia
}

const err = (name: string) => Object.assign(new Error(name), { name })
const stream = {} as MediaStream
const deviceOf = (c: MediaStreamConstraints) => (c.audio as MediaTrackConstraints).deviceId

describe('openMicrophone', () => {
  afterEach(() => vi.unstubAllGlobals())

  // Safari and Brave give a device a new id in each session, so a microphone
  // chosen earlier is "not found" although it is plugged in.
  it.each(['OverconstrainedError', 'NotFoundError'])('falls back to the default microphone when the chosen one is gone (%s)', async (name) => {
    const gum = stubGetUserMedia(async (c) => {
      if (deviceOf(c)) throw err(name)
      return stream
    })
    await expect(openMicrophone({ deviceId: 'stale' })).resolves.toBe(stream)
    expect(gum).toHaveBeenCalledTimes(2)
    expect(deviceOf(gum.mock.calls[1]![0])).toBeUndefined()
  })

  it('does not retry a refusal', async () => {
    const gum = stubGetUserMedia(async () => {
      throw err('NotAllowedError')
    })
    await expect(openMicrophone({ deviceId: 'mine' })).rejects.toMatchObject({ name: 'NotAllowedError' })
    expect(gum).toHaveBeenCalledTimes(1)
  })

  it('reports the default microphone missing as it is', async () => {
    const gum = stubGetUserMedia(async () => {
      throw err('NotFoundError')
    })
    await expect(openMicrophone()).rejects.toMatchObject({ name: 'NotFoundError' })
    expect(gum).toHaveBeenCalledTimes(1)
  })
})
