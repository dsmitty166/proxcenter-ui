// src/fork/autoBalance/http.ts
//
// FORK: what the two auto-balance routes share: reading their body, finding
// the connection, and turning a failure into an answer. The routes check the
// caller first (requireProviderTenant, checkPermission).

import { NextResponse } from "next/server"

import { getConnectionById, isConnectionNotFoundError } from "@/lib/connections/getConnection"

import { pveOf, type Pve } from "./quorum"

export const badRequest = (error: string) => NextResponse.json({ error }, { status: 400 })

/** Runs `fn` against the connection's Proxmox: 404 for an unknown connection, 502 with Proxmox's message when it fails. */
export async function withConnection(id: string, fn: (pve: Pve) => Promise<Response>): Promise<Response> {
  let pve: Pve
  try {
    pve = pveOf(await getConnectionById(id))
  } catch (e) {
    if (isConnectionNotFoundError(e)) return NextResponse.json({ error: "Connection not found" }, { status: 404 })
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
  try {
    return await fn(pve)
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 })
  }
}

export async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await req.json()
    return body && typeof body === "object" && !Array.isArray(body) ? body : null
  } catch {
    return null
  }
}

/** `{ enabled, threshold }`, or why not. Switching on needs a whole threshold from 1 to 100. */
export function parseSettings(body: Record<string, unknown> | null): { enabled: boolean; threshold?: number } | string {
  if (!body || typeof body.enabled !== "boolean") return "enabled must be true or false"
  if (body.threshold === undefined) return body.enabled ? "threshold is required to switch on" : { enabled: false }
  const t = body.threshold
  if (typeof t !== "number" || !Number.isInteger(t) || t < 1 || t > 100) return "threshold must be a whole number from 1 to 100"
  return { enabled: body.enabled, threshold: t }
}

const SID = /^(vm|ct):\d+$/

/** `{ add, remove }` of HA service ids, or why not. */
export function parseGuestChange(body: Record<string, unknown> | null): { add: string[]; remove: string[] } | string {
  const add = body?.add
  const remove = body?.remove
  if (!Array.isArray(add) || !Array.isArray(remove)) return "add and remove must be lists"
  const all = [...add, ...remove]
  if (all.length === 0) return "nothing to change"
  if (!all.every(s => typeof s === "string" && SID.test(s))) return "each guest must be vm:<id> or ct:<id>"
  if (new Set(all).size !== all.length) return "a guest is listed twice"
  return { add: add as string[], remove: remove as string[] }
}
