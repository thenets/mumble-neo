import { describe, expect, it } from 'vitest'
import { classifyJoinCode } from './joinCode'

describe('classifyJoinCode', () => {
  it('reads a link code, with or without its dash, in any case', () => {
    expect(classifyJoinCode('ABCDE-FGH23')).toEqual({ linkCode: 'ABCDE-FGH23' })
    expect(classifyJoinCode(' abcde fgh23 ')).toEqual({ linkCode: 'abcde fgh23' })
    expect(classifyJoinCode('ABCDEFGH23')).toEqual({ linkCode: 'ABCDEFGH23' })
  })

  it('reads anything else as an admin token', () => {
    expect(classifyJoinCode('3f9a0c1b2d4e5f60718293a4b5c6d7e8f901')).toEqual({ adminToken: '3f9a0c1b2d4e5f60718293a4b5c6d7e8f901' })
    expect(classifyJoinCode('e2e-secret')).toEqual({ adminToken: 'e2e-secret' })
    // Look-alikes (0, 1, I, L, O, U) are never in a link code.
    expect(classifyJoinCode('ABCDE-FGH10')).toEqual({ adminToken: 'ABCDE-FGH10' })
  })

  it('is nothing when empty', () => {
    expect(classifyJoinCode('  ')).toBeNull()
  })
})
