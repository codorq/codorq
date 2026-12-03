#!/usr/bin/env node
// Lists every environment variable the runtime reads, with the file and line of the first read in
// each file. The runtime is src/ plus the scripts the release archive ships (hooks, launch helpers),
// so the inventory covers what an installed Codorq actually consults (task e2c1e0ef).
//
//   node scripts/env-inventory.mjs           Markdown table
//   node scripts/env-inventory.mjs --json    { name: ['file:line', ...] }

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { allowedEntries } from './lib/release-manifest.mjs'

const NAME = '([A-Z][A-Z0-9_]{2,})'
const ENV_OBJECT = '(?:process\\.env|[\\w$]*[eE]nv[\\w$]*)'
// A property or index read on an env-like object; an assignment target is a write, not a read.
const NOT_ASSIGNED = '(?!\\s*=(?!=))'
const JS_READS = [
  new RegExp(`(?<!delete\\s)\\b${ENV_OBJECT}\\??\\.${NAME}\\b${NOT_ASSIGNED}`, 'g'),
  new RegExp(`(?<!delete\\s)\\b${ENV_OBJECT}\\[\\s*['"]${NAME}['"]\\s*\\]${NOT_ASSIGNED}`, 'g')
]
// Reader helpers that take variable names: readStrictIntegerEnv('CODORQ_…', …), parseCsvEnv('A', 'B').
const ENV_HELPER_CALL = /\b\w*Env\w*\(([^)]*)\)/g
// Names held in a constant and read through process.env[CONSTANT], e.g. OPERATOR_ENV_KEYS.
const ENV_NAME_CONSTANT = /\bconst\s+[A-Z0-9_]*ENV[A-Z0-9_]*\s*=\s*(.+)$/
// A name built at run time, such as `CODORQ_${family}_AGENT_MODEL`, is listed with * for the variable part.
const TEMPLATE_NAME = /`CODORQ_\$\{.*?\}([A-Z0-9_]*)`/g
const QUOTED_NAME = /['"]([A-Z][A-Z0-9_]{2,})['"]/g
const SHELL_READ = /\$\{?(CODORQ_[A-Z0-9_]+)/g
const SOURCE_FILE = /\.(?:ts|mjs|js|cjs|sh)$/
const TEST_FILE = /\.test\.[cm]?[jt]s$/

export function runtimeSourceRoots() {
  return ['src', ...allowedEntries.filter((entry) => entry.startsWith('scripts/'))]
}

function listFiles(root, entry) {
  const path = join(root, entry)
  let stats
  try {
    stats = statSync(path)
  } catch {
    return []
  }
  if (stats.isFile()) return SOURCE_FILE.test(entry) && !TEST_FILE.test(entry) ? [entry] : []
  return readdirSync(path).sort().flatMap((child) => listFiles(root, join(entry, child)))
}

function namesOnLine(line, shell) {
  if (shell) return [...line.matchAll(SHELL_READ)].map((match) => match[1])
  const quoted = (text) => [...text.matchAll(QUOTED_NAME)].map((match) => match[1])
  const names = JS_READS.flatMap((pattern) => [...line.matchAll(pattern)].map((match) => match[1]))
  for (const call of line.matchAll(ENV_HELPER_CALL)) names.push(...quoted(call[1]))
  const constant = ENV_NAME_CONSTANT.exec(line)
  if (constant) names.push(...quoted(constant[1]))
  for (const template of line.matchAll(TEMPLATE_NAME)) names.push(`CODORQ_*${template[1]}`)
  return names
}

/** Map of variable name to the first `file:line` of each file that reads it, sorted by name. */
export function collectEnvInventory(root = process.cwd()) {
  const reads = new Map()
  for (const file of runtimeSourceRoots().flatMap((entry) => listFiles(root, entry))) {
    const shell = file.endsWith('.sh')
    readFileSync(join(root, file), 'utf8').split('\n').forEach((line, index) => {
      for (const name of namesOnLine(line, shell)) {
        const anchors = reads.get(name) ?? new Map()
        if (!anchors.has(file)) anchors.set(file, `${relative(root, join(root, file))}:${index + 1}`)
        reads.set(name, anchors)
      }
    })
  }
  return new Map([...reads.keys()].sort().map((name) => [name, [...reads.get(name).values()]]))
}

function markdown(inventory) {
  const rows = [...inventory].map(([name, anchors]) => `| \`${name}\` | ${anchors.map((anchor) => `\`${anchor}\``).join(', ')} |`)
  return ['| Variable | Read at |', '| --- | --- |', ...rows].join('\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const inventory = collectEnvInventory(root)
  process.stdout.write(process.argv.includes('--json')
    ? `${JSON.stringify(Object.fromEntries(inventory), null, 2)}\n`
    : `${markdown(inventory)}\n`)
}
