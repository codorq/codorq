import { z } from 'zod'

export const DeliveryPhaseStatusSchema = z.enum(['pending', 'active', 'released', 'done'])
export type DeliveryPhaseStatus = z.infer<typeof DeliveryPhaseStatusSchema>

export const DeliveryPhaseSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: DeliveryPhaseStatusSchema,
  childTaskIds: z.array(z.string()).optional(),
  note: z.string().optional()
})
export type DeliveryPhase = z.infer<typeof DeliveryPhaseSchema>

export const DeliveryOperatorNoteSchema = z.object({
  at: z.string(),
  author: z.string(),
  note: z.string()
})
export type DeliveryOperatorNote = z.infer<typeof DeliveryOperatorNoteSchema>

export const DeliveryHealthSnapshotSchema = z.object({
  childrenTotal: z.number().int().min(0),
  childrenDone: z.number().int().min(0),
  childrenBlocked: z.number().int().min(0),
  childrenChangesRequired: z.number().int().min(0),
  lastActivityAt: z.string(),
  momentum: z.enum(['moving', 'stalled', 'blocked']),
  criticalPath: z.array(z.string()).optional(),
  parallelizableNow: z.array(z.string()).optional()
})
export type DeliveryHealthSnapshot = z.infer<typeof DeliveryHealthSnapshotSchema>

export const DeliveryMetadataSchema = z.object({
  strategicContext: z.string().optional(),
  phases: z.array(DeliveryPhaseSchema).optional(),
  operatorNotes: z.array(DeliveryOperatorNoteSchema).optional(),
  healthSnapshot: DeliveryHealthSnapshotSchema.optional()
})
export type DeliveryMetadata = z.infer<typeof DeliveryMetadataSchema>
