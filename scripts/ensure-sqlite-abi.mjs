#!/usr/bin/env node
import { checkNativeSqliteAbi } from './lib/node-version-policy.mjs'

const result = await checkNativeSqliteAbi()

// Only block on a detected ABI mismatch. Unrelated load failures are left for the
// downstream command to surface, so this guard never hides other errors.
if (!result.ok && result.abiMismatch) {
  console.error(result.message)
  process.exit(1)
}
