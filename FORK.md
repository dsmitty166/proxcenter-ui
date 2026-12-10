# ProxCenter Community fork

This repository is derived from [adminsyspro/proxcenter-ui](https://github.com/adminsyspro/proxcenter-ui), the AGPL-3.0 Community Edition of ProxCenter. It adds a few features that upstream reserves for the Enterprise Edition, re-implemented here as open code. It does not need to be a GitHub "fork": it shares upstream's git history and pulls from upstream's URL, so it works the same in a plain private or internal repository.

It is built so that **upstream releases merge in cleanly**: the fork's code lives in its own files, and upstream files carry only a handful of one-line hooks, each marked `// FORK:`.

## What the fork adds

| Feature id | What you get | How |
|---|---|---|
| `ldap` | LDAP / Active Directory sign-in, the settings page, its connection test and user-lookup diagnostic | Upstream's LDAP code is all in the open frontend except the directory bind, which it sends to the closed-source Go orchestrator. The fork answers those three orchestrator calls in-process with [`ldapts`](https://github.com/ldapts/ldapts) (`frontend/src/fork/ldap/`). Group allow-lists, group → role mapping, lockout, audit and the UI are upstream's, unchanged. |
| `rbac` | Roles page and role picker; LDAP group → role mapping takes effect | Feature switch only. Also withdraws Community's blanket "every new user is super-admin" grant, since roles are now assigned. |
| `oidc` | OIDC / SSO sign-in and settings | Feature switch only (upstream's OIDC runs entirely in the frontend). |
| `syslog_forwarding` | Audit log forwarding to syslog / SIEM | Feature switch only. |
| `compliance` | Compliance page: hardening checks and ISO 27001 / NIST 800-171 / CMMC framework assessments | Feature switch. The PDF report download stays unavailable: it needs upstream's WeasyPrint service. |
| `cross_cluster_migration` | The Cross-cluster tab of the Migrate dialog: move a VM or a container to another connected Proxmox cluster (Proxmox `remote_migrate`), its preflight checks, and the no-copy handover over shared storage | Feature switch only. Upstream gates it in the dialog alone; the `remote-migrate` routes talk to Proxmox directly. Two orchestrator calls on the way have Community fallbacks: with SSH configured on the source connection, the post-migration cleanup (unlock, then delete the source) falls back to direct SSH; without it, the Proxmox task deletes the source itself (`delete=1`) and ProxCenter removes what it leaves behind (pool, ACLs, firewall, backup jobs) through the API. The Site Recovery warning in the preflight stays silent. Proxmox's own requirements apply (the target connection's API token is handed to `remote_migrate`; the dialog's preflight reports the rest). |
| `vmware_migration` | Import from VMware ESXi/vCenter, XCP-ng, Hyper-V and Nutanix into Proxmox, cold, live and warm, single and in batches | Feature switch only. The pipelines run in this frontend over SSH; their remote commands fall back to direct SSH when there is no orchestrator. The target nodes need virt-v2v, nbdkit and guestfs-tools (the preflight checks), warm migration needs VDDK. |
| `multi_tenancy` | Tenants, vDCs, EVPN zones and tenant networks; tenant-scoped users and roles | Feature switch only. |
| `white_label` | Your logo, name and colours | Feature switch only. |
| `platform_status` | Settings tab: health and history of the ProxCenter installation itself | Feature switch only. Leave `ORCHESTRATOR_URL` unset (as upstream's Community compose does), or the page reports a missing orchestrator as down. |
| `ai_insights` | AI assistant and chat, AI readings on the resources page | Feature switch only. Needs your AI provider key (OpenAI, Anthropic) or an Ollama URL in Settings. Chat tools about DRS, change tracking or CVEs answer "not available". |
| `ai_actions` | The assistant proposes actions (start, stop, snapshot, migrate, add to a backup job, maintenance) that you approve | Feature switch only; with `ai_insights`. "Apply a DRS recommendation" is never proposed: DRS needs the orchestrator. |
| `green_metrics` | Resources page (energy, CO₂, cost, forecasts, optimisation plan) and the Green Score of each VM | Feature switch, plus a hook for the Green Score card, which upstream gates on the edition. The PDF export stays unavailable: it needs upstream's WeasyPrint service. |
| `task_center` | Task Center page and the jobs of the taskbar: VMware and other import jobs, with their logs and cancel | Feature switch, plus two hooks: upstream gates the job list on the edition. Rolling updates, DRS, drains and replication jobs never appear (orchestrator). |
| `showback` | vDC showback: a Showback tab in Settings → vDC that prices what each vDC was allocated (vCPU, RAM, disk, guests) with your price grid (default prices, a price per storage, a negotiated price per vDC), month by month, with FOCUS 1.4 and CSV exports | Feature switch only; with `multi_tenancy`, whose vDC settings hold the tab. It values the usage history this frontend already samples, never Proxmox or the orchestrator. Pulling the report or the exports with an API token (`reports:read`) also needs `api_access`. |
| `api_access` | Public API: scoped service-account tokens for monitoring and automation | Feature switch only. **Off by default**, even in `docker-compose.fork.yml`: upstream sells it as a separate add-on. Add it to `PROXCENTER_FORK_FEATURES` yourself. Tokens can only reach what runs in this frontend. |
Features are switched on with the `PROXCENTER_FORK_FEATURES` environment variable (comma separated). Unset, the fork behaves like upstream Community, plus the maintenance evacuation and the QDevice status below. Only the ids above are accepted: everything else Enterprise offers (DRS, alerts and notifications, reports, rolling updates, site recovery, change tracking, CVE scanner, flows, firewall pages, …) needs the closed orchestrator and is ignored if listed.

### Maintenance without the orchestrator

Not a switch: whenever no orchestrator answers, the fork runs host drains (#248) itself, so **Enter maintenance** (with "Evacuate the guests"), **Migrate all VMs**, **Migrate selection**, group maintenance and the evacuation before a node reboot or shutdown work on Community. Upstream's routes keep every check (permissions, config, targets); only their call to the orchestrator is answered in-process (`frontend/src/fork/hostDrain/`).

- **Placement** is simpler than upstream's engine: biggest guest first, to the node left with the lowest memory use, under the memory ceiling. No affinity rules and no network checks. Proxmox's own migration preconditions rule targets out (storage missing there) and refuse a running VM with a local device. A target you pick, for all guests or one by one, is used as is.
- **Order**: the guests ProxCenter migrates go first, at most *Parallel migrations* at once (live for VMs, restart for containers, offline when stopped). Only when none is left on the node does it run `ha-manager crm-command node-maintenance enable` over SSH; Proxmox HA then moves the HA guests and the drain waits for them. A guest that cannot leave stops the drain short of maintenance (status *partial*).
- **Cancel** starts nothing new; migrations already running finish.
- Drains live in memory: restarting ProxCenter forgets them (running migrations still finish in Proxmox).
- Every other orchestrator call of the Task Center fails quietly instead of logging an error on each poll.

### Auto-balance

Not a switch. On clusters running Proxmox VE 9.2 or later, an **Auto-balance** card at the top of the cluster's HA tab controls Proxmox's own load balancer (the CRS automatic rebalancing). Proxmox does the balancing, on CPU and memory together, about every 10 seconds; ProxCenter only writes its settings and chooses the guests (`frontend/src/fork/autoBalance/`).

- **Switch**: on writes `ha=dynamic`, `ha-auto-rebalance=1` and the threshold to the cluster's `crs` option; off writes `ha-auto-rebalance=0`. Every other `crs` key is kept. Turning it off leaves the guests in HA.
- **Sensitivity**: Low 30 % (Proxmox's default), Medium 20 % (used when switching on a cluster without a threshold of its own), High 10 %. A value set elsewhere shows as *Custom*.
- **Guests**: Proxmox balances HA guests only, so a tick adds the guest to HA (`started`, or re-enables its balancing if it is already there); unticking removes it from HA, after a confirmation, and the guest keeps running. A guest that is powered off, a template, locked, or has a local disk, folder or device cannot be ticked. The server checks each guest again just before adding it, so one switched off in the meantime is not powered on.
- **After an update**: entering maintenance moves the HA guests away, leaving it moves them back (Proxmox HA), and the balancer evens out the rest. Guests that are **not** ticked and that maintenance moved stay where they landed, as before.
- **Qdevice check**: in a two-node cluster with HA guests, the node left running keeps quorum only with the qdevice's vote; without it, it reboots itself after 60 seconds and stops every guest. So ProxCenter refuses to enter maintenance (directly or through the evacuation), reboot, shut down, or run an update that reboots, while the qdevice is not connected; ticking guests is refused too. When Proxmox does not say (an API token without `Sys.Audit`), nothing is refused and the card shows *unknown*.
- **Permissions**: the switch and sensitivity need `connection.manage` on the connection, the guests `node.manage`; provider tenant only; audited. The connection's API token needs `Sys.Modify` (settings) and `Sys.Console` (HA resources) on `/` in Proxmox.
- **Auto-HA** (upstream's card just below) is unchanged: its *Sync now* adds every guest to HA as `started`, which also starts the powered-off ones. Use the Auto-balance picker instead.

### QDevice in the cluster

Not a switch. A QDevice votes in the cluster without being a node, so upstream shows nothing of it. The fork shows it where the cluster's members are, from Proxmox's own `GET /cluster/config/qdevice` (no SSH, no orchestrator; the token needs `Sys.Audit` on `/`, or the QDevice stays hidden):

- **Inventory tree**: a QDevice row under the cluster's nodes, green when connected, amber when connecting, red when disconnected. Clicking it opens the cluster's Cluster tab. Hidden while searching.
- **Cluster dot**: amber when the QDevice does not vote, even with every node up, so a collapsed cluster shows it.
- **Cluster tab**: a QDevice row at the end of the node table, with its state, votes and QNetd host.
- **Summary tab**: the real quorum. Upstream always shows "Quorate: Yes".

It is status only: the QDevice never joins a list of nodes, so node counts, CPU and RAM averages and migration targets are unchanged. Proxmox answers for the node ProxCenter talks to: if the QDevice service is stopped on that node, it reports no QDevice and the row disappears instead of turning red. Proxmox does not report the QDevice's votes: 1 is shown for the fifty-fifty algorithm (corosync allows no other value), "—" otherwise. The data comes from `GET /api/v1/fork/clusters/[id]/quorum` (`frontend/src/fork/qdevice/`), behind the same gates as the cluster's own routes.

### The LDAP implementation

- Service-account bind (or anonymous when no bind DN), search under the Base DN with the user filter, then a bind as the user's DN with their password. Groups are read from the group attribute (`memberOf`), direct membership only.
- The username is escaped into the filter (RFC 4515): `*`, `(`, `)`, `\` cannot change the filter.
- An empty password is refused without contacting the directory (an empty simple bind is an *unauthenticated* bind that many directories accept).
- More than one matching entry is refused, never "first one wins". A filter matching a whole subtree costs one entry over the limit, not a full read.
- Accounts are keyed by e-mail upstream. The e-mail is the configured attribute (`mail`), or else the `userPrincipalName` (Active Directory accounts often have no `mail`; existing Enterprise installs hold the UPN for them). An entry with neither is refused, and the user-lookup diagnostic says so.
- `ldaps://` uses TLS with the system store plus the optional CA certificate from the form; "Ignore TLS certificate errors" turns verification off. `ldap://` is plain LDAP (no StartTLS). Use `ldaps://` in production.

## Running it

```sh
# .env as for upstream Community (install-community.sh writes it), then:
docker compose -f docker-compose.community.yml -f docker-compose.fork.yml up -d
```

`docker-compose.fork.yml` swaps in the fork's image, built by `fork-image.yml` into this repository's GitHub Container Registry. Set `FORK_IMAGE` in `.env` (e.g. `ghcr.io/<owner, lower-case>/proxcenter-frontend-fork:main`; a private package needs `docker login ghcr.io` with a `read:packages` token on the host). It also sets `PROXCENTER_FORK_FEATURES` (default: every feature above except `oidc` and `api_access`; add those if you use them).

## Hooks in upstream files

Every change to an upstream file is listed here and checked by `frontend/src/fork/contract/hooks.test.ts`.

| File | Hook | Why |
|---|---|---|
| `frontend/src/lib/license/features.ts` | `effectiveHasFeature` asks `forkGrants()` first | Every feature gate, UI and API, goes through it |
| `frontend/src/app/api/v1/license/status/route.ts` | Community status gains `fork_features` | The browser learns which features are on |
| `frontend/src/lib/auth/ldap.ts` | `fetch` → `forkLdapFetch` on the authenticate call | Sign-in binds in-process |
| `frontend/src/app/api/v1/auth/ldap/test/route.ts` | same, on the test call | Settings connection test |
| `frontend/src/app/api/v1/auth/ldap/diagnose/route.ts` | same, on the lookup call | Settings user-lookup diagnostic |
| `frontend/src/app/api/v1/compliance/frameworks/route.ts` | skip `requireEnterprise()` when `compliance` is on | That route is gated on the edition, not the feature |
| `frontend/src/lib/auth/communitySuperAdmin.ts` | `isCommunityDeployment` false when `rbac` is on | No blanket super-admin once roles exist |
| `frontend/src/app/(dashboard)/operations/task-center/page.jsx` | `isEnterprise` through `forkEnterprise(…, 'task_center')` | The page gates its job list on the edition |
| `frontend/src/components/TasksFooter.tsx` | same | The taskbar shows the same jobs |
| `frontend/src/app/(dashboard)/infrastructure/inventory/InventoryDetails.tsx` | Green Score card: `isEnterprise \|\| hasFeature(Features.GREEN_METRICS)` | The card is gated on the edition |
| `frontend/src/app/api/v1/orchestrator/host-drains/route.ts`, `…/plan/route.ts`, `…/[id]/route.ts`, `…/[id]/cancel/route.ts` | `fetch` imported from `@/fork/orchestrator/fetch` | Host drains answered in-process without an orchestrator |
| `frontend/src/app/api/v1/orchestrator/jobs/route.ts` | same | The Task Center lists those drains, and the other orchestrator calls fail quietly |
| `frontend/src/app/api/v1/connections/[id]/nodes/[node]/maintenance/route.ts` | entering maintenance asks `forkQuorumGuard` | Refused when a two-node cluster with HA guests would lose quorum (see Auto-balance) |
| `frontend/src/app/api/v1/connections/[id]/nodes/[node]/status/route.ts` | reboot and shutdown ask `forkQuorumGuard` | same |
| `frontend/src/app/api/v1/connections/[id]/nodes/[node]/upgrade/route.ts` | an update with automatic reboot asks `forkQuorumGuard` | same |
| `frontend/src/app/api/v1/connections/[id]/nodes/[node]/upgrade/reboot/route.ts` | the reboot after an update asks `forkQuorumGuard` | same |
| `frontend/src/app/(dashboard)/infrastructure/inventory/InventoryTree.tsx` | `QDeviceTreeItem` after the cluster's nodes, `ClusterIconWithQDevice` for the cluster icon, `qdevice:` items in `selectionFromItemId` | The QDevice row, the amber cluster dot, the click that opens the Cluster tab |
| `frontend/src/app/(dashboard)/infrastructure/inventory/tabs/ClusterTabs.tsx` | `QDeviceNodeRow` after the node table's rows, `QuorateLabel` for the Summary's quorum; `<AutoBalanceCard>` above Auto-HA on the HA tab | The Cluster tab's QDevice row (upstream hard-codes "Quorate: Yes"); the Auto-balance card |
| `frontend/src/app/(dashboard)/infrastructure/inventory/InventoryDetails.tsx` | `useOpenRequestedClusterTab` after the effect that resets the tabs | Opens the Cluster tab for the QDevice row |
| `frontend/src/lib/orchestrator/url.ts` | the address used without an orchestrator is `127.0.0.1:2`, not `:1` | Port 1 is on fetch's [bad-port list](https://fetch.spec.whatwg.org/#bad-port): fetch refuses it before connecting, without the connect error upstream's SSH code checks for before falling back to direct SSH. Without the hook, every SSH command (node updates, maintenance) and every host drain fails on Community with "orchestrator connection lost while the command may still be running" |
| `frontend/package.json`, `package-lock.json` | `ldapts` dependency | The LDAP client |

Everything else is new files: `frontend/src/fork/**`, `frontend/src/app/api/v1/fork/**` (route files that re-export a handler from `src/fork`), `frontend/vitest.fork.config.mts`, `fork/test-ldap-server/`, `docker-compose.fork.yml`, `.github/workflows/fork-*.yml`, this file.

### Rules that keep merges clean

- Never edit an upstream file beyond a hook. New behaviour goes in `frontend/src/fork/`.
- A hook is one or two lines, marked `// FORK:`, listed in the table above and in `HOOKS` in `hooks.test.ts`.
- No reformatting, renaming or lint auto-fixing of upstream files.
- Do not edit upstream's workflows, compose files or install scripts; add `fork-*` files instead.
- `package-lock.json`: change only the entries the fork adds. If npm rewrites unrelated lines (different npm version), keep upstream's lockfile and add the entries alone.

## Merging upstream

`.github/workflows/fork-upstream-sync.yml` runs every Monday (or on demand from the Actions tab):

1. mirrors upstream `main` into the `upstream` branch, so `git diff upstream...main` shows the fork's whole delta;
2. merges the newest upstream release tag (`vX.Y.Z`) into a `sync/upstream-vX.Y.Z` branch and opens a PR;
3. or, if git conflicts, opens an issue naming the files.

Before merging a sync PR, **Fork CI must be green**. A clean git merge does not prove the fork still works: if upstream renames a function or moves a check, a hook can vanish without any conflict. The contract tests catch that:

- `hooks.test.ts`: every hook is still in place, every upstream file that calls the orchestrator's LDAP endpoints goes through the hook, and every hooked file keeps its upstream tests in the fork run;
- `gates.test.ts`, `ldap-flow.test.ts`: the hooks still change the behaviour, through upstream's own code;
- `features.test.ts`: every switchable id is still an upstream feature id;
- `crossCluster.test.ts`: cross-cluster migration is still gated on the feature (never on the edition) and its orchestrator calls still fall back;
- `hostDrain.test.ts`: maintenance evacuates a node through upstream's own drain routes with nothing on the orchestrator's port, and `hooks.test.ts` fails if a new upstream file calls the orchestrator's drains without the hook;
- `quorumGuard.test.ts`: maintenance, reboot, shutdown and an update that reboots are refused through upstream's own routes while a two-node HA cluster would lose quorum, and `hooks.test.ts` fails if a new upstream route reboots a node or enters maintenance without the check;
- `qdevice/*.test.ts(x)`: the QDevice's reading of Proxmox's answer, its route's gates, and what the rows show in each state;
- `switches.test.ts`: the other switch-only features have no edition gate and no orchestrator call without a fallback, and the compose default is every feature but `oidc` and `api_access`.

Upstream has no test of the Task Center page, `InventoryDetails.tsx`, `ClusterTabs.tsx` or the node status route; their hooks name a fork test instead (`coveredBy` in `HOOKS`): `license.test.ts` (`forkEnterprise` and the Green Score condition), `AutoBalanceCard.test.tsx` and `quorumGuard.test.ts`. The same goes for the QDevice hooks in `InventoryTree.tsx`, `ClusterTabs.tsx` and `InventoryDetails.tsx`: `qdevice/ui.test.tsx` tests what they mount, and `hooks.test.ts` also pins what the fork relies on there (the Cluster tab is index 11, the node table's columns, the tab hook placed after the reset effect).

Resolving a conflict by hand:

```sh
git fetch upstream --tags
git switch -c sync/upstream-vX.Y.Z origin/main
git merge vX.Y.Z                 # resolve; keep upstream's side, then re-apply the FORK hook
# package-lock.json conflict: take upstream's, then add the fork's entries back
cd frontend && npx vitest run -c vitest.fork.config.mts
```

Set the `FORK_SYNC_TOKEN` repository secret (fine-grained PAT with Contents, Pull requests, Issues and Workflows read/write on this repo) so the sync can push merges that touch upstream workflow files and so checks run on its PRs.

## Tests

```sh
cd frontend
npx vitest run -c vitest.fork.config.mts            # fork + contract + upstream tests of hooked files, no database needed

# against a real LDAP server (AD-shaped test directory, test-only):
(cd ../fork/test-ldap-server && npm ci && node server.mjs) &
FORK_LDAP_TEST_URL=ldap://127.0.0.1:10389 npx vitest run -c vitest.fork.config.mts
```

Upstream's full suite (`npx vitest run`, needs Postgres), ESLint and the strict type check run unchanged in upstream's own workflows on every PR.

### Runners

The fork workflows run on `ubuntu-latest` unless the repository variable `FORK_RUNS_ON` says otherwise. It takes a JSON label or list, e.g. `"self-hosted"` or `["self-hosted","linux"]`. Use it where GitHub-hosted runners are disabled by policy, as in an Enterprise Managed Users account. The runner needs `git`, outbound HTTPS to github.com (for upstream and for actions), and Docker for `fork-image.yml`.

### Upstream workflows in this fork

Upstream's `docker-publish.yml`, `sonarcloud.yml` and `security-scan.yml` also run here. Their test and lint jobs work; their publish, SonarCloud and orchestrator jobs need upstream's secrets and fail or skip. `apt-packages.yml` (Debian packages, on `v*` tags and on PRs touching `packaging/deb/`) always fails here: it checks out upstream's private orchestrator repository and signs with upstream's keys. Disable the ones you do not want from the Actions tab (`gh workflow disable <name>`), which changes no file and so never conflicts.

## License

AGPL-3.0, like upstream. If you let people use a modified version over a network, offer them its source: this public repository does that. Nothing here is taken from the Enterprise Edition; the LDAP code is written against the JSON contract visible in upstream's open frontend.
