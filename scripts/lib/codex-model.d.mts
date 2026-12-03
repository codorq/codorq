export function canonicalizeCodexModel(value: unknown): string | null

export function resolveCodexModel(input?: {
  sessionId?: string | null
  payloadModel?: string | null
  envModel?: string | null
  codexHome?: string
}): string | null

export function readCodexRolloutModel(sessionId?: string | null, codexHome?: string): string | null

export function findCodexRolloutPath(sessionId?: string | null, codexHome?: string): string | null

export function resolveCodexProfile(input?: {
  sessionId?: string | null
  payloadModel?: string | null
  payloadEffort?: string | null
  envModel?: string | null
  codexHome?: string
}): { model: string | null; effortLevel: string | null }

export function readCodexFooterProfile(text: unknown): { model: string; effortLevel: string } | null
