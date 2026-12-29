#!/usr/bin/env node
// Publishes the public packages to npm. Publishing cannot be undone, and `changeset publish`
// checks neither the branch nor the working tree, so this script does it first:
//   pnpm release                  check, ask for confirmation and publish
//   pnpm release --dry-run        everything except publishing; unmet conditions are only reported
//   pnpm release --skip-checks    skip lint, types, tests and the packaging smoke test (already run on this commit)
//
// 1. Preconditions: branch main, a clean tree, no pending changeset (they would be left out of
//    the published versions), nothing on origin/main that is missing here, and an npm session.
// 2. The publish plan: what is not on npm yet. Nothing to publish ends the run here.
// 3. A clean build, which must leave the tree clean, and the CHECKS below.
// 4. Confirmation: type "publish". It needs a terminal, so no automation publishes by accident.
// 5. `changeset publish`, then the commands that are still run by hand (`latest`, tags).
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

/** The pnpm scripts that must pass before publishing (fast ones first). */
export const CHECKS = [['lint'], ['typecheck'], ['api-check'], ['test:scripts'], ['test'], ['pack:smoke', '--no-build']]

/** Uncommitted files listed before the rest are only counted. */
const MAX_LISTED = 10

/** Parses the command line; throws on an unknown option. */
export function parseArgs(argv) {
  const known = ['--dry-run', '--skip-checks']
  for (const arg of argv) {
    if (!known.includes(arg)) throw new Error(`unknown option ${arg} (use ${known.join(', ')})`)
  }
  return { dryRun: argv.includes('--dry-run'), skipChecks: argv.includes('--skip-checks') }
}

/** The changesets that `version-packages` has not consumed, from the names in `.changeset/`. */
export function pendingChangesets(names) {
  return names.filter((name) => name.endsWith('.md') && name !== 'README.md')
}

/**
 * What is wrong with the npm session, from the exit status and the output of `pnpm whoami`
 * (undefined: nothing).
 */
export function npmSessionProblem(status, output) {
  if (status === 0) return undefined
  if (/must be logged in/i.test(output)) return 'no npm session: run `pnpm login`'
  if (/\b401\b/.test(output)) {
    // pnpm 12.1 to 12.15 keep a login under `_auth` in the global config.yaml. It outranks what
    // `pnpm login` saves here, and only pnpm 12, the one outside this project, removes it.
    return 'npm rejected the saved session (401): run `pnpm login` here. If you just did, an older login hides it: '
      + 'run `pnpm logout` outside this folder (for example in your home folder), then `pnpm login` here'
  }
  return `could not check the npm session: ${output.trim().split('\n').at(-1) || 'pnpm whoami did not run'}`
}

/**
 * What stops a publish, one message per problem. `behind` is the number of commits of
 * origin/main missing here (undefined: unknown); `session` comes from `npmSessionProblem`.
 */
export function releaseProblems({ branch, dirty, pending, behind, session }) {
  const problems = []
  if (branch !== 'main') problems.push(`on branch "${branch}": publish from main`)
  if (dirty) {
    const files = dirty.split('\n')
    const more = files.length > MAX_LISTED ? `\n   and ${files.length - MAX_LISTED} more` : ''
    problems.push(`the working tree is not clean; commit or stash first:\n${files.slice(0, MAX_LISTED).join('\n')}${more}`)
  }
  if (pending.length > 0) {
    problems.push(`pending changesets would be left out (${pending.join(', ')}): run \`pnpm version-packages\` and commit first`)
  }
  if (behind === undefined) problems.push('could not compare with origin/main (git fetch failed)')
  else if (behind > 0) problems.push(`${behind} commit${behind === 1 ? '' : 's'} behind origin/main: pull first`)
  if (session) problems.push(session)
  return problems
}

/** The packages to publish, in order, from the JSON of `changeset publish-plan --output`. */
export function plannedReleases(json) {
  if (json?.version !== 1 || !Array.isArray(json.plan)) throw new Error('unexpected format of the publish plan')
  return json.plan.flat().filter((entry) => entry.kind === 'publish')
}

/** Commands that move `latest` to the packages published under another dist-tag. */
export function distTagCommands(releases, platform = process.platform) {
  // In PowerShell `npm` may be an alias of pnpm, and an unquoted @scope is a syntax error.
  const npm = platform === 'win32' ? 'npm.cmd' : 'npm'
  return releases.filter((r) => r.tag !== 'latest').map((r) => `${npm} dist-tag add "${r.name}@${r.version}" latest`)
}

