import { spawn } from 'node:child_process'

export interface AntigravityLaunchRequest {
  cwd: string
  prompt: string
  model?: string
  env?: Record<string, string>
  onStdout: (chunk: string) => void
  onStderr: (chunk: string) => void
  onExit: (result: { exitCode: number | null; signal: NodeJS.Signals | null }) => void
}

export function launchAntigravityExec(request: AntigravityLaunchRequest) {
  const args = ['--prompt', request.prompt, '--output-format', 'stream-json']
  if (request.model) {
    args.push('--model', request.model)
  }

  const child = spawn('agy', args, {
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
