// The one Node API the build plugins use (notices.ts). The build tooling has
// no @types/node; with it installed, this merges into its declaration.
declare module 'node:fs' {
  export function readFileSync(path: string | URL, encoding: 'utf8'): string
}
