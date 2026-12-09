// FORK: auto-balance of one cluster (see FORK.md, Auto-balance).
//
// GET  the card's status: balancer settings, imbalance, qdevice, nodes, guests
// PUT  { enabled, threshold? }: switch Proxmox's load balancer on or off
import { NextResponse } from "next/server"

import { withAudit } from "@/lib/audit/withAudit"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { requireProviderTenant } from "@/lib/tenant"
import { badRequest, parseSettings, readBody, withConnection } from "@/fork/autoBalance/http"
import { loadStatus, saveSettings } from "@/fork/autoBalance/service"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ id: string }> }

export async function GET(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const refused = (await requireProviderTenant()) ?? (await checkPermission(PERMISSIONS.CONNECTION_VIEW, "connection", id))
  if (refused) return refused

  return withConnection(id, async pve => NextResponse.json({ data: await loadStatus(pve) }))
}

async function handlePut(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const refused = (await requireProviderTenant()) ?? (await checkPermission(PERMISSIONS.CONNECTION_MANAGE, "connection", id))
  if (refused) return refused

  const settings = parseSettings(await readBody(req))
  if (typeof settings === "string") return badRequest(settings)

  return withConnection(id, async pve => {
    await saveSettings(pve, settings)
    return NextResponse.json({ data: await loadStatus(pve) })
  })
}

export const PUT = withAudit({ category: "cluster", resourceType: "cluster_option", resourceParam: "id" }, handlePut)
