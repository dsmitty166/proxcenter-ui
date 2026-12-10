// FORK contract: every hook the fork places in an upstream file is still
// there after a merge, and every hooked file keeps its upstream tests in the
// fork test run. Update HOOKS and FORK.md together.
import { describe, it, expect } from "vitest"
import fs from "node:fs"
import path from "node:path"

import { UPSTREAM_TESTS_OF_HOOKED_FILES } from "../testing/upstreamTests"

const SRC = path.resolve(import.meta.dirname, "..", "..")
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8")

const FORK_FETCH_IMPORT = /^import \{ forkOrchestratorFetch as fetch \} from "@\/fork\/orchestrator\/fetch"/m
const QUORUM_GUARD_IMPORT = /^import \{ forkQuorumGuard \} from "@\/fork\/autoBalance\/quorum"/m

// Every upstream source file (tests and the fork excluded), read once for the scans below.
// Reading the whole tree takes seconds on a busy runner: past vitest's 5 s default.
const SCAN_TIMEOUT = 60_000
let sources: Array<[string, string]> | null = null
function upstreamSources(): Array<[string, string]> {
  if (sources) return sources
  const out: Array<[string, string]> = []
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "fork") walk(p); continue }
      if (!/\.(ts|tsx|js|jsx)$/.test(e.name) || /\.test\./.test(e.name)) continue
      out.push([path.relative(SRC, p), fs.readFileSync(p, "utf8")])
    }
  }
  walk(SRC)
  sources = out
  return out
}

