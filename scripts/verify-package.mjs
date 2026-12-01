import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Pack and install the actual consumer artifact. Keep those exact bytes for publishing.
const root = process.cwd()
const temporary = mkdtempSync(join(tmpdir(), 'package-consumer-'))
const artifacts = resolve('.artifacts')
mkdirSync(artifacts, { recursive: true })
rmSync(join(artifacts, 'package.tgz'), { force: true })
rmSync(join(artifacts, 'package.json'), { force: true })

try {
	const [packed] = JSON.parse(execFileSync('npm', [
		'pack', '--json', '--ignore-scripts', '--pack-destination', temporary
	], { cwd: root, encoding: 'utf8' }))
	const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
	const files = new Set(packed.files.map(({ path }) => path))
	assert.ok([...files].some((file) => /^readme\.md$/i.test(file)), 'Package needs a README')
	assert.ok(files.has('LICENSE'), 'Package needs its declared license')
	// Agents upgrading an app read node_modules/<pkg>/CHANGELOG.md to see what changed.
	assert.ok(files.has('CHANGELOG.md'), 'Package needs its changelog')
	// Test sources, TypeScript build caches and nested tarballs never ship, and neither do maintainer docs or CI config.
	for (const file of files) {
		assert.ok(!/\.(test|testing)\.[cm]?[jt]s$|\.tsbuildinfo$|\.tgz$/.test(file), `Unwanted package file: ${file}`)
		assert.ok(!file.startsWith('docs/') && !file.startsWith('.github/'), `Unwanted package file: ${file}`)
	}
	const targets = (value) => typeof value === 'string' ? [value] : Object.values(value).flatMap(targets)
	for (const file of targets(pkg.exports)) {
		if (file.startsWith('./')) assert.ok(files.has(file.slice(2)), `Missing export: ${file}`)
	}
	for (const file of Object.values(pkg.bin || {})) assert.ok(files.has(file.replace(/^\.\//, '')), `Missing binary: ${file}`)
	writeFileSync(join(temporary, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
	execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', join(temporary, packed.filename), ...Object.entries(pkg.peerDependencies || {}).map(([name, range]) => `${name}@${range}`)], {
		cwd: temporary, stdio: 'pipe', timeout: 120_000
	})
	const specifiers = Object.keys(pkg.exports).filter((key) => key !== './package.json').map((key) => pkg.name + (key === '.' ? '' : key.slice(1)))
	const code = `for (const name of ${JSON.stringify(specifiers)}) await import(name); console.log('Verified package imports');`
	const runtime = ['plantr', 'expo-release'].includes(pkg.name) ? 'bun' : process.execPath
	execFileSync(runtime, ['--input-type=module', '-e', code], { cwd: temporary, stdio: 'inherit', timeout: 30_000 })
	if (pkg.name === 'plantr') {
		execFileSync('bun', ['-e', `import { createSeederInstance } from 'plantr'; const { defineSeeder, runSeeders } = createSeederInstance({ context: base => base }); const seed = defineSeeder({ name: 'smoke', run: async ({ expect }) => { expect(1).toBe(1); return 1; } }); const result = await runSeeders([seed], { verbose: false, printResults: false }); if (!result.success) process.exit(1);`], { cwd: temporary, stdio: 'inherit', timeout: 30_000 })
	}
	if (pkg.name === 'hanzio') {
		// `npx hanzio-i18n check` runs the bin with Node, which must load a TypeScript config whose imports are written for a bundler.
		mkdirSync(join(temporary, 'locales'))
		writeFileSync(join(temporary, 'locales/index.ts'), `export const locales: string[] = ['en', 'da']\n`)
		writeFileSync(join(temporary, 'locales/en.json'), '{"hi":"Hello"}')
		writeFileSync(join(temporary, 'locales/da.json'), '{"hi":"Hej"}')
		writeFileSync(join(temporary, 'i18n.config.ts'), `import { defineI18nConfig } from 'hanzio/i18n/check'\nimport { locales } from './locales'\n\nexport default defineI18nConfig({ baseLocale: 'en', locales, catalogs: [{ name: 'app', dir: 'locales' }] })\n`)
		execFileSync(process.execPath, ['node_modules/.bin/hanzio-i18n', 'check'], { cwd: temporary, stdio: 'pipe', timeout: 30_000 })
		// `npx hanzio-secrets check` also runs with Node against a bundler-style TypeScript config.
		mkdirSync(join(temporary, 'config'))
		writeFileSync(join(temporary, 'config/index.ts'), `import { defineSecretSpec, secret } from 'hanzio/secrets'\nexport const spec = defineSecretSpec({ HOST_ONLY: secret.required({ infisical: false }) })\n`)
		writeFileSync(join(temporary, 'secrets.config.ts'), `import { defineSecretsConfig } from 'hanzio/secrets/check'\nimport { spec } from './config'\n\nexport default defineSecretsConfig({ sets: [{ name: 'app', spec }] })\n`)
		execFileSync(process.execPath, ['node_modules/.bin/hanzio-secrets', 'check'], { cwd: temporary, stdio: 'pipe', timeout: 30_000 })
	}
	if (pkg.name === 'expo-release') {
		execFileSync('bun', ['node_modules/expo-release/dist/cli.js', '--help'], { cwd: temporary, stdio: 'pipe', timeout: 10_000 })
	}
	copyFileSync(join(temporary, packed.filename), join(artifacts, 'package.tgz'))
	writeFileSync(join(artifacts, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version }) + '\n')
	console.log(`Verified ${pkg.name}@${pkg.version}: ${files.size} files, ${specifiers.length} imports`)
} finally {
	rmSync(temporary, { recursive: true, force: true })
}
