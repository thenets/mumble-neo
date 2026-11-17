// Permission bits with Mumble's display names, for the ACL grid and errors.

import { Perm } from '../../contracts/domain'

export interface PermInfo {
  bit: number
  /** Mumble's name for it. */
  name: string
  hint: string
  /** Only meaningful in the root channel. */
  rootOnly?: boolean
}

export const PERMISSIONS: readonly PermInfo[] = [
  { bit: Perm.Write, name: 'Write ACL', hint: 'Edit the channel and its ACL' },
  { bit: Perm.Traverse, name: 'Traverse', hint: 'See and pass through the channel' },
  { bit: Perm.Enter, name: 'Enter', hint: 'Join the channel' },
  { bit: Perm.Speak, name: 'Speak', hint: 'Talk in the channel' },
  { bit: Perm.MuteDeafen, name: 'Mute/Deafen', hint: 'Mute, deafen and suppress others' },
  { bit: Perm.Move, name: 'Move', hint: 'Move users out of or into the channel' },
  { bit: Perm.MakeChannel, name: 'Make channel', hint: 'Create subchannels' },
  { bit: Perm.LinkChannel, name: 'Link channel', hint: 'Link this channel to others' },
  { bit: Perm.Whisper, name: 'Whisper', hint: 'Whisper or shout into the channel' },
  { bit: Perm.TextMessage, name: 'Text message', hint: 'Send text messages' },
  { bit: Perm.MakeTempChannel, name: 'Make temporary', hint: 'Create temporary subchannels' },
  { bit: Perm.Listen, name: 'Listen', hint: 'Listen to the channel without joining' },
  { bit: Perm.ScreenShare, name: 'Screen share', hint: 'Share your screen with the channel' },
  { bit: Perm.Camera, name: 'Camera', hint: 'Share your camera with the channel' },
  { bit: Perm.Kick, name: 'Kick', hint: 'Kick users from the server', rootOnly: true },
  { bit: Perm.Ban, name: 'Ban', hint: 'Ban users and edit the ban list', rootOnly: true },
  { bit: Perm.Register, name: 'Register user', hint: 'Register others and manage registrations', rootOnly: true },
  { bit: Perm.SelfRegister, name: 'Register self', hint: 'Register yourself', rootOnly: true },
  { bit: Perm.ResetUserContent, name: 'Reset user content', hint: "Clear others' comments and avatars", rootOnly: true },
]

/** Display name of a single permission bit (or a hex fallback). */
export function permName(bit: number): string {
  return PERMISSIONS.find((p) => p.bit === bit)?.name ?? `0x${bit.toString(16)}`
}
