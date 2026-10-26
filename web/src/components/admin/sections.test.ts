import { describe, expect, it } from 'vitest'
import { ADMIN_SECTIONS, fillServer, isAdminSection, navSections, shownSection } from './sections'

const REGULAR = [{ id: 'profile' as const }, { id: 'voice' as const }]

describe('Administration sections', () => {
  it('are the mock’s six, in its order', () => {
    expect(ADMIN_SECTIONS.map((s) => s.label)).toEqual(['Overview', 'Channels', 'Groups & permissions', 'Registered users', 'Bans', 'Server settings'])
    expect(ADMIN_SECTIONS.every((s) => isAdminSection(s.id))).toBe(true)
    expect(isAdminSection('profile')).toBe(false)
  })

  it('the nav lists them only for an admin', () => {
    expect(navSections(REGULAR, true).admin).toHaveLength(6)
    expect(navSections(REGULAR, false).admin).toEqual([])
    expect(navSections(REGULAR, false).regular).toBe(REGULAR)
  })

  it('an admin section falls back when you are not (or no longer) an admin', () => {
    expect(shownSection('admin-bans', true, 'profile')).toBe('admin-bans')
    expect(shownSection('admin-bans', false, 'profile')).toBe('profile')
    expect(shownSection('voice', false, 'profile')).toBe('voice')
    expect(shownSection('voice', true, 'profile')).toBe('voice')
  })

  it('names the server in the instruction lines', () => {
    expect(fillServer('{server} at a glance', 'Neo HQ')).toBe('Neo HQ at a glance')
    expect(fillServer('These apply to everyone on {server}.', '')).toBe('These apply to everyone on this server.')
  })
})
