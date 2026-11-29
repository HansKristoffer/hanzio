import { expect, test } from 'bun:test'
import { sum } from './sum'

test('sum adds numbers and counts nullish values as 0, like sumBy', () => {
	expect(sum([1, 2, 3.5])).toBe(6.5)
	expect(sum([])).toBe(0)
	expect(sum([1, null, undefined, 2])).toBe(3)
	expect(sum(new Map([['a', 2]]).values())).toBe(2)
	expect(sum([1, Number.NaN])).toBeNaN()

	function _rejectsNonNumbers() {
		// @ts-expect-error strings are not summed
		sum(['1'])
	}
})
