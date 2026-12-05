/**
 * For tests: the suite every store must pass, and stores that are slow, fail or count on purpose.
 * Needs vitest, so it is kept out of the main entry.
 */
export { storeConformance, type ConformanceOptions } from './conformance.js'
export { StoreFailure, countingStore, failingStore, slowStore, type Op, type StoreCalls } from './stores.js'
