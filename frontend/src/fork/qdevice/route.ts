// src/fork/qdevice/route.ts
//
// FORK: GET /api/v1/fork/clusters/[id]/quorum, served by
// src/app/api/v1/fork/clusters/[id]/quorum/route.ts. Answers
// { data: { quorate, qdevice } } for the inventory's QDevice rows and the
// Summary tab's quorum. Same gates as the cluster's own routes: an IaaS
// tenant never sees a whole cluster, and the caller needs connection.view.

import { NextResponse } from "next/server"

import { getConnectionById } from "@/lib/connections/getConnection"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { denyIaasTenant } from "@/lib/tenant/iaasGuard"

import { readClusterQuorum } from "./status"

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> | { id: string } }) {
  const iaasDenied = await denyIaasTenant()
  if (iaasDenied) return iaasDenied

  const { id } = await Promise.resolve(ctx.params)
  if (!id) return NextResponse.json({ error: "Missing params.id" }, { status: 400 })

  const denied = await checkPermission(PERMISSIONS.CONNECTION_VIEW, "connection", id)
  if (denied) return denied

  try {
    const conn = await getConnectionById(id)
    return NextResponse.json({ data: await readClusterQuorum(conn) })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || String(e) }, { status: 502 })
  }
}
