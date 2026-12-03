export type GlobalFamilyAvailabilityRow = {
  family: string
  enabled: boolean
  configured: 'enabled' | 'disabled'
  reason?: string
  updatedAt?: string
  updatedBy?: string
}

export type FamilyAvailabilityRow = {
  family: string
  configured: 'inherit' | 'enabled' | 'disabled'
  effective: 'enabled' | 'disabled'
  source: 'default' | 'workspace' | 'global'
  reason?: string
  until?: string
  untilEnforced?: boolean
  updatedAt?: string
  updatedBy?: string
}

export type FamilyAvailabilityView = {
  ok: boolean
  workspaceId: string
  families: FamilyAvailabilityRow[]
  globalFamilies?: GlobalFamilyAvailabilityRow[]
  global?: Record<string, { family: string; enabled: boolean; reason?: string; updatedAt?: string; updatedBy?: string }>
  globalScopeSupported: boolean
  appliesTo: string
}
