import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'

let serial = 0

// Import the real module with fresh state per test. Only its direct imports
// are replaced, so pure helpers (parsers, clocks, etc.) still run normally.
export async function importWithStubs(absoluteUrl, stubs) {
  const target = new URL(absoluteUrl)
  const key = 'hydrogen-test-' + ++serial
  target.searchParams.set('test', key)
  globalThis[key] = stubs
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL !== target.href || !Object.hasOwn(stubs, specifier)) {
        return nextResolve(specifier, context)
      }
      const ref = 'globalThis[' + JSON.stringify(key) + '][' + JSON.stringify(specifier) + ']'
      const source = Object.keys(stubs[specifier]).map((name) => name === 'default'
        ? 'export default ' + ref + '.default'
        : 'export const ' + name + ' = ' + ref + '.' + name
      ).join('\n')
      return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
    },
    load(url, context, nextLoad) {
      if (url !== target.href) return nextLoad(url, context)
      let source = readFileSync(target, 'utf8')
      if (target.pathname.endsWith('.vue')) {
        source = source.match(/<script setup[^>]*>([\s\S]*?)<\/script>/)?.[1]
        if (!source) throw new Error('Missing script setup in ' + target.pathname)
      }
      return { format: 'module', source, shortCircuit: true }
    },
  })
  try {
    return await import(target.href)
  } finally {
    hooks.deregister()
    delete globalThis[key]
  }
}