// `coveredBy`: for a hooked file upstream ships no test of, the fork test that
// exercises the hook's logic instead.
export const HOOKS: Array<{ file: string; must: RegExp[]; why: string; coveredBy?: string }> = [
  {
    file: "lib/license/features.ts",
    must: [/import \{ forkGrants \} from '@\/fork\/features'/, /export function effectiveHasFeature\([\s\S]*?\): boolean \{\s*if \(forkGrants\(status as any, id\)\) return true/],
    why: "every feature gate (UI and API) consults the fork first",
  },
  {
    file: "app/api/v1/license/status/route.ts",
    must: [/DEFAULT_COMMUNITY_STATUS = \{[\s\S]*?\.\.\.forkStatusFields\(\)/],
    why: "the browser learns which features the fork switches on",
  },
  {
    file: "lib/auth/ldap.ts",
    must: [/await forkLdapFetch\(`\$\{ORCHESTRATOR_URL\}\/api\/v1\/auth\/ldap\/authenticate`/],
    why: "sign-in binds in-process",
  },
  {
    file: "app/api/v1/auth/ldap/test/route.ts",
    must: [/await forkLdapFetch\(`\$\{ORCHESTRATOR_URL\}\/api\/v1\/auth\/ldap\/test`/],
    why: "the settings connection test runs in-process",
  },
  {
    file: "app/api/v1/auth/ldap/diagnose/route.ts",
    must: [/await forkLdapFetch\(`\$\{ORCHESTRATOR_URL\}\/api\/v1\/auth\/ldap\/lookup`/],
    why: "the settings user-lookup diagnostic runs in-process",
  },
  {
    file: "app/api/v1/compliance/frameworks/route.ts",
    must: [/forkGrants\(null, 'compliance'\) \? null : await requireEnterprise\(\)/],
    why: "compliance frameworks are reachable when switched on",
  },
  {
    file: "lib/auth/communitySuperAdmin.ts",
    must: [/export function isCommunityDeployment\(license: ServerLicense\): boolean \{[\s\S]{0,200}if \(forkGrants\(null, "rbac"\)\) return false/],
    why: "no blanket super-admin once roles exist",
  },
  {
    file: "app/(dashboard)/operations/task-center/page.jsx",
    must: [/import \{ forkEnterprise \} from '@\/fork\/license'/, /const \{ isEnterprise \} = forkEnterprise\(useLicense\(\), 'task_center'\)/],
    why: "the Task Center lists and acts on jobs when task_center is switched on",
    coveredBy: "src/fork/license.test.ts",
  },
  {
    file: "components/TasksFooter.tsx",
    must: [/import \{ forkEnterprise \} from '@\/fork\/license'/, /const \{ isEnterprise \} = forkEnterprise\(useLicense\(\), 'task_center'\)/],
    why: "the taskbar shows the same jobs as the Task Center",
  },
  {
    file: "app/(dashboard)/infrastructure/inventory/InventoryDetails.tsx",
    must: [/\{\(isEnterprise \|\| hasFeature\(Features\.GREEN_METRICS\)\) && !data\.isTemplate/],
    why: "the VM Green Score card shows when green_metrics is switched on",
    coveredBy: "src/fork/license.test.ts",
  },
  ...[
    "app/api/v1/orchestrator/host-drains/route.ts",
    "app/api/v1/orchestrator/host-drains/plan/route.ts",
    "app/api/v1/orchestrator/host-drains/[id]/route.ts",
    "app/api/v1/orchestrator/host-drains/[id]/cancel/route.ts",
  ].map(file => ({
    file,
    must: [FORK_FETCH_IMPORT],
    why: "host drains (maintenance evacuation) run in-process without the orchestrator",
  })),
  {
    file: "app/api/v1/orchestrator/jobs/route.ts",
    must: [FORK_FETCH_IMPORT],
    why: "the Task Center lists in-process drains and stops logging the missing orchestrator",
  },
  {
    file: "app/api/v1/connections/[id]/nodes/[node]/maintenance/route.ts",
    must: [QUORUM_GUARD_IMPORT, /const unsafe = enable \? await forkQuorumGuard\(conn, safeNode\) : null/],
    why: "entering maintenance is refused when a two-node cluster would lose quorum",
  },
  {
    file: "app/api/v1/connections/[id]/nodes/[node]/status/route.ts",
    must: [QUORUM_GUARD_IMPORT, /const unsafe = await forkQuorumGuard\(conn, node\)/],
    why: "reboot and shutdown are refused when a two-node cluster would lose quorum",
    coveredBy: "src/fork/contract/quorumGuard.test.ts",
  },
  {
    file: "app/api/v1/connections/[id]/nodes/[node]/upgrade/route.ts",
    must: [QUORUM_GUARD_IMPORT, /const unsafe = autoReboot \? await forkQuorumGuard\(conn, node\) : null/],
    why: "an update that reboots is refused when a two-node cluster would lose quorum",
  },
  {
    file: "app/api/v1/connections/[id]/nodes/[node]/upgrade/reboot/route.ts",
    must: [QUORUM_GUARD_IMPORT, /const unsafe = await forkQuorumGuard\(conn, node\)/],
    why: "the reboot after an update is refused when a two-node cluster would lose quorum",
  },
  {
    file: "app/(dashboard)/infrastructure/inventory/tabs/ClusterTabs.tsx",
    must: [/^import AutoBalanceCard from '@\/fork\/autoBalance\/AutoBalanceCard'/m, /<AutoBalanceCard key=\{`ab-\$\{clusterConnId\}`\} connId=\{clusterConnId\} onChanged=\{\(\) => loadClusterHa\(clusterConnId\)\} \/>/],
    why: "the Auto-balance card shows at the top of the cluster HA tab",
    coveredBy: "src/fork/autoBalance/AutoBalanceCard.test.tsx",
  },
  {
    file: "app/(dashboard)/infrastructure/inventory/InventoryTree.tsx",
    must: [
      /import \{ ClusterIconWithQDevice, QDeviceTreeItem, qdeviceSelection \} from '@\/fork\/qdevice\/ui'/,
      /if \(type === 'qdevice'\) return qdeviceSelection\(id\)/,
      /<ClusterIconWithQDevice connId=\{clu\.connId\} nodes=\{clu\.nodes\} \/>/,
      /<QDeviceTreeItem connId=\{clu\.connId\} \/>/,
    ],
    why: "the QDevice shows under its cluster, opens the Cluster tab, and turns the cluster amber when it does not vote",
    coveredBy: "src/fork/qdevice/ui.test.tsx",
  },
  {
    file: "app/(dashboard)/infrastructure/inventory/tabs/ClusterTabs.tsx",
    must: [
      /import \{ QDeviceNodeRow, QuorateLabel \} from '@\/fork\/qdevice\/ui'/,
      /<QuorateLabel connId=\{clusterConnId\} \/>/,
      /<QDeviceNodeRow connId=\{clusterConnId\} \/>/,
      // What the fork side relies on: the Cluster tab is index 11 (CLUSTER_CONFIG_TAB),
      // and QDeviceNodeRow repeats the node table's columns.
      /\{\/\* Onglet Cluster - Index 11 \*\/\}\s*\{clusterTab === 11 && \(/,
      /gridTemplateColumns: '2fr 0\.5fr 0\.9fr 0\.5fr 1\.3fr 1\.5fr'/,
    ],
    why: "the QDevice row in the node table, and the real quorum on the Summary tab",
    coveredBy: "src/fork/qdevice/ui.test.tsx",
  },
  {
    file: "app/(dashboard)/infrastructure/inventory/InventoryDetails.tsx",
    must: [
      /import \{ useOpenRequestedClusterTab \} from '@\/fork\/qdevice\/ui'/,
      // Right after the effect that resets the tab on a new selection: effects run in order.
      /setClusterTab\(0\)[\s\S]{0,1500}?\}, \[selection\?\.id\]\)\s*useOpenRequestedClusterTab\(selection, setClusterTab\)/,
    ],
    why: "the tree's QDevice row opens its cluster's Cluster tab",
    coveredBy: "src/fork/qdevice/ui.test.tsx",
  },
  {
    file: "lib/orchestrator/url.ts",
    must: [/const NO_ORCHESTRATOR = 'http:\/\/127\.0\.0\.1:2' \/\/ FORK: see FORK\.md/],
    why: "without an orchestrator, SSH commands fall back to ssh2 and host drains run in-process (fetch blocks port 1 itself)",
  },
]

describe("fork hooks are in place", () => {
  it.each(HOOKS.map(h => [h.file, h] as const))("%s", (_f, hook) => {
    const src = read(hook.file)
    for (const re of hook.must) expect(src, `${hook.file}: ${hook.why}`).toMatch(re)
  })

  it("no upstream LDAP call site still calls the orchestrator with plain fetch", () => {
    // Orchestrator calls only: the browser's fetch('/api/v1/auth/ldap/...') to our own API is fine.
    const offenders = upstreamSources()
      .filter(([, s]) => /[^.\w]fetch\(\s*`\$\{ORCHESTRATOR_URL\}\/api\/v1\/auth\/ldap\//.test(s))
      .map(([f]) => f)
    // A new upstream LDAP endpoint would land here: hook it, or the fork's LDAP breaks silently.
    expect(offenders).toEqual([])
  }, SCAN_TIMEOUT)

  it("every upstream call to the orchestrator's host drains goes through the fork fetch", () => {
    const offenders = upstreamSources()
      .filter(([, s]) => /\$\{ORCHESTRATOR_URL\}\/api\/v1\/host-drains/.test(s) && !FORK_FETCH_IMPORT.test(s))
      .map(([f]) => f)
    // A new upstream drain endpoint or caller lands here: hook it, or maintenance breaks on Community.
    expect(offenders).toEqual([])
  }, SCAN_TIMEOUT)

  it("every upstream route that reboots a node or enters maintenance asks the qdevice check", () => {
    const offenders = upstreamSources()
      .filter(([f]) => f.startsWith(path.join("app", "api")) && path.basename(f) === "route.ts")
      .filter(([, s]) => s.includes('asRoot("reboot")') || (s.includes("crm-command node-maintenance") && s.includes("executeSSH")))
      .filter(([, s]) => !s.includes("forkQuorumGuard("))
      .map(([f]) => f)
    // A new upstream route that takes a node down lands here: hook it, or a two-node cluster can lose quorum.
    expect(offenders).toEqual([])
  }, SCAN_TIMEOUT)

  it("every hooked file keeps its upstream tests in the fork run", () => {
    for (const { file, coveredBy } of HOOKS) {
      if (coveredBy) {
        expect(fs.existsSync(path.join(SRC, "..", coveredBy)), `${file}: ${coveredBy} is missing`).toBe(true)
        continue
      }
      const base = file.replace(/\.(ts|tsx|jsx)$/, "")
      const covered = UPSTREAM_TESTS_OF_HOOKED_FILES.some(g => {
        const glob = g.replace(/^src\//, "")
        if (glob.startsWith(`${base}.`)) return true // sibling test, e.g. ldap.test.ts
        return glob.includes("*") && file.startsWith(glob.split("*")[0]) // directory glob
      })
      expect(covered, `${file} has no upstream test in src/fork/testing/upstreamTests.ts`).toBe(true)
    }
  })
})
