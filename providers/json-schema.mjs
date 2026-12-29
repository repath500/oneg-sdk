// The part of JSON Schema (2020-12) that structured results use. A schema with any
// other keyword that restricts a value is refused up front, so a value that passes
// here really has passed everything the schema says.

import { createContext, Script } from 'node:vm'

const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
/** Say something about a value without restricting it. */
const ANNOTATIONS = new Set([
  '$schema', '$id', '$comment', '$defs', 'definitions', 'title', 'description', 'default', 'examples',
  'deprecated', 'readOnly', 'writeOnly', 'format'
])
const MAX_DEPTH = 32
const MAX_ERRORS = 8
const MAX_SCHEMA_BYTES = 64 * 1024
const MAX_WORK = 100_000
const MAX_PATTERN_LENGTH = 512
/** For all the patterns of one validateSchema() call together. */
const MAX_PATTERN_MS = 250

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isCount = value => Number.isSafeInteger(value) && value >= 0
const isNumber = value => typeof value === 'number' && Number.isFinite(value)

/** How each keyword must look. A nested schema is checked by the caller. */
const KEYWORDS = {
  type: value => [value].flat().length > 0 && [value].flat().every(type => TYPES.has(type)),
  enum: value => Array.isArray(value) && value.length > 0,
  const: () => true,
  $ref: value => typeof value === 'string',
  properties: isObject,
  required: value => Array.isArray(value) && value.every(key => typeof key === 'string'),
  additionalProperties: value => typeof value === 'boolean' || isObject(value),
  minProperties: isCount, maxProperties: isCount,
  items: value => typeof value === 'boolean' || isObject(value),
  minItems: isCount, maxItems: isCount,
  uniqueItems: value => typeof value === 'boolean',
  minLength: isCount, maxLength: isCount,
  pattern: value => typeof value === 'string' && isPattern(value),
  minimum: isNumber, maximum: isNumber, exclusiveMinimum: isNumber, exclusiveMaximum: isNumber,
  multipleOf: value => isNumber(value) && value > 0,
  anyOf: isList, oneOf: isList, allOf: isList,
  not: value => typeof value === 'boolean' || isObject(value)
}

function isList(value) {
  return Array.isArray(value) && value.length > 0
}

function isPattern(pattern) {
  if (pattern.length > MAX_PATTERN_LENGTH) return false
  try { return Boolean(new RegExp(pattern, 'u')) } catch { return false }
}

/** A check that gave up. It must never read as "does not match", which `not` would turn into a pass. */
class LimitReached extends Error {}

// Whether a pattern backtracks badly cannot be told from its text, so the match runs
// where V8 can stop it. The script is fixed; the pattern and the text are only data.
const MATCH = new Script('new RegExp(pattern, "u").test(text)')
let matchContext

function matches(pattern, text, timeout) {
  matchContext ??= createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })
  Object.assign(matchContext, { pattern, text })
  try {
    return MATCH.runInContext(matchContext, { timeout })
  } catch {
    throw new LimitReached('result exceeded the time limit for pattern matching')
  } finally {
    Object.assign(matchContext, { pattern: '', text: '' })
  }
}

function resolve(root, ref) {
  if (ref === '#') return root
  if (!ref.startsWith('#/')) return
  let found = root
  for (const part of ref.slice(2).split('/')) {
    const key = decodeURIComponent(part).replaceAll('~1', '/').replaceAll('~0', '~')
    if (!isObject(found) && !Array.isArray(found) || !Object.hasOwn(found, key)) return
    found = found[key]
  }
  return found
}

function children(schema) {
  return [
    ...Object.entries(schema.properties ?? {}).map(([key, value]) => [`properties/${key}`, value]),
    ...['$defs', 'definitions'].flatMap(name => Object.entries(schema[name] ?? {}).map(([key, value]) => [`${name}/${key}`, value])),
    ...['additionalProperties', 'items', 'not'].filter(key => schema[key] !== undefined).map(key => [key, schema[key]]),
    ...['anyOf', 'oneOf', 'allOf'].flatMap(name => (schema[name] ?? []).map((value, i) => [`${name}/${i}`, value]))
  ]
}

/**
 * Throws a TypeError unless validateSchema() can enforce all of `schema`.
 *
 * @param {unknown} schema
 */
