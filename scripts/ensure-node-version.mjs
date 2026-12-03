#!/usr/bin/env node
import { checkNodeVersionPolicy } from './lib/node-version-policy.mjs'

const result = checkNodeVersionPolicy({
  actualVersion: process.env.CODORQ_NODE_VERSION_OVERRIDE ?? process.version,
  actualModules: process.env.CODORQ_NODE_MODULE_VERSION_OVERRIDE ?? process.versions.modules
})

if (!result.ok) {
  console.error(result.message)
  process.exit(1)
}
