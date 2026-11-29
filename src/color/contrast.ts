import { clamp } from '../math/scale'

/** An sRGB color: `r`/`g`/`b` in 0..255, `a` in 0..1. */
export type Rgba = { r: number; g: number; b: number; a: number }

export type ColorFunctionArgs = { name: 'rgb' | 'hsl'; args: string[] }

const HEX_RE = /^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i
const COLOR_FN_RE = /^(rgb|hsl)a?\(([^()]*)\)$/i
const CSS_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
const HUE_RE = /^(.*?)(deg|rad|grad|turn)?$/i

function clampByte(v: number): number {
	return Number.isNaN(v) ? 0 : Math.round(clamp(v, 0, 255))
}

function clampUnit(v: number): number {
	return Number.isNaN(v) ? 0 : clamp(v, 0, 1)
}

/**
 * Splits `rgb(…)`/`rgba(…)`/`hsl(…)`/`hsla(…)` into its name and 3-4 raw
 * arguments. Accepts `r, g, b[, a]` or `r g b[ / a]`. Internal; shared with
 * `withAlpha`.
 */
export function colorFunctionArgs(
	color: string
): ColorFunctionArgs | undefined {
	const match = COLOR_FN_RE.exec(color.trim())
	if (!match) return undefined
	const args = splitColorArgs(match[2]!.trim())
	if (!args) return undefined
	return { name: match[1]!.toLowerCase() as 'rgb' | 'hsl', args }
}

// Legacy `a, b, c[, d]` (all commas) or modern `a b c[ / d]`; never a mix.
function splitColorArgs(inner: string): string[] | undefined {
	if (inner.includes(',')) {
		const args = inner.split(',').map((arg) => arg.trim())
		const valid =
			(args.length === 3 || args.length === 4) &&
			args.every((arg) => arg !== '' && !/[\s/]/.test(arg))
		return valid ? args : undefined
	}
	const [channels = '', alpha, ...extra] = inner.split('/')
	const args = channels.trim().split(/\s+/)
	if (extra.length > 0 || args.length !== 3) return undefined
	if (alpha !== undefined) {
		const a = alpha.trim()
		if (a === '' || /\s/.test(a)) return undefined
		args.push(a)
	}
	return args
}

function cssNumber(text: string): number | undefined {
	return CSS_NUMBER_RE.test(text) ? Number(text) : undefined
}

// A number, or a percentage scaled so 100% = `percentOf`.
function parseChannel(raw: string, percentOf: number): number | undefined {
	const isPercent = raw.endsWith('%')
	const n = cssNumber(isPercent ? raw.slice(0, -1) : raw)
	if (n === undefined || !Number.isFinite(n)) return undefined
	return isPercent ? (n / 100) * percentOf : n
}