export function assertSchema(schema) {
  if (!isObject(schema)) throw new TypeError('schema must be a JSON Schema object')
  let text
  try { text = JSON.stringify(schema) } catch {}
  if (!text || Buffer.byteLength(text) > MAX_SCHEMA_BYTES) throw new TypeError('schema must be JSON of at most 64 KiB')
  const schemaNodes = new Set()
  const refs = []
  const visit = (node, where, depth) => {
    if (typeof node === 'boolean') return
    if (!isObject(node) || depth > MAX_DEPTH) throw new TypeError(`schema is invalid at ${where}`)
    schemaNodes.add(node)
    for (const [key, value] of Object.entries(node)) {
      if (ANNOTATIONS.has(key)) continue
      if (!Object.hasOwn(KEYWORDS, key)) throw new TypeError(`schema uses unsupported keyword '${key}' at ${where}`)
      if (!KEYWORDS[key](value)) throw new TypeError(`schema has an invalid '${key}' at ${where}`)
      if (key === '$ref') {
        const target = resolve(schema, value)
        if (target === undefined) {
          throw new TypeError(`schema has a $ref at ${where} that does not point into the schema`)
        }
        refs.push([target, where])
      }
    }
    for (const [key, child] of children(node)) visit(child, `${where}/${key}`, depth + 1)
  }
  visit(schema, '#', 0)
  for (const [target, where] of refs) {
    if (typeof target !== 'boolean' && !schemaNodes.has(target)) {
      throw new TypeError(`schema has a $ref at ${where} that does not point to a schema`)
    }
  }
  // Reject reference cycles that consume no input ($ref, anyOf, oneOf, allOf, not).
  // Cycles through properties, items and additionalProperties consume input and stay allowed.
  const state = new Map() // 1 = visiting, 2 = done
  const checkCycle = node => {
    if (!isObject(node)) return
    const current = state.get(node)
    if (current === 2) return
    if (current === 1) throw new TypeError('schema contains a reference cycle that consumes no input')
    state.set(node, 1)
    if (node.$ref !== undefined) checkCycle(resolve(schema, node.$ref))
    for (const key of ['anyOf', 'oneOf', 'allOf']) {
      for (const child of node[key] ?? []) checkCycle(child)
    }
    if (node.not !== undefined) checkCycle(node.not)
    state.set(node, 2)
  }
  for (const node of schemaNodes) checkCycle(node)
}

const typeOf = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
const hasType = (value, type) => type === 'integer' ? Number.isInteger(value) : typeOf(value) === type

/** One text per JSON value, whatever the order of the keys. */
function canonical(value, step) {
  step()
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => canonical(item, step)).join()}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key], step)}`).join()}}`
}

/** Same JSON value, whatever the order of the keys. */
function same(a, b, step) {
  step()
  if (a === b) return true
  if (typeOf(a) !== typeOf(b) || a === null || typeof a !== 'object') return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && same(a[key], b[key], step))
}

/**
 * Checks a JSON value. The schema must have passed assertSchema().
 *
 * @param {Record<string, any>} root
 * @param {unknown} value
 * @returns {{ valid: boolean, errors: string[] }} at most eight errors, each naming its path
 */
