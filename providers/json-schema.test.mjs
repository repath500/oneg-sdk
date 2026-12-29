import test from 'node:test'
import assert from 'node:assert/strict'
import { assertSchema, validateSchema } from './json-schema.mjs'

test('assertSchema rejects zero-input reference cycles while allowing recursive trees', () => {
  const cyclicSchemas = [
    { $ref: '#' },
    { anyOf: [{ $ref: '#' }, { $ref: '#' }, { $ref: '#' }, { $ref: '#' }] },
    { anyOf: [{ allOf: [{ $ref: '#' }] }, { allOf: [{ $ref: '#' }] }] },
    { oneOf: [{ $ref: '#' }, { type: 'string' }] },
    { allOf: [{ $ref: '#' }] },
    { not: { $ref: '#' } },
    {
      $defs: {
        a: { $ref: '#/$defs/b' },
        b: { allOf: [{ $ref: '#/$defs/a' }] }
      },
      $ref: '#/$defs/a'
    },
    {
      $defs: { loop: { not: { $ref: '#/$defs/loop' } } },
      type: 'string'
    }
  ]
  for (const schema of cyclicSchemas) {
    assert.throws(() => assertSchema(schema), { name: 'TypeError', message: /cycle/ }, JSON.stringify(schema))
  }

  // Recursive schemas that consume input via properties, items or additionalProperties stay valid.
  const treeSchema = {
    type: 'object',
    properties: {
      name: { type: 'string' },
      children: { type: 'array', items: { $ref: '#' } },
      next: { anyOf: [{ type: 'null' }, { $ref: '#' }] }
    },
    required: ['name'],
    additionalProperties: false
  }
  assert.doesNotThrow(() => assertSchema(treeSchema))
  assert.deepEqual(
    validateSchema(treeSchema, {
      name: 'root',
      children: [{ name: 'leaf', children: [], next: null }],
      next: { name: 'sibling' }
    }),
    { valid: true, errors: [] }
  )
  assert.equal(
    validateSchema(treeSchema, { name: 'root', children: [{ name: 42 }] }).valid,
    false
  )

  const mapTreeSchema = {
    type: 'object',
    additionalProperties: { anyOf: [{ type: 'string' }, { $ref: '#' }] }
  }
  assert.doesNotThrow(() => assertSchema(mapTreeSchema))
  assert.equal(validateSchema(mapTreeSchema, { a: 'x', b: { c: 'y' } }).valid, true)
  assert.equal(validateSchema(mapTreeSchema, { a: { b: 123 } }).valid, false)
})

test('validateSchema enforces deterministic work limit across DAGs, uniqueItems, and combinators', () => {
  // A DAG with 4^13 paths, shallow enough for the depth limit, passes assertSchema.
  const defs = { d14: { type: 'null' } }
  for (let i = 1; i < 14; i++) defs[`d${i}`] = { anyOf: Array(4).fill({ $ref: `#/$defs/d${i + 1}` }) }

  const dagSchema = { $defs: defs, $ref: '#/$defs/d1' }
  assert.doesNotThrow(() => assertSchema(dagSchema))
  const start = performance.now()
  const dagRes = validateSchema(dagSchema, 1)
  assert.ok(performance.now() - start < 2000, 'DAG blowup should terminate quickly')
  assert.equal(dagRes.valid, false)
  assert.match(dagRes.errors[0], /work limit/)

  // `not`, `oneOf`, and `anyOf` must never turn a work limit exceedance into a pass.
  for (const wrapped of [
    { $defs: defs, not: { $ref: '#/$defs/d1' } },
    { $defs: defs, oneOf: [{ type: 'number' }, { $ref: '#/$defs/d1' }] },
    { $defs: defs, anyOf: [{ $ref: '#/$defs/d1' }, { type: 'number' }] }
  ]) {
    assert.doesNotThrow(() => assertSchema(wrapped))
    const res = validateSchema(wrapped, 1)
    assert.equal(res.valid, false, `wrapped schema must fail on work limit: ${JSON.stringify(Object.keys(wrapped))}`)
    assert.match(res.errors[0], /work limit/)
  }

  // uniqueItems counts toward the work limit and cannot be flipped by `not`.
  const uniqueSchema = { type: 'array', uniqueItems: true }
  assert.doesNotThrow(() => assertSchema(uniqueSchema))
  assert.equal(validateSchema(uniqueSchema, Array.from({ length: 20 }, (_, i) => i)).valid, true)
  assert.equal(validateSchema(uniqueSchema, [1, 2, 1]).valid, false)

  const bigUnique = Array.from({ length: 100_001 }, (_, i) => i)
  const bigRes = validateSchema(uniqueSchema, bigUnique)
  assert.equal(bigRes.valid, false)
  assert.match(bigRes.errors[0], /work limit/)

  const notUnique = { not: { type: 'array', uniqueItems: true } }
  assert.doesNotThrow(() => assertSchema(notUnique))
  const notUniqueRes = validateSchema(notUnique, bigUnique)
  assert.equal(notUniqueRes.valid, false)
  assert.match(notUniqueRes.errors[0], /work limit/)

  // Defense in depth: even calling validateSchema directly on a cyclic schema terminates fast.
  const directCycle = { anyOf: [{ $ref: '#' }, { $ref: '#' }, { $ref: '#' }, { $ref: '#' }] }
  const t0 = performance.now()
  const directRes = validateSchema(directCycle, 1)
  assert.ok(performance.now() - t0 < 2000)
  assert.equal(directRes.valid, false)
  assert.match(directRes.errors[0], /work limit|nested too deeply/)
})