function parseHue(raw: string): number | undefined {
	const match = HUE_RE.exec(raw)
	if (!match) return undefined
	const n = cssNumber(match[1] ?? '')
	if (n === undefined || !Number.isFinite(n)) return undefined
	switch (match[2]?.toLowerCase()) {
		case 'rad':
			return (n * 180) / Math.PI
		case 'grad':
			return n * 0.9
		case 'turn':
			return n * 360
		default:
			return n
	}
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
	const a = s * Math.min(l, 1 - l)
	const f = (n: number) => {
		const k = (n + h / 30) % 12
		return (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255
	}
	return [f(0), f(8), f(4)]
}

/** Parses pre-split `rgb`/`hsl` function arguments into `Rgba`. Internal; shared with `withAlpha`. */
export function parseColorFunction(fn: ColorFunctionArgs): Rgba | undefined {
	const [x = '', y = '', z = '', alpha = '1'] = fn.args
	const isRgb = fn.name === 'rgb'
	const c1 = isRgb ? parseChannel(x, 255) : parseHue(x)
	const c2 = parseChannel(y, isRgb ? 255 : 100)
	const c3 = parseChannel(z, isRgb ? 255 : 100)
	const a = parseChannel(alpha, 1)
	if (
		c1 === undefined ||
		c2 === undefined ||
		c3 === undefined ||
		a === undefined
	) {
		return undefined
	}

	const [r, g, b] = isRgb
		? [c1, c2, c3]
		: hslToRgb(
				((c1 % 360) + 360) % 360,
				clamp(c2 / 100, 0, 1),
				clamp(c3 / 100, 0, 1)
			)
	return {
		r: Math.round(clamp(r, 0, 255)),
		g: Math.round(clamp(g, 0, 255)),
		b: Math.round(clamp(b, 0, 255)),
		a: clamp(a, 0, 1)
	}
}

/**
 * Parse `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb()`/`rgba()` and
 * `hsl()`/`hsla()` (comma or space/slash syntax, percentages and angle units allowed).
 * Returns `undefined` for anything else (named colors, CSS variables, …).
 */
export function parseColor(color: string): Rgba | undefined {
	const trimmed = color.trim()

	const hex = HEX_RE.exec(trimmed)?.[1]
	if (hex) {
		const n = Number.parseInt(hex, 16)
		if (hex.length === 6) {
			return {
				r: (n >>> 16) & 0xff,
				g: (n >>> 8) & 0xff,
				b: n & 0xff,
				a: 1
			}
		}
		if (hex.length === 8) {
			return {
				r: (n >>> 24) & 0xff,
				g: (n >>> 16) & 0xff,
				b: (n >>> 8) & 0xff,
				a: (n & 0xff) / 255
			}
		}
		if (hex.length === 3) {
			return {
				r: ((n >>> 8) & 0xf) * 17,
				g: ((n >>> 4) & 0xf) * 17,
				b: (n & 0xf) * 17,
				a: 1
			}
		}
		return {
			r: ((n >>> 12) & 0xf) * 17,
			g: ((n >>> 8) & 0xf) * 17,
			b: ((n >>> 4) & 0xf) * 17,
			a: ((n & 0xf) * 17) / 255
		}
	}

	const fn = colorFunctionArgs(trimmed)
	return fn ? parseColorFunction(fn) : undefined
}

function toRgba(color: Rgba | string): Rgba {
	if (typeof color !== 'string') return color
	const parsed = parseColor(color)
	if (!parsed) throw new TypeError(`Unsupported color: ${color}`)
	return parsed
}

function byteHex(v: number): string {
	return clampByte(v).toString(16).padStart(2, '0')
}

/** `#rrggbb` (or `#rrggbbaa` with `alpha: true`). Throws on unparseable strings. */
export function toHex(
	color: Rgba | string,
	options: { alpha?: boolean | undefined } = {}
): string {
	const { r, g, b, a } = toRgba(color)
	const hex = `#${byteHex(r)}${byteHex(g)}${byteHex(b)}`
	return options.alpha ? `${hex}${byteHex(clampUnit(a) * 255)}` : hex
}

/** `rgb(r, g, b)`, or `rgba(r, g, b, a)` when translucent. Throws on unparseable strings. */
export function toRgbString(color: Rgba | string): string {
	const { r, g, b, a } = toRgba(color)
	const rr = clampByte(r)
	const gg = clampByte(g)
	const bb = clampByte(b)
	const alpha = clampUnit(a)
	return alpha < 1
		? `rgba(${rr}, ${gg}, ${bb}, ${alpha})`
		: `rgb(${rr}, ${gg}, ${bb})`
}

/** WCAG 2.x relative luminance (0 = black, 1 = white); alpha is ignored. */
export function relativeLuminance(color: Rgba | string): number {
	const { r, g, b } = toRgba(color)
	// sRGB channel to linear light, per the WCAG definition.
	const linear = (v: number) => {
		const c = clamp(v, 0, 255) / 255
		return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
	}
	return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

function ratioFromLuminance(la: number, lb: number): number {
	return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

/** WCAG contrast ratio between two colors, from 1 to 21. */
export function contrastRatio(a: Rgba | string, b: Rgba | string): number {
	return ratioFromLuminance(relativeLuminance(a), relativeLuminance(b))
}

/** Whichever of `light`/`dark` contrasts more with `background` (ties go to `light`). */
export function contrastText(
	background: Rgba | string,
	options: { light?: string | undefined; dark?: string | undefined } = {}
): string {
	const { light = '#ffffff', dark = '#000000' } = options
	const bgLum = relativeLuminance(background)
	const lightLum = light === '#ffffff' ? 1 : relativeLuminance(light)
	const darkLum = dark === '#000000' ? 0 : relativeLuminance(dark)
	return ratioFromLuminance(bgLum, lightLum) >=
		ratioFromLuminance(bgLum, darkLum)
		? light
		: dark
}

function mix(a: Rgba, b: Rgba, weight: number): Rgba {
	const t = clampUnit(weight)
	const at = (x: number, y: number) => x + (y - x) * t
	return {
		r: at(a.r, b.r),
		g: at(a.g, b.g),
		b: at(a.b, b.b),
		a: at(a.a, b.a)
	}
}

const hexOf = (color: Rgba) => toHex(color, { alpha: clampUnit(color.a) < 1 })

/** Blend `b` into `a` by `weight` (0 = `a`, 1 = `b`) as hex; alpha kept only when translucent. */
export function mixColors(
	a: Rgba | string,
	b: Rgba | string,
	weight: number
): string {
	return hexOf(mix(toRgba(a), toRgba(b), weight))
}

/** Darken toward black (`amount` < 0) or lighten toward white (> 0); `amount` in -1..1. Returns hex. */
export function shade(color: Rgba | string, amount: number): string {
	const base = toRgba(color)
	if (Number.isNaN(amount)) return hexOf(base)
	const v = amount < 0 ? 0 : 255
	return hexOf(mix(base, { r: v, g: v, b: v, a: base.a }, Math.abs(amount)))
}
