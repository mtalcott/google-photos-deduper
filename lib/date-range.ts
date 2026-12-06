import type { ScanSettings } from "./types"

export type DateRange = NonNullable<ScanSettings["dateRange"]>

export type DateRangePreset = "all" | "30d" | "6m" | "1y" | "3y" | "custom"

export const DATE_RANGE_PRESETS: ReadonlyArray<
  Exclude<DateRangePreset, "all" | "custom">
> = ["30d", "6m", "1y", "3y"]

export function formatLocalIsoDate(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

export function presetToDateRange(
  preset: Exclude<DateRangePreset, "all" | "custom">,
  now: Date = new Date()
): DateRange {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  switch (preset) {
    case "30d":
      d.setDate(d.getDate() - 30)
      break
    case "6m":
      d.setMonth(d.getMonth() - 6)
      break
    case "1y":
      d.setFullYear(d.getFullYear() - 1)
      break
    case "3y":
      d.setFullYear(d.getFullYear() - 3)
      break
  }
  return { from: formatLocalIsoDate(d) }
}

export function detectDateRangePreset(
  dateRange: DateRange | undefined,
  now: Date = new Date()
): DateRangePreset {
  const from = dateRange?.from?.trim() || ""
  const to = dateRange?.to?.trim() || ""
  if (!from && !to) return "all"
  if (!to && from) {
    for (const preset of DATE_RANGE_PRESETS) {
      if (presetToDateRange(preset, now).from === from) {
        return preset
      }
    }
  }
  return "custom"
}

export function isDateRangeValid(dateRange: DateRange | undefined): boolean {
  const from = dateRange?.from?.trim() || ""
  const to = dateRange?.to?.trim() || ""
  if (!from || !to) return true
  return from <= to
}

export function formatDateRangeSummary(
  dateRange: DateRange | undefined
): string | null {
  const from = dateRange?.from?.trim() || ""
  const to = dateRange?.to?.trim() || ""
  if (!from && !to) return null
  if (from && to) return `${from} – ${to}`
  if (from) return `From ${from}`
  return `Until ${to}`
}
