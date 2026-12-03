// Preserve lazy accessors without evaluating them while narrowing request ports.
// Override objects at call sites contain data/function members only, never getters.
export function overlayDependencies<T extends object>(base: T, overrides: Partial<T>): T {
  const result = Object.create(Object.getPrototypeOf(base)) as T
  Object.defineProperties(result, Object.getOwnPropertyDescriptors(base))
  Object.defineProperties(result, Object.getOwnPropertyDescriptors(overrides))
  return result
}
