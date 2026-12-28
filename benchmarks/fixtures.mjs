// Small synthetic repairs. The check is never shown to an agent. Each one runs
// in a sandbox from the directory that holds the edited files.
const check = body => ({ cmd: 'node', args: ['--input-type=module', '-e', `import assert from 'node:assert/strict'\n${body}`] })

export const fixtures = [{
  id: 'csv', writable: ['csv.mjs'],
  task: 'parseLine in csv.mjs breaks on quoted fields. Fields in double quotes may contain commas, and "" inside a quoted field means one literal quote. Unquoted behavior and empty cells must stay the same. Fix csv.mjs only.',
  files: {
    'README.md': 'parseLine(line) returns the cells of one CSV line as an array of strings.\n',
    'csv.mjs': `// Parse one CSV line into its cells.
export function parseLine(line) {
  return line.split(',').map(cell => cell.replace(/^"|"$/g, ''))
}

export function parse(text) {
  return text.split('\\n').filter(line => line !== '').map(parseLine)
}
`
  },
  recipe: check(`const { parse, parseLine } = await import('./csv.mjs')
assert.deepEqual(parseLine('a,b,,d'), ['a', 'b', '', 'd'])
assert.deepEqual(parseLine('"a,b",c'), ['a,b', 'c'])
assert.deepEqual(parseLine('"say ""hi""",x'), ['say "hi"', 'x'])
assert.deepEqual(parseLine('"",a,""'), ['', 'a', ''])
assert.deepEqual(parseLine('""""'), ['"'])
assert.deepEqual(parse('a,b\\n"1,2",3\\n'), [['a', 'b'], ['1,2', '3']])`)
}, {
  id: 'pages', writable: ['paginate.mjs'],
  task: 'paginate in paginate.mjs returns wrong totals and cursors. Follow the contract in README.md exactly, including partial, empty and exactly full last pages. Fix paginate.mjs only.',
  files: {
    'README.md': `# paginate(items, { page, size })

Pages start at 1. Returns { items, page, pages, next }.

- pages is the number of pages needed for all items. An empty list has 0 pages.
- next is the next page number, or null when there is no later page with items.
- A page past the end returns no items and next null.
- page or size below 1, or not an integer, throws a RangeError.
`,
    'paginate.mjs': `export function paginate(items, { page = 1, size = 10 } = {}) {
  const start = page * size
  const pages = Math.floor(items.length / size) + 1
  return {
    items: items.slice(start, start + size),
    page,
    pages,
    next: page + 1
  }
}
`
  },
  recipe: check(`const { paginate } = await import('./paginate.mjs')
const five = [1, 2, 3, 4, 5]
assert.deepEqual(paginate(five, { page: 1, size: 2 }), { items: [1, 2], page: 1, pages: 3, next: 2 })
assert.deepEqual(paginate(five, { page: 3, size: 2 }), { items: [5], page: 3, pages: 3, next: null })
assert.deepEqual(paginate([1, 2, 3, 4], { page: 2, size: 2 }), { items: [3, 4], page: 2, pages: 2, next: null })
assert.deepEqual(paginate([], { page: 1, size: 2 }), { items: [], page: 1, pages: 0, next: null })
assert.deepEqual(paginate(five, { page: 9, size: 2 }), { items: [], page: 9, pages: 3, next: null })
for (const bad of [{ page: 0, size: 2 }, { page: 1, size: 0 }, { page: 1.5, size: 2 }]) assert.throws(() => paginate(five, bad), RangeError)
assert.equal(paginate(five).items.length, 5)`)
}, {
  id: 'index', writable: ['store.mjs'],
  task: 'Search returns stale results after a document is renamed, overwritten or removed. Read store.mjs, search.mjs and README.md, then fix the bug in store.mjs only.',
  files: {
    'README.md': 'The store keeps documents and a word index. search(store, word) returns the sorted names of the documents that currently contain the word.\n',
    'search.mjs': `export function search(store, word) {
  return [...(store.index.get(word.toLowerCase()) ?? [])].sort()
}
`,
    'store.mjs': `const words = text => new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? [])

export function createStore() {
  return { docs: new Map(), index: new Map() }
}

export function put(store, name, text) {
  store.docs.set(name, text)
  for (const word of words(text)) {
    if (!store.index.has(word)) store.index.set(word, new Set())
    store.index.get(word).add(name)
  }
}

export function rename(store, from, to) {
  if (!store.docs.has(from)) throw new Error('Unknown document')
  const text = store.docs.get(from)
  store.docs.delete(from)
  store.docs.set(to, text)
}

export function remove(store, name) {
  store.docs.delete(name)
}
`
  },
  recipe: check(`const { createStore, put, rename, remove } = await import('./store.mjs')
const { search } = await import('./search.mjs')
const s = createStore()
put(s, 'a', 'Red fish'); put(s, 'b', 'blue fish')
assert.deepEqual(search(s, 'fish'), ['a', 'b'])
rename(s, 'a', 'c')
assert.deepEqual(search(s, 'fish'), ['b', 'c'])
assert.deepEqual(search(s, 'red'), ['c'])
put(s, 'b', 'green bird')
assert.deepEqual(search(s, 'fish'), ['c'])
assert.deepEqual(search(s, 'bird'), ['b'])
remove(s, 'c')
assert.deepEqual(search(s, 'fish'), [])
put(s, 'x', 'one'); put(s, 'y', 'two'); rename(s, 'x', 'y')
assert.deepEqual([search(s, 'one'), search(s, 'two')], [['y'], []])
rename(s, 'y', 'y')
assert.deepEqual(search(s, 'one'), ['y'])
assert.throws(() => rename(s, 'none', 'z'))
remove(s, 'none')
assert.deepEqual([...s.docs.keys()].sort(), ['b', 'y'])`)
}]
