// Compatibility exports: all Settings labels, categories, routes and help live in the registry.
import { SETTINGS_PAGES, settingsPage, settingsHash } from '../shared/destinationRegistry.js'
export type { AdminSectionId } from '../shared/destinationRegistry.js'
export const ADMIN_SECTIONS = SETTINGS_PAGES
export const adminSectionHash = settingsHash
export const adminSectionFromRoute = (route?: string) => settingsPage(route).id
// Legacy callers delegate to the canonical trail rather than defining a second breadcrumb model.
import { activeNavTrailItems, navigationGroups, type NavTrailItem } from '../shared/navigation.js'
export function withAdminSectionCrumb(_items: NavTrailItem[], route?: string): NavTrailItem[] {
  return activeNavTrailItems(navigationGroups('admin', route || '', ''))
}
