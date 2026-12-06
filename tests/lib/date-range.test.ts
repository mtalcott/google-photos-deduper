import { describe, expect, it } from "vitest"
import {
  detectDateRangePreset,
  formatDateRangeSummary,
  formatLocalIsoDate,
  isDateRangeValid,
  presetToDateRange
} from "../../lib/date-range"

describe("formatLocalIsoDate", () => {
  it("formats local year, month, and day with zero padding", () => {
    expect(formatLocalIsoDate(new Date(2026, 0, 5))).toBe("2026-01-05")
    expect(formatLocalIsoDate(new Date(2026, 11, 6))).toBe("2026-12-06")
  })
})

describe("presetToDateRange", () => {
  const now = new Date(2026, 5, 15, 14, 30) // 2026-06-15

  it("computes 30d preset", () => {
    expect(presetToDateRange("30d", now)).toEqual({ from: "2026-05-16" })
  })

  it("computes 6m preset", () => {
    expect(presetToDateRange("6m", now)).toEqual({ from: "2025-12-15" })
  })

  it("computes 1y preset", () => {
    expect(presetToDateRange("1y", now)).toEqual({ from: "2025-06-15" })
  })

  it("computes 3y preset", () => {
    expect(presetToDateRange("3y", now)).toEqual({ from: "2023-06-15" })
  })
})

describe("detectDateRangePreset", () => {
  const now = new Date(2026, 5, 15)

  it("returns 'all' when undefined or empty", () => {
    expect(detectDateRangePreset(undefined, now)).toBe("all")
    expect(detectDateRangePreset({}, now)).toBe("all")
    expect(detectDateRangePreset({ from: "", to: "" }, now)).toBe("all")
  })

  it("detects matching relative presets", () => {
    expect(detectDateRangePreset({ from: "2026-05-16" }, now)).toBe("30d")
    expect(detectDateRangePreset({ from: "2025-12-15" }, now)).toBe("6m")
    expect(detectDateRangePreset({ from: "2025-06-15" }, now)).toBe("1y")
    expect(detectDateRangePreset({ from: "2023-06-15" }, now)).toBe("3y")
  })

  it("returns 'custom' when 'to' is set or 'from' does not match a preset", () => {
    expect(
      detectDateRangePreset({ from: "2025-06-15", to: "2026-06-15" }, now)
    ).toBe("custom")
    expect(detectDateRangePreset({ to: "2025-01-01" }, now)).toBe("custom")
    expect(detectDateRangePreset({ from: "2024-02-01" }, now)).toBe("custom")
  })
})

describe("isDateRangeValid", () => {
  it("accepts undefined, empty, and open-ended ranges", () => {
    expect(isDateRangeValid(undefined)).toBe(true)
    expect(isDateRangeValid({})).toBe(true)
    expect(isDateRangeValid({ from: "2025-01-01" })).toBe(true)
    expect(isDateRangeValid({ to: "2025-12-31" })).toBe(true)
  })

  it("accepts equal or ascending bounds", () => {
    expect(isDateRangeValid({ from: "2025-06-15", to: "2025-06-15" })).toBe(
      true
    )
    expect(isDateRangeValid({ from: "2025-01-01", to: "2025-12-31" })).toBe(
      true
    )
  })

  it("rejects inverted bounds", () => {
    expect(isDateRangeValid({ from: "2026-01-01", to: "2025-12-31" })).toBe(
      false
    )
  })
})

describe("formatDateRangeSummary", () => {
  it("returns null when no bounds are set", () => {
    expect(formatDateRangeSummary(undefined)).toBeNull()
    expect(formatDateRangeSummary({})).toBeNull()
  })

  it("formats single-sided and two-sided ranges", () => {
    expect(formatDateRangeSummary({ from: "2025-01-01" })).toBe(
      "From 2025-01-01"
    )
    expect(formatDateRangeSummary({ to: "2025-12-31" })).toBe(
      "Until 2025-12-31"
    )
    expect(
      formatDateRangeSummary({ from: "2025-01-01", to: "2025-12-31" })
    ).toBe("2025-01-01 – 2025-12-31")
  })
})
