import type { SecretRequestOptions } from './deadline'
import { SecretLoadError } from './errors'

export const DEFAULT_INFISICAL_SITE_URL = 'https://eu.infisical.com'

export type InfisicalAuthMode = 'auto' | 'http' | 'cli'

/** Project scope shared by the public Infisical loaders. */
export type InfisicalProjectOptions = {
	readonly projectId: string

	/** Scope CLI user authentication; machine identities already have an organization. */
	readonly organizationId: string
	readonly siteUrl?: string | undefined
	readonly secretPath?: string | undefined
}

export type InfisicalScope<K extends string = string> =
	InfisicalProjectOptions &
		SecretRequestOptions & {
			readonly keys: readonly K[]
			readonly environment: string
			readonly siteUrl: string
		}

/** Everything that can be checked before an environment is resolved. */
export function validateInfisicalProject(
	options: InfisicalProjectOptions
): void {
	validateInfisicalIds(options)
	validateInfisicalLocation(options)
}

/**
 * The organization and project ids. Specs check them only when they load or
 * are checked, so an id may come from a deploy's environment.
 */
export function validateInfisicalIds(options: InfisicalProjectOptions): void {
	validateInfisicalId('organizationId', options.organizationId)
	validateInfisicalId('projectId', options.projectId)
}

/** The site URL and secret path, which a spec checks as soon as it is declared. */
export function validateInfisicalLocation(
	options: Pick<InfisicalProjectOptions, 'siteUrl' | 'secretPath'>
): void {
	if (options.siteUrl !== undefined) {
		validateInfisicalSiteUrl(options.siteUrl)
	}

	const secretPath = options.secretPath ?? '/'

	if (typeof secretPath !== 'string' || !secretPath.startsWith('/')) {
		throw new SecretLoadError(
			'CONFIGURATION',
			`Infisical secretPath must start with /, got ${JSON.stringify(secretPath)}.`
		)
	}
}

export function validateInfisicalScope(options: InfisicalScope<string>): void {
	// A scope always carries its resolved siteUrl; project options may omit it.
	validateInfisicalProject({ ...options, siteUrl: options.siteUrl ?? '' })

	if (!isSlug(options.environment)) {
		throw new SecretLoadError(
			'CONFIGURATION',
			'Infisical environment is required and must be a nonempty slug without whitespace.'
		)
	}
}

export function validateInfisicalAuthMode(auth: unknown): void {
	if (
		auth !== undefined &&
		auth !== 'auto' &&
		auth !== 'http' &&
		auth !== 'cli'
	) {
		throw new SecretLoadError(
			'CONFIGURATION',
			`Infisical auth must be 'auto', 'http' or 'cli', got ${JSON.stringify(auth)}.`
		)
	}
}

function validateInfisicalSiteUrl(siteUrl: unknown): void {
	let url: URL

	try {
		url = new URL(typeof siteUrl === 'string' ? siteUrl : '')
	} catch {
		throw new SecretLoadError('CONFIGURATION', 'Invalid Infisical siteUrl.')
	}

	// Keep credentials and other sensitive URL components out of diagnostics.
	if (
		!['http:', 'https:'].includes(url.protocol) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		throw new SecretLoadError(
			'CONFIGURATION',
			'Infisical siteUrl must be an HTTP(S) URL without credentials, query, or fragment.'
		)
	}
}

// Validate at configuration time, including for JavaScript callers and local-only loads.
function validateInfisicalId(
	field: 'organizationId' | 'projectId',
	id: unknown
): void {
	if (!isSlug(id)) {
		throw new SecretLoadError(
			'CONFIGURATION',
			`Infisical ${field} is required and must be a nonempty ID without whitespace.`
		)
	}
}

function isSlug(value: unknown): value is string {
	return typeof value === 'string' && value !== '' && !/\s/.test(value)
}
