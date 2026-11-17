import { describe, expect, it } from 'vitest'
import {
  ClientMessageSchema,
  CodeSchema,
  RejectReasonSchema,
  RemoveReasonSchema,
} from '../net/proto/gen/neo/v1/neo_pb'
import { COMMAND_TYPES, RESULT_CODES } from './commands'
import { Perm, PERM_DEFAULT, PERM_ROOT_ONLY } from './domain'
import { errorFromClose, errorFromReject, isFatal } from './errors'

/** ClientMessage oneof cases the engine owns rather than exposing as commands. */
const ENGINE_OWNED = ['hello', 'authenticate', 'ping', 'senderKeys', 'keyRequest']

describe('commands.ts mirrors neo.proto', () => {
  it('has exactly one command per ClientMessage request', () => {
    const oneof = ClientMessageSchema.oneofs.find((o) => o.name === 'msg')!
    const cases = oneof.fields.map((f) => f.localName).filter((n) => !ENGINE_OWNED.includes(n))
    expect([...COMMAND_TYPES].sort()).toEqual(cases.sort())
  })

  it('maps every Code', () => {
    expect(RESULT_CODES.length).toBe(CodeSchema.values.length)
    for (const v of CodeSchema.values) {
      const kebab = v.name.replace(/^CODE_/, '').toLowerCase().replaceAll('_', '-')
      expect(RESULT_CODES[v.number]).toBe(v.number === 0 ? null : kebab)
    }
  })
})

describe('errors.ts', () => {
  it('maps every RejectReason and RemoveReason', () => {
    for (const v of RejectReasonSchema.values) {
      if (v.number === 0) continue
      expect(errorFromClose(100 + v.number).code, v.name).not.toBe('closed')
    }
    for (const v of RemoveReasonSchema.values) {
      expect(errorFromClose(200 + v.number).message, v.name).toBeTruthy()
    }
  })

  it('marks the fatal cases', () => {
    expect(errorFromReject(3)).toMatchObject({ code: 'wrong-password', field: 'password', retriable: false })
    expect(isFatal(errorFromClose(201))).toBe(true) // kicked
    expect(isFatal(errorFromClose(204))).toBe(true) // replaced
    expect(isFatal(errorFromClose(106))).toBe(true) // banned
    expect(isFatal(errorFromClose(205))).toBe(false) // shutdown
    expect(errorFromClose(0).code).toBe('closed')
    expect(errorFromClose(4).code).toBe('unimplemented')
    expect(errorFromClose(201, 'bye').message).toBe('bye')
  })

  it('keeps the ban expiry', () => {
    expect(errorFromReject(6, '', 1000).banExpires).toBe(1_000_000)
  })
})

describe('domain.ts permissions', () => {
  it('keeps Mumble values', () => {
    expect(Perm.Listen).toBe(0x800)
    expect(Perm.ResetUserContent).toBe(0x100000)
    expect(Perm.Camera).toBe(0x2000)
    expect(PERM_DEFAULT).toBe(0x3f0e)
    expect(PERM_ROOT_ONLY).toBe(0x1f0000)
  })
})
