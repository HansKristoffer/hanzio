import { z } from 'zod'
import { SecretLoadError } from './errors'

const JWT_FORMAT = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/

const sessionClaimsSchema = /* @__PURE__ */ z.object({
	organizationId: z.string().optional(),
	subOrganizationId: z.string().optional(),
	exp: z.number().finite().optional()
})

function decodeBase64UrlUtf8(input: string): string {
	const base64 = input.replace(/-/g, '+').replace(/_/g, '/')
	const padded = base64.padEnd(
		base64.length + ((4 - (base64.length % 4)) % 4),
		'='
	)
	const binary = atob(padded)
	const bytes = new Uint8Array(binary.length)

	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i)
	}

	return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

/** Read routing metadata only. JWT signature and permissions are verified by Infisical. */
export function parseInfisicalSessionToken(token: string): {
	organizationId?: string
} {
	let claims: z.infer<typeof sessionClaimsSchema>

	try {
		// Reject empty, formatted, or multiline CLI output before making an HTTP request.
		// The capture group is the payload segment.
		const payload = JWT_FORMAT.exec(token)?.[1]

		if (payload === undefined) {
			throw new Error('Invalid token format')
		}

		claims = sessionClaimsSchema.parse(JSON.parse(decodeBase64UrlUtf8(payload)))
	} catch {
		throw new SecretLoadError(
			'AUTHENTICATION',
			'Infisical returned an invalid user session token. Run infisical login for the configured domain.'
		)
	}

	if (claims.exp !== undefined && claims.exp <= Date.now() / 1000) {
		throw new SecretLoadError(
			'AUTHENTICATION',
			'Infisical user session has expired. Run infisical login for the configured domain.'
		)
	}

	// For sub-organizations, the root organization claim does not identify the scope.
	// Ignore empty strings so an empty subOrganizationId does not shadow organizationId.
	const organizationId =
		claims.subOrganizationId || claims.organizationId || undefined

	return organizationId !== undefined ? { organizationId } : {}
}