test('a pattern that backtracks forever is stopped and never passes, and ordinary patterns work', () => {
  const slow = [
    ['^(a+)+$', 'a'.repeat(40) + '!'],
    ['^' + 'a?'.repeat(40) + 'b$', 'a'.repeat(40)],
    ['^(.*)(.*)(.*)(.*)(.*)b$', 'a'.repeat(3000)]
  ]
  for (const [pattern, text] of slow) {
    for (const schema of [{ pattern }, { not: { pattern } }, { anyOf: [{ pattern }, true] }]) {
      assert.doesNotThrow(() => assertSchema(schema))
      const start = performance.now()
      const result = validateSchema(schema, text)
      assert.ok(performance.now() - start < 2000, `${pattern} was not stopped`)
      assert.equal(result.valid, false)
      assert.match(result.errors[0], /time limit/)
    }
  }
  // All the strings of one result share one budget.
  const start = performance.now()
  assert.equal(validateSchema({ items: { pattern: '^(a+)+$' } }, Array(100).fill('a'.repeat(40) + '!')).valid, false)
  assert.ok(performance.now() - start < 2000)

  const ordinary = [
    ['^[a-z0-9]+(?:-[a-z0-9]+)*$', 'my-slug-123', 'BAD_SLUG'],
    ['^\\d+(\\.\\d+)*$', '1.20.3', '1..2'],
    ['^\\d{4}-\\d{2}-\\d{2}$', '2026-12-29', '26-12-29'],
    ['^[\\w.+-]+@[\\w-]+(\\.[\\w-]+)+$', 'a.b@example.com', 'a.b@example'],
    ['^(foo|foobar)+$', 'foobarfoo', 'foobaz']
  ]
  for (const [pattern, good, bad] of ordinary) {
    assert.doesNotThrow(() => assertSchema({ pattern }), `should allow ${pattern}`)
    assert.equal(validateSchema({ pattern }, good).valid, true, `${good} should match ${pattern}`)
    assert.equal(validateSchema({ pattern }, bad).valid, false, `${bad} should not match ${pattern}`)
  }
  assert.equal(validateSchema({ pattern: '^a+$' }, 'a'.repeat(100_000)).valid, true)
  assert.throws(() => assertSchema({ pattern: '(' }), TypeError)
  assert.throws(() => assertSchema({ pattern: 'a'.repeat(513) }), TypeError)
})

test('uniqueItems works on a long list and ignores the order of keys', () => {
  const list = Array.from({ length: 5000 }, (_, id) => ({ id, name: 'x' }))
  assert.equal(validateSchema({ uniqueItems: true }, list).valid, true)
  assert.equal(validateSchema({ uniqueItems: true }, [...list, { name: 'x', id: 7 }]).valid, false)
  assert.equal(validateSchema({ uniqueItems: true }, [1, '1', [1], null, 'null']).valid, true)
})

test('a value nested past the limit never passes through not', () => {
  const schema = { $defs: { list: { items: { $ref: '#/$defs/list' } } }, not: { $ref: '#/$defs/list' } }
  assertSchema(schema)
  let value = []
  for (let i = 0; i < 60; i++) value = [value]
  assert.equal(validateSchema(schema, value).valid, false)
})
