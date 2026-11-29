/** Adds up numbers; `null`/`undefined` count as 0, like `sumBy`. */
export function sum(numbers: Iterable<number | null | undefined>): number {
	let total = 0
	for (const value of numbers) total += value ?? 0
	return total
}
