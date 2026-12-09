export type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false

export type Expect<T extends true> = T

export type IsAny<T> = 0 extends 1 & T ? true : false

export type NoAny<T> = {
	[K in keyof T]: [IsAny<T[K]>] extends [false] ? T[K] : never
}
