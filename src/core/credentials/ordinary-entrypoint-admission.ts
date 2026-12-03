import { admissionSetup, type ProcessAdmission } from './process-admission.js'

// Shared prologue only. Host I/O and reader/parity policy remain caller ports.
export async function beginOrdinaryAdmission(input: {
  dataDir: string
  engine: string
  acquire: (guard: () => void | Promise<void>) => Promise<ProcessAdmission>
  guard: () => void | Promise<void>
}) {
  const admission = await input.acquire(input.guard)
  const setup = admissionSetup(admission, input.dataDir, input.engine)
  await setup.add(input.engine === 'postgres' ? admission.retain() : async () => {})
  return { admission, setup }
}
