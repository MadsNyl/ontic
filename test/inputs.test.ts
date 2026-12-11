import { describe, expect, it } from "vitest"
import { f, sampleField } from "../src/index.ts"

describe("Schema-derived input samples (review F90)", () => {
  it("are cached per field, not per name: two fields under one key keep their own ranges", () => {
    const one = f.int({ min: 1, max: 1 })
    const five = f.int({ min: 5, max: 5 })
    expect(sampleField(one, "scheduleSession.capacity", 0, 3, 1)).toEqual([1])
    expect(sampleField(five, "scheduleSession.capacity", 0, 3, 1)).toEqual([5])
  })
})
