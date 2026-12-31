import { readFileSync } from 'node:fs'

export interface PackageManifest {
  version?: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

/** A `package.json`, or null when it cannot be read or parsed. */
export function readManifest(pkgJsonPath: string): PackageManifest | null {
  try {
    return JSON.parse(readFileSync(pkgJsonPath, 'utf-8')) as PackageManifest
  } catch {
    return null
  }
}
