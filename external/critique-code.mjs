import { createCustomHarness } from './cli.mjs'
import { fail } from './rpc.mjs'

// The published CLI never reports `complete` for an edit, because its local runner cannot prove that
// the network is off. This guest does enforce that. So an edit also counts when every check that
// CritiqueCode's controller ran on the final files passed. The host still verifies the result.
function testsPassed({ termination, patch, regressions, scheduled_validations: checks, final_workspace_digest: digest }) {
  return termination === 'incomplete' && patch?.files > 0 && regressions?.length === 0 &&
    Array.isArray(checks) && checks.some(({ step }) => step?.required && step.proof_semantics === 'repository_test') &&
    checks.every(({ response }) => response?.status === 'completed' && response.exit_code === 0 &&
      response.binding === 'valid' && response.workspace_digest === digest)
}

// CritiqueCode (@critiquedotsh/harness, https://github.com/repath500/critique-code)
// runs an author under a controller that plans the edit and runs the repository's own tests.
export const critiqueCode = createCustomHarness({
  id: 'critique-code',
  buildInvocation({ task, rules, cwd, home, model, baseUrl, token, shell }) {
    if (shell !== 'enabled') fail('unsupported', 'CritiqueCode requires shell access')
    if (!home) fail('unsupported', 'CritiqueCode needs transport.relay.home for its task file and session store')
    return {
      command: 'critique-code',
      args: ['headless', '--task', home + '/critique-task.json', '--result', '/dev/null'],
      files: { 'critique-task.json': JSON.stringify({
        repository_root: cwd, intent: task, constraints: [rules], expected_effect: 'mutation_required',
        // By default the store is a .critique folder in the workspace.
        store_root: home + '/critique-store',
        author_models: [{ provider: 'custom-openai-relay', family: 'relay', model_id: 'custom-openai-relay/' + model }],
        // 0.1.17 sends every turn it is allowed, even when the work is done.
        budgets: { max_turns: 1 }
      }) },
      repository: true,
      env: {
        RELAY_TOKEN: token,
        // Only a named key variable is read here. A literal key is dropped.
        CRITIQUE_CODE_OPENAI_ENDPOINTS: JSON.stringify([
          { id: 'relay', name: 'Run relay', base_url: baseUrl, api_key_env: 'RELAY_TOKEN', models: [model] }
        ]),
        CRITIQUE_CODE_TUI: 'plain', NO_COLOR: '1'
      }
    }
  },
  exitCodes: [0, 4], // 4: finished, but not verified by CritiqueCode's own rules.
  parseOutput(stdout) {
    const result = JSON.parse(stdout)
    if (result?.schema_version !== 'critique.author-headless-result.v1') return false
    return result.termination === 'complete' || testsPassed(result)
  },
  // Fixed text only: the limitations can quote the model or the repository.
  explainFailure(stdout) {
    const { termination, limitations = [], scheduled_validations: checks = [] } = JSON.parse(stdout)
    if (limitations.some(text => String(text).startsWith('Checks need setup before implementation'))) {
      return 'CritiqueCode found no tests it can run. Add a test script to the workspace, such as "test" in package.json'
    }
    if (checks.some(({ response }) => response?.status === 'completed' && response.exit_code !== 0)) {
      return 'The workspace tests that CritiqueCode ran did not pass'
    }
    return {
      blocked: 'CritiqueCode stopped because it could not prove the change', incomplete: 'CritiqueCode did not finish the change',
      budget: 'CritiqueCode used up its turns', timeout: 'CritiqueCode ran out of time'
    }[termination]
  }
})