export function validateSchema(root, value) {
  let work = 0
  let patternMs = MAX_PATTERN_MS
  const step = (cost = 1) => {
    work += cost
    if (work > MAX_WORK) throw new LimitReached('result exceeded validation work limit')
  }
  const test = (pattern, text) => {
    if (patternMs <= 0) throw new LimitReached('result exceeded the time limit for pattern matching')
    const start = performance.now()
    try { return matches(pattern, text, Math.ceil(patternMs)) } finally { patternMs -= performance.now() - start }
  }
  const refs = new Map()
  const target = ref => {
    if (!refs.has(ref)) refs.set(ref, resolve(root, ref))
    return refs.get(ref)
  }
  const oneLine = json => JSON.stringify(json).slice(0, 200)
  const check = (schema, value, path, depth) => {
    step()
    if (schema === true) return []
    if (schema === false) return [`${path} is not allowed`]
    if (depth > MAX_DEPTH) throw new LimitReached(`${path} is nested too deeply`)
    const errors = []
    const expect = (ok, message) => { if (!ok) errors.push(`${path} ${message}`) }
    const inner = (schema, value, path) => errors.push(...check(schema, value, path, depth + 1))
    const { type } = schema
    if (schema.$ref !== undefined) inner(target(schema.$ref), value, path)
    if (type !== undefined && ![type].flat().some(name => hasType(value, name))) {
      return [`${path} must be ${[type].flat().join(' or ')}, not ${typeOf(value)}`]
    }
    if (schema.enum && !schema.enum.some(option => same(option, value, step))) {
      step(schema.enum.length)
      expect(false, `must be one of ${oneLine(schema.enum)}`)
    }
    if (Object.hasOwn(schema, 'const') && !same(schema.const, value, step)) {
      step(100)
      expect(false, `must be ${oneLine(schema.const)}`)
    }

    if (typeof value === 'string') {
      const { minLength, maxLength, pattern } = schema
      if (minLength !== undefined || maxLength !== undefined) {
        step(Math.floor(value.length / 64))
        const length = [...value].length
        if (minLength !== undefined) expect(length >= minLength, `must have at least ${minLength} characters`)
        if (maxLength !== undefined) expect(length <= maxLength, `must have at most ${maxLength} characters`)
      }
      if (pattern !== undefined) expect(test(pattern, value), `must match ${pattern}`)
    } else if (typeof value === 'number') {
      const { minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf } = schema
      if (minimum !== undefined) expect(value >= minimum, `must be at least ${minimum}`)
      if (maximum !== undefined) expect(value <= maximum, `must be at most ${maximum}`)
      if (exclusiveMinimum !== undefined) expect(value > exclusiveMinimum, `must be above ${exclusiveMinimum}`)
      if (exclusiveMaximum !== undefined) expect(value < exclusiveMaximum, `must be below ${exclusiveMaximum}`)
      if (multipleOf !== undefined) {
        const steps = value / multipleOf
        expect(Math.abs(steps - Math.round(steps)) < 1e-9 * Math.max(1, Math.abs(steps)), `must be a multiple of ${multipleOf}`)
      }
    } else if (Array.isArray(value)) {
      const { minItems = 0, maxItems = Infinity, uniqueItems, items } = schema
      expect(value.length >= minItems, `must have at least ${minItems} items`)
      expect(value.length <= maxItems, `must have at most ${maxItems} items`)
      if (uniqueItems) {
        const seen = new Set()
        const duplicate = value.some(item => seen.size === seen.add(canonical(item, step)).size)
        expect(!duplicate, 'must not repeat an item')
      }
      if (items !== undefined) {
        for (let i = 0; i < value.length && errors.length < MAX_ERRORS; i++) inner(items, value[i], `${path}[${i}]`)
      }
    } else if (isObject(value)) {
      const { properties = {}, required = [], additionalProperties = true, minProperties = 0, maxProperties = Infinity } = schema
      const keys = Object.keys(value)
      step(Math.floor(keys.length / 8))
      for (const key of required) { step(); expect(Object.hasOwn(value, key), `is missing '${key}'`) }
      expect(keys.length >= minProperties, `must have at least ${minProperties} properties`)
      expect(keys.length <= maxProperties, `must have at most ${maxProperties} properties`)
      for (const key of keys) {
        if (errors.length >= MAX_ERRORS) break
        if (Object.hasOwn(properties, key)) inner(properties[key], value[key], `${path}.${key}`)
        else if (additionalProperties === false) { step(); errors.push(`${path} has an unexpected property '${key.slice(0, 64)}'`) }
        else inner(additionalProperties, value[key], `${path}.${key}`)
      }
    }

    const accepts = option => check(option, value, path, depth + 1).length === 0
    for (const option of schema.allOf ?? []) inner(option, value, path)
    if (schema.anyOf) expect(schema.anyOf.some(accepts), 'must match one of the allowed shapes')
    if (schema.oneOf) expect(schema.oneOf.filter(accepts).length === 1, 'must match exactly one of the allowed shapes')
    if (schema.not !== undefined) expect(!accepts(schema.not), 'has a shape that is not allowed')
    return errors
  }
  try {
    const errors = check(root, value, 'result', 0).slice(0, MAX_ERRORS)
    return { valid: errors.length === 0, errors }
  } catch (err) {
    if (err instanceof LimitReached) return { valid: false, errors: [err.message] }
    throw err
  }
}
