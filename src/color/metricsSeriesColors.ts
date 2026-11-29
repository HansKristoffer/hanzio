import { clamp, lerp, normalize } from '../math/scale'
import { colorFunctionArgs, parseColor, parseColorFunction } from './contrast'

/**
 * Stable series color assignment: the same hash + collision strategy maps a
 * label to the same palette slot index on every platform.
 */

/** Default palette slot count. */
export const METRICS_SERIES_PALETTE_SIZE = 10

function assertPaletteSize(paletteSize: number): void {
	if (!Number.isInteger(paletteSize) || paletteSize < 1) {
		throw new RangeError(
			`paletteSize must be a positive integer, received ${String(paletteSize)}`
		)
	}
}

/**
 * FNV-1a 32-bit hash: a stable palette index for a string key.
 */
export function hashStringToColorIndex(
	str: string,
	paletteSize = METRICS_SERIES_PALETTE_SIZE
): number {
	assertPaletteSize(paletteSize)
	let hash = 2166136261
	for (let i = 0; i < str.length; i++) {
		hash ^= str.charCodeAt(i)
		hash = Math.imul(hash, 16777619)
	}
	return Math.abs(hash) % paletteSize
}

/** Stable pick from `palette` for `seed` (same seed → same item). Throws on an empty palette. */
export function pickFromPalette<T>(seed: string, palette: readonly T[]): T {
	if (palette.length === 0) throw new RangeError('palette is empty')
	return palette[hashStringToColorIndex(seed, palette.length)]!
}

function circularHueDistance(
	a: number,
	b: number,
	paletteSize: number
): number {
	const diff = Math.abs(a - b)
	return Math.min(diff, paletteSize - diff)
}

function pickMaxMinDistanceSlot(
	counts: Int32Array,
	minCount: number,
	paletteSize: number
): number {
	let best = -1
	let bestScore = -1
	for (let cand = 0; cand < paletteSize; cand++) {
		if (counts[cand] !== minCount) continue
		let minD = paletteSize
		for (let u = 0; u < paletteSize; u++) {
			if (counts[u]! > minCount) {
				const d = circularHueDistance(cand, u, paletteSize)
				if (d < minD) minD = d
			}
		}
		if (minD > bestScore) {
			bestScore = minD
			best = cand
		}
	}
	return best === -1 ? 0 : best
}

/**
 * Prefer human-visible label so charts and tables agree on the same color key.
 */
export function seriesColorKey(
	label: string | null | undefined,
	key: string
): string {
	const fromLabel = label?.trim()
	if (fromLabel) return fromLabel
	return key.trim() || key
}

/**
 * Map each distinct key to a palette index (hash preference, then max-min circular spacing).
 */
export function resolveSeriesColorMap(
	keys: readonly string[],
	paletteSize = METRICS_SERIES_PALETTE_SIZE
): Map<string, number> {
	assertPaletteSize(paletteSize)
	const result = new Map<string, number>()
	const uniqueKeys = [...new Set(keys)]
	const counts = new Int32Array(paletteSize)
	let usedCount = 0

	const entries = uniqueKeys.map((key) => ({
		key,
		preferred: hashStringToColorIndex(key, paletteSize)
	}))

	for (const entry of entries) {
		if (counts[entry.preferred] === 0) {
			result.set(entry.key, entry.preferred)
			counts[entry.preferred] = 1
			usedCount++
		}
	}

	let minCount = usedCount === paletteSize ? 1 : 0
	let atMinCount =
		usedCount === paletteSize ? paletteSize : paletteSize - usedCount

	for (const entry of entries) {
		if (result.has(entry.key)) continue
		const idx =
			counts[entry.preferred] === minCount
				? entry.preferred
				: pickMaxMinDistanceSlot(counts, minCount, paletteSize)
		result.set(entry.key, idx)
		counts[idx] = minCount + 1
		atMinCount--
		if (atMinCount === 0) {
			minCount++
			atMinCount = paletteSize
		}
	}

	return result
}

export type ResolveColorsByKeysResult = {
	getColor: (key: string) => string
	getHoverColor: (key: string) => string
}

/**
 * Resolve stable colors per key using palette index → RGB/CSS from the caller.
 */
export function createResolveColorsByKeys(
	keys: readonly string[],
	getSeriesColor: (index: number) => string,
	getSeriesHoverColor: (index: number) => string,
	paletteSize = METRICS_SERIES_PALETTE_SIZE
): ResolveColorsByKeysResult {
	const colorMap = resolveSeriesColorMap(keys, paletteSize)
	const indexOf = (key: string) =>
		colorMap.get(key) ?? hashStringToColorIndex(key, paletteSize)
	return {
		getColor: (key: string) => getSeriesColor(indexOf(key)),
		getHoverColor: (key: string) => getSeriesHoverColor(indexOf(key))
	}
}

/**
 * Apply `alpha` (0..1) to a color, replacing any existing alpha.
 *
 * - `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa` → `rgba(r, g, b, a)` (works in React Native)
 * - `rgb()`/`rgba()`/`hsl()`/`hsla()`, comma or space syntax → `rgba(…)` / `hsla(…)`
 * - anything else (CSS variables, named colors, `oklch()`, …) →
 *   `color-mix(in srgb, <color> <alpha*100>%, transparent)` (web only)
 */
export function withAlpha(color: string, alpha: number): string {
	const trimmed = color.trim()
	const a = Number.isNaN(alpha) ? 0 : clamp(alpha, 0, 1)

	if (trimmed.startsWith('#')) {
		const rgba = parseColor(trimmed)
		if (rgba) return `rgba(${rgba.r}, ${rgba.g}, ${rgba.b}, ${a})`
	} else {
		const fn = colorFunctionArgs(trimmed)
		const rgba = fn && parseColorFunction(fn)
		if (fn && rgba) {
			if (fn.name === 'hsl') {
				const [h = '', s = '', l = ''] = fn.args
				const sat = s.endsWith('%') ? s : `${s}%`
				const light = l.endsWith('%') ? l : `${l}%`
				return `hsla(${h}, ${sat}, ${light}, ${a})`
			}
			return `rgba(${rgba.r}, ${rgba.g}, ${rgba.b}, ${a})`
		}
	}

	const pct = Number((a * 100).toFixed(4))
	return `color-mix(in srgb, ${trimmed} ${pct}%, transparent)`
}

/**
 * Heatmap cell background from normalized value intensity.
 */
export function getHeatmapCellStyle(params: {
	value: number | null | undefined
	min: number
	max: number
	baseColor: string
	neutralColor?: string | undefined
	minAlpha?: number | undefined
	maxAlpha?: number | undefined
}): { backgroundColor?: string } {
	const {
		value,
		min,
		max,
		baseColor,
		neutralColor,
		minAlpha = 0.08,
		maxAlpha = 0.78
	} = params

	if (value === null || value === undefined || Number.isNaN(value)) {
		return {}
	}

	if (!Number.isFinite(min) || !Number.isFinite(max)) {
		return {}
	}

	if (max <= min) {
		return {
			backgroundColor: withAlpha(neutralColor ?? baseColor, 0.32)
		}
	}

	return {
		backgroundColor: withAlpha(
			baseColor,
			lerp(minAlpha, maxAlpha, normalize(value, min, max))
		)
	}
}
