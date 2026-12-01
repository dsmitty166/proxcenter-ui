import { describe, it, expect, vi, afterEach } from "vitest"

import { forkEnterprise } from "./license"
import { effectiveHasFeature, Features } from "@/lib/license/features"

// The value upstream's useLicense() gives a Community install, with the fork's
// status field when features are switched on.
function communityLicense(forkFeatures?: string[]) {
  const status = { licensed: false, expired: false, edition: "community", options: [], ...(forkFeatures ? { fork_features: forkFeatures } : {}) }
  return { isEnterprise: false, loading: false, hasFeature: (id: string) => effectiveHasFeature(status as any, id) }
}

afterEach(() => vi.unstubAllGlobals())

describe("forkEnterprise (hook of the Task Center page and taskbar)", () => {
  it("leaves a plain Community install alone", () => {
    vi.stubGlobal("window", {})
    expect(forkEnterprise(communityLicense(), Features.TASK_CENTER).isEnterprise).toBe(false)
  })

  it("opens the edition gate when the page's feature is switched on, and only that one", () => {
    vi.stubGlobal("window", {})
    const license = communityLicense(["task_center"])
    expect(forkEnterprise(license, Features.TASK_CENTER).isEnterprise).toBe(true)
    expect(forkEnterprise(license, Features.REPORTS).isEnterprise).toBe(false)
  })

  it("keeps every other field of the license value", () => {
    const license = { isEnterprise: false, loading: true, hasFeature: () => true }
    expect(forkEnterprise(license, "task_center")).toMatchObject({ isEnterprise: true, loading: true })
  })

  it("never closes a real Enterprise edition", () => {
    const license = { isEnterprise: true, hasFeature: () => false }
    expect(forkEnterprise(license, "task_center")).toBe(license)
  })

  it("tolerates a license value without hasFeature (upstream test mocks)", () => {
    expect(forkEnterprise({ isEnterprise: false }, "task_center").isEnterprise).toBe(false)
  })
})

describe("Green Score card condition in InventoryDetails", () => {
  // The hook is `(isEnterprise || hasFeature(Features.GREEN_METRICS))`.
  const shows = (license: ReturnType<typeof communityLicense>) => license.isEnterprise || license.hasFeature(Features.GREEN_METRICS)

  it("shows on Community only when green_metrics is switched on", () => {
    vi.stubGlobal("window", {})
    expect(shows(communityLicense())).toBe(false)
    expect(shows(communityLicense(["green_metrics"]))).toBe(true)
    expect(shows(communityLicense(["task_center"]))).toBe(false)
  })
})
