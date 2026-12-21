// What the starter config and Suggest apps find in a repo: .NET solutions, Aspire, and Node packages below the root.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'

process.env.AGENT_PIPELINE_HOME = mkdtempSync(path.join(os.tmpdir(), 'ap-detect-home-'))
const { CONFIG_NAME, addAppsToConfig, appsSuggestion, detectStack, starterConfig } = await import('../src/core.mjs')

/** A repo made of { 'relative/path': contents }. */
function repo(files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ap-detect-'))
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    writeFileSync(path.join(dir, rel), typeof text === 'string' ? text : JSON.stringify(text))
  }
  return dir
}

const webProject = '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup></Project>'
const testProject = '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /></ItemGroup></Project>'
const appHost = '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Aspire.Hosting.AppHost" /></ItemGroup></Project>'

test('a .NET solution gets restore, build and tests, and each ASP.NET project is an app', () => {
  const dir = repo({ 'Shop.sln': '', 'src/Shop.Api/Shop.Api.csproj': webProject, 'tests/Shop.Tests/Shop.Tests.csproj': testProject })
  const s = detectStack(dir)
  assert.equal(s.kind, '.NET')
  assert.deepEqual(s.setup, ['dotnet restore Shop.sln'])
  assert.deepEqual(s.checks.map((c) => c.run), ['dotnet build Shop.sln --nologo', 'dotnet test Shop.sln --no-build'])
  assert.deepEqual(s.apps, [{ name: 'Shop.Api', run: 'dotnet run --project src/Shop.Api/Shop.Api.csproj --no-launch-profile --urls {url}', env: { ASPNETCORE_ENVIRONMENT: 'Development' } }])
})

test('with Microsoft.Testing.Platform in global.json, the tests take --solution', () => {
  const dir = repo({ 'Shop.slnx': '', 'global.json': { test: { runner: 'Microsoft.Testing.Platform' } }, 'tests/T/T.csproj': testProject })
  assert.equal(detectStack(dir).checks[1].run, 'dotnet test --solution Shop.slnx --no-build')
})

test('an Aspire AppHost is the one app, run built and opening its dashboard, with a warning about its data', () => {
  const dir = repo({
    'Shop.slnx': '',
    'Directory.Build.props': '<Project><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup></Project>',
    'src/Shop.AppHost/Shop.AppHost.csproj': appHost,
    'src/Shop.Api/Shop.Api.csproj': webProject,
    'web/shop-app/package.json': { scripts: { start: 'ng serve', build: 'ng build' } },
    'web/shop-app/package-lock.json': '{}'
  })
  const s = detectStack(dir)
  assert.equal(s.kind, '.NET (Aspire) + Node (npm) in web/shop-app')
  assert.equal(s.apps.length, 1, 'the AppHost starts the API and the web app itself')
  const [app] = s.apps
  assert.equal(app.name, 'Shop.AppHost')
  const exe = path.join('src', 'Shop.AppHost', 'bin', 'Debug', 'net11.0', process.platform === 'win32' ? 'Shop.AppHost.exe' : 'Shop.AppHost')
  assert.equal(app.run, `dotnet build src/Shop.AppHost/Shop.AppHost.csproj --nologo -v q && ${process.platform === 'win32' ? exe : `./${exe}`}`)
  assert.equal(app.env.ASPNETCORE_URLS, '{url}')
  assert.equal(app.ready, 'Distributed application started')
  assert.match(s.notes.join(' '), /shares your local data/)
  assert.deepEqual(s.setup, ['dotnet restore Shop.slnx', 'npm --prefix web/shop-app ci --no-audit --no-fund'])
  assert.ok(s.checks.some((c) => c.run === 'npm --prefix web/shop-app run build'))
})

test('a Node package below the root of an unrecognised repo is found, with its app run in its folder', () => {
  const dir = repo({ 'README.md': '', 'client/package.json': { scripts: { dev: 'vite', test: 'vitest run' } }, 'client/pnpm-lock.yaml': '' })
  const s = detectStack(dir)
  assert.equal(s.kind, 'Node (pnpm) in client')
  assert.deepEqual(s.setup, ['pnpm -C client install --frozen-lockfile'])
  assert.deepEqual(s.checks.map((c) => c.run), ['pnpm -C client test'])
  assert.deepEqual(s.apps, [{ name: 'client', run: 'pnpm dev --port {port} --strictPort --host {host}', cwd: 'client' }])
})

test('node_modules and build output are not searched', () => {
  const dir = repo({ 'node_modules/x/package.json': {}, 'dist/package.json': {} })
  assert.equal(detectStack(dir).kind, null)
})

test('the starter config is valid JavaScript with each app, its env and the notes', async () => {
  const dir = repo({ 'Shop.slnx': '', 'src/Shop.AppHost/Shop.AppHost.csproj': appHost, "src/O'Brien.Api/O'Brien.Api.csproj": webProject })
  const { text } = starterConfig(dir)
  assert.match(text, /\/\/ An Aspire AppHost starts everything/)
  writeFileSync(path.join(dir, CONFIG_NAME), text)
  const cfg = (await import(pathToFileURL(path.join(dir, CONFIG_NAME)).href)).default
  assert.equal(cfg.apps[0].name, 'Shop.AppHost')
  assert.equal(cfg.apps[0].env.ASPIRE_ALLOW_UNSECURED_TRANSPORT, 'true')
})

test('Suggest apps fills an empty apps list, keeps the line endings, and will not touch a filled one', async () => {
  const dir = repo({ 'Shop.sln': '', 'src/Shop.Api/Shop.Api.csproj': webProject })
  writeFileSync(path.join(dir, CONFIG_NAME), 'export default {\r\n  checks: [],\r\n  apps: []\r\n}\r\n')
  const before = appsSuggestion(dir)
  assert.equal(before.canWrite, true)
  assert.match(before.text, /^apps: \[/m)
  assert.deepEqual(addAppsToConfig(dir), { apps: ['Shop.Api'] })
  const written = readFileSync(path.join(dir, CONFIG_NAME), 'utf8')
  assert.equal(written.replace(/\r\n/g, '').includes('\n'), false, 'only \\r\\n line endings')
  const cfg = (await import(`${pathToFileURL(path.join(dir, CONFIG_NAME)).href}?t=1`)).default
  assert.equal(cfg.apps[0].run, 'dotnet run --project src/Shop.Api/Shop.Api.csproj --no-launch-profile --urls {url}')
  assert.equal(appsSuggestion(dir).canWrite, false)
  assert.throws(() => addAppsToConfig(dir), /no empty apps list/)
})

test('Suggest apps writes nothing when no app is found', () => {
  const dir = repo({ 'README.md': '' })
  writeFileSync(path.join(dir, CONFIG_NAME), 'export default { apps: [] }\n')
  assert.equal(appsSuggestion(dir).canWrite, false)
  assert.throws(() => addAppsToConfig(dir), /No apps were recognised/)
})
