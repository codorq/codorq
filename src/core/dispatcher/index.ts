/**
 * Dispatcher core — barrel export.
 *
 * Re-exports types, weights, scoring, fence, selection, and the top-level
 * dispatch entry point. Consumers import from `src/core/dispatcher/index.js`.
 */

export * from './types.js'
export * from './weights.js'
export * from './scoring.js'
export * from './fence.js'
export * from './select.js'
export * from './dispatch.js'
