/**
 * Component tests for ScanConfig — smart-mode time window (PR #121).
 *
 * Covers the `formatWindow` label formatter (s / m / h / d / w boundaries) and
 * the time-window ToggleButtonGroup, which is only shown in smart mode and
 * drives `onSettingsChange({ smartWindowSec })`.
 */
import { describe, it, expect, vi } from "vitest"
import { render, screen, fireEvent } from "@testing-library/react"
import { ThemeProvider, createTheme } from "@mui/material/styles"
import { ScanConfig } from "../../components/ScanConfig"
import type { ScanSettings } from "../../lib/types"

// ============================================================
// Helpers
// ============================================================

const theme = createTheme()

function renderConfig(settings: Partial<ScanSettings> = {}) {
  const onSettingsChange = vi.fn()
  const full: ScanSettings = {
    similarityThreshold: 0.99,
    scanMode: "smart",
    smartWindowSec: 1,
    ...settings,
  }
  render(
    <ThemeProvider theme={theme}>
      <ScanConfig
        settings={full}
        onSettingsChange={onSettingsChange}
        onStartScan={vi.fn()}
        hasGptk={true}
      />
    </ThemeProvider>
  )
  return { onSettingsChange }
}

// ============================================================
// formatWindow — label formatting via the rendered "Time window:" line
// ============================================================

describe("ScanConfig — time window label (formatWindow)", () => {
  // [smartWindowSec, expected label suffix]
  const cases: [number, string][] = [
    [1, "1s"],
    [59, "59s"],
    [60, "1m"],
    [120, "2m"],
    [3600, "1h"],
    [7200, "2h"],
    [86400, "1d"],
    [172800, "2d"],
    [604800, "1w"],
    [1209600, "2w"],
  ]

  for (const [sec, label] of cases) {
    it(`formats ${sec}s as "${label}"`, () => {
      renderConfig({ smartWindowSec: sec })
      expect(screen.getByText(/Time window:/)).toHaveTextContent(
        `Time window: ${label}`
      )
    })
  }

  it("falls back to 1s when smartWindowSec is undefined", () => {
    renderConfig({ smartWindowSec: undefined })
    expect(screen.getByText(/Time window:/)).toHaveTextContent("Time window: 1s")
  })
})

// ============================================================
// Time window toggle — only shown in smart mode, fires onSettingsChange
// ============================================================

describe("ScanConfig — time window toggle", () => {
  it("emits the selected window in seconds when a button is clicked", () => {
    // smartWindowSec=1 → the "Time window:" label reads "1s", so the "1m"
    // text uniquely identifies the toggle button (not the label).
    const { onSettingsChange } = renderConfig({ smartWindowSec: 1 })
    fireEvent.click(screen.getByText("1m"))
    expect(onSettingsChange).toHaveBeenCalledWith({ smartWindowSec: 60 })
  })

  it("maps the 1w button to 604800 seconds", () => {
    const { onSettingsChange } = renderConfig({ smartWindowSec: 1 })
    fireEvent.click(screen.getByText("1w"))
    expect(onSettingsChange).toHaveBeenCalledWith({ smartWindowSec: 604800 })
  })

  it("does not render the time window control in full-scan mode", () => {
    renderConfig({ scanMode: "full" })
    expect(screen.queryByText(/Time window:/)).not.toBeInTheDocument()
  })
})


// ============================================================
// Date range filter — presets, custom inputs, and validation
// ============================================================

describe("ScanConfig — date range", () => {
  function expandMoreOptions() {
    fireEvent.click(screen.getByText(/More options/))
  }

  it("defaults to 'All' with date inputs hidden", () => {
    renderConfig()
    expandMoreOptions()
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute(
      "aria-pressed",
      "true"
    )
    expect(screen.queryByLabelText("From")).not.toBeInTheDocument()
    expect(screen.queryByLabelText("To")).not.toBeInTheDocument()
    expect(screen.getByText("More options")).toBeInTheDocument()
  })

  it("emits a relative dateRange when a preset button is clicked", () => {
    const { onSettingsChange } = renderConfig()
    expandMoreOptions()
    fireEvent.click(screen.getByRole("button", { name: "1y" }))
    expect(onSettingsChange).toHaveBeenCalledWith({
      dateRange: { from: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) },
    })
  })

  it("reveals From and To inputs when Custom is clicked and emits changes", () => {
    const { onSettingsChange } = renderConfig()
    expandMoreOptions()
    fireEvent.click(screen.getByRole("button", { name: "Custom" }))

    const fromInput = screen.getByLabelText("From")
    const toInput = screen.getByLabelText("To")
    fireEvent.change(fromInput, { target: { value: "2024-01-01" } })
    expect(onSettingsChange).toHaveBeenCalledWith({
      dateRange: { from: "2024-01-01", to: undefined },
    })

    fireEvent.change(toInput, { target: { value: "2024-12-31" } })
    expect(onSettingsChange).toHaveBeenCalledWith({
      dateRange: { from: undefined, to: "2024-12-31" },
    })
  })

  it("clears dateRange when All is clicked", () => {
    const { onSettingsChange } = renderConfig({
      dateRange: { from: "2024-01-01" },
    })
    expandMoreOptions()
    fireEvent.click(screen.getByRole("button", { name: "All" }))
    expect(onSettingsChange).toHaveBeenCalledWith({ dateRange: undefined })
  })

  it("shows an error and disables Scan Library when from > to", () => {
    renderConfig({
      dateRange: { from: "2025-06-20", to: "2025-06-10" },
    })
    expect(
      screen.getByText("Start date must be on or before end date.")
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: /Scan Library/ })
    ).toBeDisabled()
  })

  it("shows the active date range summary in the More options header", () => {
    renderConfig({
      dateRange: { from: "2024-01-01", to: "2024-12-31" },
    })
    expect(
      screen.getByText("More options · 2024-01-01 – 2024-12-31")
    ).toBeInTheDocument()
  })
})
