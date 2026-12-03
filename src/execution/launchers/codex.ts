import { spawn } from 'node:child_process'
import { codexIdentityConfigArgs, codexPostgresSslConfigArgs } from '../../terminal/command-builder.js'

export interface CodexLaunchRequest {
  cwd: string
  prompt: string
  model?: string
  profile?: string
  env?: Record<string, string>
  onStdout: (chunk: string) => void
  onStderr: (chunk: string) => void
  onExit: (result: { exitCode: number | null; signal: NodeJS.Signals | null }) => void
}

export function launchCodexExec(request: CodexLaunchRequest) {
  const env = { ...process.env, ...(request.env ?? {}) }
  const args = ['exec', '-C', request.cwd]
  args.push(...codexIdentityConfigArgs(request.env ?? {}))
  args.push(...codexPostgresSslConfigArgs(env))
  if (request.model) {
    args.push('-m', request.model)
  }
  if (request.profile) {
    args.push('-p', request.profile)
  }
  args.push(request.prompt)

  const child = spawn('codex', args, {
    cwd: request.cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })

  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')

  child.stdout.on('data', (chunk) => request.onStdout(String(chunk)))
  child.stderr.on('data', (chunk) => request.onStderr(String(chunk)))
  child.on('exit', (exitCode, signal) => request.onExit({ exitCode, signal }))

  return child
}
