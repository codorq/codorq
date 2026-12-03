const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bsk-[A-Za-z0-9]{16,}\b/g, replacement: '[REDACTED_OPENAI_KEY]' },
  { pattern: /\bghp_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: '[REDACTED_SLACK_TOKEN]' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED_AWS_KEY]' },
  { pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/gi, replacement: 'Bearer [REDACTED_TOKEN]' },
  { pattern: /(\\["'])(api[_-]?key|token|access[_-]?token|client[_-]?secret|password|passwd|secret)\1(\s*[:=]\s*)(\\["'])([^\\]+?)\4/gi, replacement: '$1$2$1$3$4[REDACTED]$4' },
  { pattern: /\b(api[_-]?key|token|access[_-]?token|client[_-]?secret|password|passwd|secret)\b(\s*[:=]\s*)(\\["'])([^\\]+?)\3/gi, replacement: '$1$2$3[REDACTED]$3' },
  { pattern: /(\\["'])(api[_-]?key|token|access[_-]?token|client[_-]?secret|password|passwd|secret)\1(\s*[:=]\s*)[^\s,'"}\\]+/gi, replacement: '$1$2$1$3[REDACTED]' },
  { pattern: /(["'])(api[_-]?key|token|access[_-]?token|client[_-]?secret|password|passwd|secret)\1(\s*[:=]\s*)(["'])([^"']+)\4/gi, replacement: '$1$2$1$3$4[REDACTED]$4' },
  { pattern: /(["'])(api[_-]?key|token|access[_-]?token|client[_-]?secret|password|passwd|secret)\1(\s*[:=]\s*)[^\s,'"}]+/gi, replacement: '$1$2$1$3[REDACTED]' },
  { pattern: /\b(api[_-]?key|token|access[_-]?token|client[_-]?secret|password|passwd|secret)\b(\s*[:=]\s*)(["'])([^"']+)\3/gi, replacement: '$1$2$3[REDACTED]$3' },
  { pattern: /\b(api[_-]?key|token|access[_-]?token|client[_-]?secret|password|passwd|secret)\b(\s*[:=]\s*)[^\s,'"}]+/gi, replacement: '$1$2[REDACTED]' }
]

export function redactSensitiveText(input: string): string {
  let out = input
  for (const rule of SECRET_PATTERNS) {
    out = out.replace(rule.pattern, rule.replacement)
  }
  return out
}
