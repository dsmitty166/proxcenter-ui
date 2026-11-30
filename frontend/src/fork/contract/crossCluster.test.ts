// FORK contract: cross-cluster migration works on Community once
// `cross_cluster_migration` is switched on. It needs no hook in upstream code,
// only that upstream keeps gating it on the feature (which goes through the
// fork's effectiveHasFeature hook) and keeps its Community fallbacks for the
// two orchestrator calls on the way. A clean merge that changes either must
// fail here rather than leave a dead tab or a broken migration.
import { describe, it, expect, vi } from "vitest"
import fs from "node:fs"
import path from "node:path"

const SRC = path.resolve(import.meta.dirname, "..", "..")
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8")

const REMOTE_MIGRATE_ROUTES = "app/api/v1/connections/[id]/guests/[type]/[node]/[vmid]/remote-migrate"
const MIGRATION_LIBS = [
  "lib/migration/crossClusterMigrate.ts",
  "lib/migration/cross-cluster-watcher.ts",
  "lib/migration/ccm-prereqs.ts",
  "lib/migration/tunnelVersion.ts",
  "lib/migration/remoteMigrateEndpoint.ts",
]

function sourceFiles(rel: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(path.relative(SRC, p))
    }
  }
  walk(path.join(SRC, rel))
  return out
}

vi.mock("@/lib/orchestrator/client", () => ({
  getOrchestratorClient: () => ({
    getReplicationJobs: async () => { throw new TypeError("fetch failed") },
  }),
}))

describe("cross-cluster migration on Community", () => {
  it("the Migrate dialog gates its cross-cluster tab on the feature", () => {
    expect(read("components/MigrateVmDialog.tsx")).toMatch(/hasFeature\(Features\.CROSS_CLUSTER_MIGRATION\)/)
  })

  it("nothing on its path gates on the Enterprise edition", () => {
    const files = [...sourceFiles(REMOTE_MIGRATE_ROUTES), ...sourceFiles("lib/migration/sharedHandover"), ...MIGRATION_LIBS]
    expect(files.length).toBeGreaterThan(MIGRATION_LIBS.length)
    const offenders = files.filter(f => /requireEnterprise\(|isEnterpriseEdition\(|edition\s*===?\s*['"]enterprise/.test(read(f)))
    // An edition gate here ignores the fork switch: hook it like compliance/frameworks.
    expect(offenders).toEqual([])
  })

  it("post-migration SSH cleanup falls back to direct SSH without the orchestrator", () => {
    const src = read("lib/migration/cross-cluster-watcher.ts")
    expect(src).toMatch(/\/api\/v1\/ssh\/exec[\s\S]*?catch[\s\S]*?return executeSSHDirect\(/)
  })

  it("the Site Recovery preflight warning stays silent without the orchestrator", async () => {
    const { findSiteRecoveryJobsForGuest } = await import("@/lib/migration/ccm-prereqs")
    await expect(findSiteRecoveryJobsForGuest("c1", 100)).resolves.toEqual([])
  })
})
