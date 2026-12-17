import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import YAML from 'yaml'

const source = file => readFileSync(new URL(`../../.github/workflows/${file}.yml`, import.meta.url), 'utf8')
const workflow = file => YAML.parse(source(file))

for (const file of ['release', 'alpha-release', 'cut-release']) {
  test(`${file} never runs upstream release jobs in the fork`, () => {
    const { jobs, permissions } = workflow(file)
    assert.deepEqual(permissions, { contents: 'read' })
    assert.ok(Object.keys(jobs).length)
    for (const [name, job] of Object.entries(jobs)) {
      const condition = job.if?.trim().replace(/^\$\{\{\s*/u, '')
      assert.match(condition ?? '', /^github\.repository == 'Fei-Craft\/DS-Bot'(?:$| && )/u, name)
    }
  })
}

test('the fork candidate is a manual, immutable-SHA and artifact-only Windows build', () => {
  const file = 'fork-windows-candidate'
  const spec = workflow(file)
  assert.deepEqual(Object.keys(spec.on), ['workflow_dispatch'])
  assert.deepEqual(spec.permissions, { contents: 'read' })
  assert.deepEqual(Object.keys(spec.jobs), ['package'])
  const job = spec.jobs.package
  assert.match(job.if, /^github\.repository == 'hariag\/DS-Bot' && github\.event_name == 'workflow_dispatch' && startsWith\(github\.ref, 'refs\/heads\/chore\/aios-'\)$/u)
  assert.equal(job['runs-on'], 'windows-latest')
  assert.deepEqual(job.steps.find(s => s.uses === 'actions/checkout@v4').with, {
    ref: '${{ github.sha }}',
    'persist-credentials': false,
  })
  assert.doesNotMatch(source(file), /\b(?:secrets\.|id-token|gh release|npm publish|GH_TOKEN|contents:\s*write)\b/u)
  assert.match(source(file), /npm ci --strict-peer-deps --legacy-peer-deps=false --engine-strict/u)
  assert.match(source(file), /npm test/u)
  assert.match(source(file), /node scripts\/check-packed\.mjs/u)
  assert.match(source(file), /Get-FileHash \$installer\.FullName -Algorithm SHA256/u)
  assert.match(source(file), /source=\$env:GITHUB_SHA/u)
  const artifact = job.steps.find(step => step.uses === 'actions/upload-artifact@v4')
  assert.equal(artifact.with['if-no-files-found'], 'error')
  assert.match(artifact.with.path, /fork-candidate-receipt\.txt/u)
  const dist = readFileSync(new URL('../scripts/dist.mjs', import.meta.url), 'utf8')
  assert.match(dist, /dist\(\['--publish', 'never'/u)
})

for (const file of ['test', 'package']) {
  test(`${file} pins nightly to the exact fork event SHA without changing upstream dev or an explicit dispatch ref`, () => {
    const spec = workflow(file)
    const job = spec.jobs.changes
    const checkout = job.steps.find(step => step.uses === 'actions/checkout@v4')
    assert.equal(checkout.with.ref,
      "${{ github.event_name == 'schedule' && (github.repository == 'Fei-Craft/DS-Bot' && 'dev' || github.sha) || (github.event_name == 'workflow_dispatch' && github.event.inputs.ref || '') }}")
    assert.match(job.steps.find(step => step.id === 'filter').run, /checkout_ref="\$\(git rev-parse HEAD\)"/u)
    assert.equal(job.outputs.checkout_ref, '${{ steps.filter.outputs.checkout_ref }}')
    assert.equal(spec.permissions.contents, 'read')
    assert.equal(spec.permissions['id-token'], undefined)
    if (file === 'test') {
      assert.match(spec.jobs['publish-docker'].if, /github\.repository == 'Fei-Craft\/DS-Bot'/u)
    }
  })
}