export const isConfirmed = (answer) => answer.trim() === 'publish'

async function main() {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const step = (message) => console.log(`\n[release] ${message}`)
  const fail = (message) => {
    console.error(`\n[release] ${message}`)
    process.exit(1)
  }

  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (err) {
    fail(err.message)
  }

  // pnpm is a .cmd shim on Windows, which needs a shell and so a single command line. Every
  // argument is a literal of this file, except the quoted temp path of the publish plan.
  const spawnPnpm = (args, spawnOptions) => process.platform === 'win32'
    ? spawnSync(['pnpm', ...args].join(' '), { cwd: root, shell: true, ...spawnOptions })
    : spawnSync('pnpm', args.map((a) => a.replace(/^"(.*)"$/, '$1')), { cwd: root, ...spawnOptions })
  const run = (...args) => {
    const started = Date.now()
    const result = spawnPnpm(args, { stdio: 'inherit' })
    if (result.error || result.status !== 0) fail(`pnpm ${args.join(' ')} failed: nothing was published`)
    console.log(`[release] pnpm ${args.join(' ')}: ok (${Math.round((Date.now() - started) / 1000)} s)`)
  }
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  const treeChanges = () => git('status', '--porcelain').stdout.trimEnd()

  step(options.dryRun ? 'dry run: nothing will be published' : 'checking the repository')
  const fetched = git('fetch', '--quiet', 'origin', 'main').status === 0
  const whoami = options.dryRun ? undefined : spawnPnpm(['whoami'], { encoding: 'utf8' })
  const problems = releaseProblems({
    branch: git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim(),
    dirty: treeChanges(),
    pending: pendingChangesets(readdirSync(join(root, '.changeset'))),
    behind: fetched ? Number(git('rev-list', '--count', 'HEAD..FETCH_HEAD').stdout) : undefined,
    session: whoami && npmSessionProblem(whoami.status, `${whoami.stdout ?? ''}${whoami.stderr ?? ''}`),
  })
  if (problems.length > 0) {
    const list = problems.map((p) => `- ${p}`).join('\n')
    if (!options.dryRun) fail(`not ready to publish:\n${list}`)
    console.log(`A real run would stop here:\n${list}`)
  }

  step('looking up what is not on npm yet')
  const tmp = mkdtempSync(join(tmpdir(), 'botmesh-release-'))
  let releases
  try {
    const file = join(tmp, 'plan.json')
    run('exec', 'changeset', 'publish-plan', '--output', `"${file}"`)
    releases = plannedReleases(JSON.parse(readFileSync(file, 'utf8')))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  if (releases.length === 0) {
    step('every package is already on npm: nothing to publish')
    return
  }

  step('clean build')
  const before = treeChanges()
  run('clean')
  run('build')
  if (treeChanges() !== before) fail(`the build changed tracked files; commit them first:\n${treeChanges()}`)
  if (options.skipChecks) step('checks skipped (--skip-checks)')
  else for (const check of CHECKS) run('run', ...check)

  step(`to publish (${releases.length}):\n${releases.map((r) => `  ${r.name}@${r.version} (${r.tag})`).join('\n')}`)
  if (options.dryRun) {
    step('dry run finished: nothing was published')
    return
  }
  if (!process.stdin.isTTY) fail('publishing needs a terminal to confirm: nothing was published')
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await prompt.question('\nPublishing cannot be undone. Type "publish" to continue: ')
  prompt.close()
  if (!isConfirmed(answer)) fail('not confirmed: nothing was published')

  const published = spawnPnpm(['exec', 'changeset', 'publish'], { stdio: 'inherit' })
  if (published.error || published.status !== 0) {
    fail('changeset publish failed. Some packages may be on npm already: fix the cause and run `pnpm release --skip-checks` again, which only publishes the missing ones')
  }
  const commands = [...distTagCommands(releases), 'git push --follow-tags']
  step(`published. Still to do by hand:\n${commands.map((c) => `  ${c}`).join('\n')}`)
  console.log('npm keeps its own session, apart from the one of pnpm: if a dist-tag command fails, log in with npm first '
    + '(npm.cmd login on Windows). Each one must answer "+latest: <package>@<version>".')
}

// Windows terminals may open the repo as c:\ or C:\: a mismatch must not turn a release into a silent no-op.
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)
if (process.argv[1] && samePath(resolve(process.argv[1]), fileURLToPath(import.meta.url))) await main()
