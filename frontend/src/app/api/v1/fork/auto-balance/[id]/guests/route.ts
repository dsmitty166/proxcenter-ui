// FORK: the guests of one cluster's auto-balance (see FORK.md, Auto-balance).
//
// GET  every guest, with why it cannot be ticked (Proxmox's own checks included)
// POST { add, remove }: add guests to HA (balanced) or take them out of it
import { NextResponse } from "next/server"

import { withAudit } from "@/lib/audit/withAudit"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { requireProviderTenant } from "@/lib/tenant"
import { badRequest, parseGuestChange, readBody, withConnection } from "@/fork/autoBalance/http"
import { loadGuests, saveGuests } from "@/fork/autoBalance/service"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ id: string }> }

export async function GET(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const refused = (await requireProviderTenant()) ?? (await checkPermission(PERMISSIONS.CONNECTION_VIEW, "connection", id))
  if (refused) return refused

  return withConnection(id, async pve => NextResponse.json({ data: await loadGuests(pve) }))
}

async function handlePost(req: Request, ctx: Ctx) {
  const { id } = await ctx.params
  const refused = (await requireProviderTenant()) ?? (await checkPermission(PERMISSIONS.NODE_MANAGE, "connection", id))
  if (refused) return refused

  const change = parseGuestChange(await readBody(req))
  if (typeof change === "string") return badRequest(change)

  return withConnection(id, async pve => NextResponse.json({ data: await saveGuests(pve, change) }))
}

export const POST = withAudit({ category: "ha", resourceType: "ha", resourceParam: "id", action: "update" }, handlePost)
