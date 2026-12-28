// A data-only repair. This command is supplied by the operator. The model
// never edits its text and the host never executes the command locally.
export function unitsRoute(provider, sandbox, model) {
  return {
    revision: 'units-v1', repository: 'examples/units', provider, sandbox, model,
    files: { 'units.json': '{"minute":60,"hour":360}\n', 'README.md': 'Durations are in seconds.\n' },
    writable: ['units.json'],
    task: 'Correct the seconds in an hour in units.json. Preserve minute and all other files. Read the file, use apply_patch, then request the verify recipe.',
    recipe: {
      cmd: 'node',
      args: ['-e', `const fs = require('node:fs')
const data = JSON.parse(fs.readFileSync('units.json','utf8'))
if (data.minute !== 60 || data.hour !== 3600 || Object.keys(data).length !== 2) process.exit(1)`]
    }
  }
}
