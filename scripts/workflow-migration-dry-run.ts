#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import { buildWorkflowMigrationDryRun, WorkflowMigrationSnapshotSchema } from '../src/tasks/workflow-migration-dry-run.js'

const snapshotPath = process.argv[2]
if (!snapshotPath || process.argv.length > 3) {
  process.stderr.write('Usage: node --import tsx scripts/workflow-migration-dry-run.ts <snapshot.json>\n')
  process.exitCode = 2
} else {
  try {
    const contents = await readFile(resolve(snapshotPath), 'utf8')
    const snapshot = WorkflowMigrationSnapshotSchema.parse(JSON.parse(contents))
    process.stdout.write(`${JSON.stringify(buildWorkflowMigrationDryRun(snapshot), null, 2)}\n`)
  } catch (error) {
    process.stderr.write(`workflow migration dry-run refused: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
