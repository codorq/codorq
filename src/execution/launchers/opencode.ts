import { spawn } from 'node:child_process'

export interface OpenCodeLaunchRequest {
  cwd: string
  prompt: string
  model?: string
  env?: Record<string, string>
  onStdout: (chunk: string) => void
  onStderr: (chunk: string) => void
  onExit: (result: { exitCode: number | null; signal: NodeJS.Signals | null }) => void
}

export function launchOpenCodeExec(request: OpenCodeLaunchRequest) {
  const args = ['run']
  if (request.model) {
    args.push('-m', request.model)
  }
  args.push(request.prompt)

  const child = spawn('opencode', args, {
    cwd: request.cwd,
    env: { ...process.env, ...(request.env ?? {}) },
    stdio: ['ignore', 'pipe', 'pipe']
  })

  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')

  child.stdout.on('data', (chunk) => request.onStdout(String(chunk)))
  child.stderr.on('data', (chunk) => request.onStderr(String(chunk)))
  child.on('exit', (exitCode, signal) => request.onExit({ exitCode, signal }))

  return child
}
