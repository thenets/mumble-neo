import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { NOTICES_SOURCE, listedPackages, packageOf, unlistedPackages } from './notices'

describe('packageOf', () => {
  it('names the package of a module under node_modules', () => {
    expect(packageOf('/src/web/node_modules/react/index.js')).toBe('react')
    expect(packageOf('/src/web/node_modules/@bufbuild/protobuf/dist/esm/index.js')).toBe('@bufbuild/protobuf')
    expect(packageOf('C:\\src\\web\\node_modules\\react-dom\\client.js?commonjs-exports')).toBe('react-dom')
  })
  it('takes the innermost package of a nested node_modules', () => {
    expect(packageOf('/w/node_modules/a/node_modules/@s/b/x.js')).toBe('@s/b')
  })
  it('is null for app code and virtual modules', () => {
    expect(packageOf('/src/web/src/main.tsx')).toBeNull()
    expect(packageOf('\0vite/preload-helper.js')).toBeNull()
    expect(packageOf('/w/node_modules/@scope')).toBeNull()
  })
})

describe('unlistedPackages', () => {
  const notices = ['Contents', '', 'npm packages bundled into the web client (2):', '  [npm] @bufbuild/protobuf 2.16.0: Apache-2.0 AND BSD-3-Clause', '  [npm] react 19.3.0: MIT', '  [go] react-dom v1: MIT', ''].join('\n')
  it('reads the npm entries of the contents only', () => {
    expect([...listedPackages(notices)].sort()).toEqual(['@bufbuild/protobuf', 'react'])
  })
  it('lists each package missing from the notices once, sorted', () => {
    const ids = ['/w/node_modules/react/index.js', '/w/node_modules/scheduler/index.js', '/w/node_modules/react-dom/client.js', '/w/node_modules/scheduler/cjs/x.js', '/w/src/app.tsx']
    expect(unlistedPackages(ids, notices)).toEqual(['react-dom', 'scheduler'])
  })
  it('passes for the tracked notices and the packages the app imports', () => {
    const tracked = readFileSync(NOTICES_SOURCE, 'utf8')
    expect(unlistedPackages(['/w/node_modules/react/index.js', '/w/node_modules/react-dom/client.js', '/w/node_modules/scheduler/index.js', '/w/node_modules/@bufbuild/protobuf/dist/esm/index.js'], tracked)).toEqual([])
  })
})
