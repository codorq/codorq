// Test fixtures build config/option objects with only the fields the case under test cares about,
// including partially-filled nested blocks (`semantic`, `scheduler`, `db`). The runtime types
// declare those as required and complete, so a fixture literal never satisfies them.
//
// `PartialShape<T>` describes exactly that: every top-level field optional, and object-valued
// fields allowed to be partial too. Unknown extra keys are tolerated because several fixtures
// still carry historical config keys the runtime no longer reads. Fixtures keep the shape they
// have always had; filling the missing fields in would change what the runtime sees.
export type PartialShape<T> = {
  [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : Partial<T[K]>) : T[K]
} & Record<string, unknown>

// Boundary cast for a fixture record that stands in for a full runtime record. The fields the
// fixture does declare are still checked against T; only completeness is relaxed.
export const partialRecord = <T>(value: PartialShape<T>): T => value as T
