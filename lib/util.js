/**
 * Small runtime helpers shared by the provider modules.
 *
 * @module dsh-claude-native/util
 */

/**
 * Create a promise together with its resolve/reject functions.
 *
 * Kept local instead of using `Promise.withResolvers()` so the plugin keeps
 * working on the Node 18.14+ range declared in package.json.
 *
 * @template T
 * @returns {{promise: Promise<T>, resolve: (value: T | PromiseLike<T>) => void, reject: (reason?: unknown) => void}}
 */
export function withResolvers() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
