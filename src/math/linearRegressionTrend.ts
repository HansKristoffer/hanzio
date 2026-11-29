import { clamp } from './scale'

export type LinearRegression = {
	slope: number
	intercept: number
	/** Coefficient of determination (0..1). 1 when all values are equal (exact fit). */
	r2: number
	/** Fitted y for each index. */
	fitted: number[]
}

/**
 * Least-squares linear regression for y at x = 0, 1, …, n − 1.
 * Returns `null` if n < 2 or any input is non-finite.
 */
export function linearRegression(
	values: readonly number[]
): LinearRegression | null {
	const n = values.length
	if (n < 2) return null

	const first = values[0]!
	if (!Number.isFinite(first)) return null

	let sumY = first
	let allEqual = true
	for (let i = 1; i < n; i++) {
		const y = values[i]!
		if (!Number.isFinite(y)) return null
		if (y !== first) allEqual = false
		sumY += y
	}

	if (allEqual) {
		return {
			slope: 0,
			intercept: first,
			r2: 1,
			fitted: new Array<number>(n).fill(first)
		}
	}

	// Exact closed forms for x = 0..n-1 with centered sums to avoid cancellation.
	const meanX = (n - 1) / 2
	const meanY = sumY / n
	const sxx = (n * (n * n - 1)) / 12

	let sxy = 0
	let ssTot = 0
	for (let x = 0; x < n; x++) {
		const dy = values[x]! - meanY
		sxy += (x - meanX) * dy
		ssTot += dy * dy
	}

	const slope = sxy / sxx
	const intercept = meanY - slope * meanX
	if (!Number.isFinite(slope) || !Number.isFinite(intercept)) return null

	const fitted = new Array<number>(n)
	let ssRes = 0
	for (let x = 0; x < n; x++) {
		const f = intercept + slope * x
		fitted[x] = f
		const err = values[x]! - f
		ssRes += err * err
	}

	const rawR2 = ssTot === 0 ? 1 : 1 - ssRes / ssTot
	const r2 = Number.isFinite(rawR2) ? clamp(rawR2, 0, 1) : 0
	return { slope, intercept, r2, fitted }
}

/**
 * Fitted y for each index of `values` (see `linearRegression`), or [] if n < 2
 * or any input is non-finite.
 */
export function linearRegressionTrend(values: readonly number[]): number[] {
	return linearRegression(values)?.fitted ?? []
}
