// The camera quality presets as the UI names them (the numbers are in
// video/cameraPlan.ts), for the camera menu and Settings > Video.

import type { CameraQuality } from '../contracts/engine'

/** The presets as the UI names them. */
export const CAMERA_QUALITY_INFO: Record<CameraQuality, { label: string; send: string; view: string }> = {
  auto: { label: 'Auto', send: 'Up to 720p at 30 fps, adapting to your connection', view: 'Sized to each tile, adapting to your connection' },
  high: { label: 'High', send: 'Up to 720p at 30 fps', view: 'The best each camera sends' },
  mid: { label: 'Mid', send: 'Up to 540p at 30 fps, 1 Mbit/s', view: 'Up to 540p at 30 fps' },
  low: { label: 'Low', send: 'Up to 360p at 30 fps, 500 kbit/s', view: 'Up to 360p at 15 fps' },
  verylow: { label: 'Very low', send: '180p at 15 fps, 150 kbit/s', view: 'Up to 180p at 8 fps' },
}
export const CAMERA_QUALITY_ORDER: CameraQuality[] = ['auto', 'high', 'mid', 'low', 'verylow']
