// FORK contract: the "switch only" features keep working on Community after an
// upstream merge. Each runs in this frontend and is gated on its feature id,
// which the fork's effectiveHasFeature hook answers. A merge that moves one of
// them to an edition gate, or makes it depend on the orchestrator without a
// fallback, must fail here rather than leave a dead page.
import { describe, it, expect } from "vitest"
import fs from "node:fs"
import path from "node:path"

import { SUPPORTED_FORK_FEATURES } from "../config"

const SRC = path.resolve(import.meta.dirname, "..", "..")
const ROOT = path.resolve(SRC, "..", "..")
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8")

function sourceFiles(rel: string): string[] {
  const abs = path.join(SRC, rel)
  if (fs.statSync(abs).isFile()) return [rel]
  const out: string[] = []
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(ts|tsx|js|jsx)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(path.relative(SRC, p).split(path.sep).join("/"))
    }
  }
  walk(abs)
  return out
}

// API routes and libraries behind each switch.
const SERVER: Record<string, string[]> = {
  vmware_migration: ["app/api/v1/migrations"],
  multi_tenancy: ["app/api/v1/tenants", "app/api/v1/admin/vdcs", "app/api/v1/admin/evpn-zones", "app/api/v1/admin/tenant-networks", "app/api/v1/vdcs"],
  white_label: ["app/api/v1/settings/branding", "lib/branding"],
  platform_status: ["app/api/v1/system/status"],
  ai_insights: ["app/api/v1/ai", "app/api/v1/settings/ai"],
  ai_actions: ["app/api/v1/settings/ai-actions"],
  green_metrics: ["app/api/v1/resources"],
  api_access: ["app/api/v1/settings/api-tokens"],
  showback: ["app/api/v1/admin/showback", "lib/vdc/showback"],
}

// Pages and tabs behind each switch. An `isEnterprise` (edition) check in one
// of them ignores the switch: hook it with forkEnterprise() as the Task Center.
const UI: Record<string, string[]> = {
  multi_tenancy: ["components/settings/TenantsTab.tsx", "components/settings/VdcTab.tsx"],
  white_label: ["components/settings/WhiteLabelTab.tsx"],
  platform_status: ["components/settings/platform/PlatformStatusTab.tsx"],
  green_metrics: ["app/(dashboard)/infrastructure/resources/page.tsx"],
  api_access: ["components/settings/api-tokens/ApiTokensTab.tsx"],
  showback: ["components/settings/VdcShowbackSection.tsx"],
  "(settings page)": ["app/(dashboard)/settings/page.jsx"],
}

const ORCHESTRATOR_CALL = /getOrchestratorClient\(|\$\{ORCHESTRATOR_URL\}|orchestratorFetch\(/
const EDITION_GATE = /requireEnterprise\(\)|isEnterpriseEdition\(/

// Orchestrator calls on these paths that are known to fail soft on Community.
const SOFT_ORCHESTRATOR_CALLS: Record<string, RegExp> = {
  // R14 retarget of a DRS action: unreachable reads as "missing", and a DRS
  // action is never proposed without the orchestrator anyway.
  "app/api/v1/ai/actions/execute/route.ts": /getOrchestratorClient\(\)\.getRecommendations\(false\)\.catch\(\(\) => null\)/,
}

describe("switch-only features", () => {
  it("are all accepted by the fork switch", () => {
    for (const id of Object.keys(SERVER)) expect(SUPPORTED_FORK_FEATURES as readonly string[], id).toContain(id)
  })

  it.each(Object.entries(SERVER))("%s: no edition gate on its server side", (_id, dirs) => {
    const offenders = dirs.flatMap(sourceFiles).filter(f => EDITION_GATE.test(read(f)))
    expect(offenders).toEqual([])
  })

  it.each(Object.entries(SERVER))("%s: no hard orchestrator dependency on its routes", (_id, dirs) => {
    const offenders = dirs.flatMap(sourceFiles).filter(f => {
      const src = read(f)
      if (!ORCHESTRATOR_CALL.test(src)) return false
      const soft = SOFT_ORCHESTRATOR_CALLS[f]
      return !soft || !soft.test(src)
    })
    expect(offenders).toEqual([])
  })

  it.each(Object.entries(UI))("%s: its UI gates on the feature, not on the edition", (_id, files) => {
    const offenders = files.filter(f => /\bisEnterprise\b/.test(read(f)))
    expect(offenders).toEqual([])
  })

  it("vmware_migration: remote commands fall back to direct SSH when the orchestrator is not there", () => {
    expect(read("lib/ssh/exec.ts")).toMatch(/if \(!isOrchestratorNotReachedError\(err\)\)[\s\S]*?\/\/ 2\. Fallback: direct ssh2/)
  })

  it("showback: the vDC tab shows its section on the showback feature, not on the edition", () => {
    expect(read("components/settings/VdcTab.tsx")).toMatch(/hasFeature\(Features\.SHOWBACK\)/)
  })

  it("showback: values the stored usage history, never Proxmox", () => {
    const offenders = sourceFiles("lib/vdc/showback").filter(f => /@\/lib\/proxmox\b|pveFetch\(/.test(read(f)))
    expect(offenders).toEqual([])
  })

  it("platform_status: reports the orchestrator only when one is configured", () => {
    expect(read("lib/platform/status.ts")).toMatch(/isOrchestratorConfigured\(\) \? 'enterprise' : 'community'/)
  })
})

describe("compose default", () => {
  const compose = fs.readFileSync(path.join(ROOT, "docker-compose.fork.yml"), "utf8")
  const defaults = (compose.match(/PROXCENTER_FORK_FEATURES:-([^}]*)\}/)?.[1] ?? "").split(",")

  it("switches on every supported feature except oidc and api_access", () => {
    const expected = SUPPORTED_FORK_FEATURES.filter(id => id !== "oidc" && id !== "api_access")
    expect([...defaults].sort()).toEqual([...expected].sort())
  })

  it("leaves api_access off: upstream sells it as a separate add-on", () => {
    expect(defaults).not.toContain("api_access")
  })
})
