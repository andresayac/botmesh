// Run with: pnpm test:scripts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CHECKS, distTagCommands, isConfirmed, npmSessionProblem, parseArgs, pendingChangesets, plannedReleases, releaseProblems } from '../release.mjs'

const ready = { branch: 'main', dirty: '', pending: [], behind: 0, session: undefined }

test('parseArgs reads --dry-run and --skip-checks and rejects anything else', () => {
  assert.deepEqual(parseArgs([]), { dryRun: false, skipChecks: false })
  assert.deepEqual(parseArgs(['--dry-run', '--skip-checks']), { dryRun: true, skipChecks: true })
  assert.throws(() => parseArgs(['--force']), /unknown option --force/)
})

test('pendingChangesets ignores the README, the config and the archived folder', () => {
  assert.deepEqual(pendingChangesets(['README.md', 'config.json', 'pre', 'pre.json', 'brave-cats.md']), ['brave-cats.md'])
})

test('a clean, up-to-date main with an npm session has no problems', () => {
  assert.deepEqual(releaseProblems(ready), [])
})

test('each unmet precondition is reported with its fix', () => {
  const only = (state, pattern) => {
    const problems = releaseProblems({ ...ready, ...state })
    assert.equal(problems.length, 1)
    assert.match(problems[0], pattern)
  }
  only({ branch: 'feat/x' }, /branch "feat\/x".*main/)
  only({ dirty: ' M package.json' }, /not clean[\s\S]*package\.json/)
  only({ pending: ['brave-cats.md'] }, /brave-cats\.md[\s\S]*pnpm version-packages/)
  only({ behind: 2 }, /2 commits? behind origin\/main/)
  only({ behind: undefined }, /could not compare with origin\/main/)
  only({ session: 'no npm session: run `pnpm login`' }, /pnpm login/)
  assert.equal(releaseProblems({ branch: 'x', dirty: 'y', pending: ['z.md'], behind: 1, session: 'none' }).length, 5)
})

test('a long list of uncommitted files is cut', () => {
  const dirty = Array.from({ length: 12 }, (_, i) => ` M file-${i}.ts`).join('\n')
  const [problem] = releaseProblems({ ...ready, dirty })
  assert.match(problem, /file-9\.ts\n\s+and 2 more$/)
  assert.doesNotMatch(problem, /file-10/)
})

test('npmSessionProblem tells a missing login, a rejected one and any other failure apart', () => {
  assert.equal(npmSessionProblem(0, 'someone\n'), undefined)
  assert.match(npmSessionProblem(1, '[ERR_PNPM_WHOAMI_UNAUTHORIZED] You must be logged in to use whoami\n'), /^no npm session: run `pnpm login`$/)
  const rejected = npmSessionProblem(1, '[WARN] x\n[ERR_PNPM_WHOAMI_FAILED] Failed to find the current user: 401 Unauthorized\n')
  assert.match(rejected, /rejected[\s\S]*`pnpm login`[\s\S]*`pnpm logout` outside this folder/)
  assert.match(npmSessionProblem(1, '[WARN] x\n[ERR_PNPM_META_FETCH_FAIL] getaddrinfo ENOTFOUND\n\n'), /^could not check the npm session: .*ENOTFOUND$/)
  assert.match(npmSessionProblem(null, ''), /^could not check the npm session/)
})

test('plannedReleases flattens the plan and drops the tag-only entries', () => {
  const publish = { kind: 'publish', name: '@botmesh/core', version: '2.0.0-beta.8', tag: 'beta' }
  assert.deepEqual(plannedReleases({ version: 1, plan: [[publish], [{ kind: 'tag-only', name: 'x', version: '1.0.0' }]] }), [publish])
  assert.deepEqual(plannedReleases({ version: 1, plan: [] }), [])
  assert.throws(() => plannedReleases({ version: 2 }), /publish plan/)
})

test('distTagCommands quotes the package for PowerShell and skips what already goes to latest', () => {
  const releases = [
    { name: '@botmesh/core', version: '2.0.0-beta.8', tag: 'beta' },
    { name: '@botmesh/new', version: '1.0.0-beta.0', tag: 'latest' },
  ]
  assert.deepEqual(distTagCommands(releases, 'win32'), ['npm.cmd dist-tag add "@botmesh/core@2.0.0-beta.8" latest'])
  assert.deepEqual(distTagCommands(releases, 'linux'), ['npm dist-tag add "@botmesh/core@2.0.0-beta.8" latest'])
})

test('only the exact word confirms', () => {
  assert.equal(isConfirmed(' publish \n'), true)
  for (const answer of ['', 'y', 'yes', 'Publish', 'publish it']) assert.equal(isConfirmed(answer), false)
})

test('the checks cover what CONTRIBUTING asks for before a publish', () => {
  assert.deepEqual(CHECKS, [['lint'], ['typecheck'], ['api-check'], ['test:scripts'], ['test'], ['pack:smoke', '--no-build']])
})
