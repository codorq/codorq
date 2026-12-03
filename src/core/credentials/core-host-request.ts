import { z } from 'zod'

// Literal existing provisioner request contract, extracted without widening.
export const coreHostRequestSchema = z.object({
  operation: z.enum(['initialize', 'revoke-installation', 'recover-installation']),
  installationId: z.string().min(1).max(200),
  capability: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
}).strict()
export type CoreHostRequest = z.infer<typeof coreHostRequestSchema>
