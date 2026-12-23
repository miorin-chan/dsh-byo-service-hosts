/**
 * Persistent soft-lease, workspace preference, and runtime-settings store
 * backed by DSH's `storageDomain` facility with an in-memory fallback when
 * `storageDomain` is unavailable.
 *
 * Uses plain object literals + `zod` schemas so this module keeps zero runtime
 * `@deepseek-ai/*` imports.
 */

import type { Domain, DomainFacility, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type { DecisionMode, RuntimeSettings } from './protocol.js'

export interface ServiceLease {
  readonly name: string
  readonly hostId: string
  readonly handle: string
  readonly nonce: string
  readonly command: string
  readonly cwd: string
  readonly startedAt: number
}

export interface ServicePreference {
  readonly name: string
  readonly hostId: string
  readonly command: string
  readonly cwdSubpath: string
  readonly updatedAt: number
}

export interface WorkspaceRecord {
  readonly workspacePath: string
  readonly leases: Readonly<Record<string, ServiceLease>>
  readonly preferences: Readonly<Record<string, ServicePreference>>
}

const leaseSchema = z.object({
  name: z.string().min(1),
  hostId: z.string().min(1),
  handle: z.string().min(1),
  nonce: z.string(),
  command: z.string().min(1),
  cwd: z.string().min(1),
  startedAt: z.number().int().nonnegative(),
})

const preferenceSchema = z.object({
  name: z.string().min(1),
  hostId: z.string().min(1),
  command: z.string().min(1),
  cwdSubpath: z.string().min(1),
  updatedAt: z.number().int().nonnegative(),
})

const workspaceRecordSchema = z.object({
  workspacePath: z.string().min(1),
  leases: z.record(z.string(), leaseSchema),
  preferences: z.record(z.string(), preferenceSchema),
})

const settingsOverrideSchema = z.object({
  decisionMode: z.enum(['ask', 'auto']).optional(),
  preferredHost: z.string().optional(),
  readinessWindowMs: z.number().int().min(500).max(30_000).optional(),
  shareWindowContext: z.boolean().optional(),
})

export type SettingsOverride = {
  readonly decisionMode?: DecisionMode
  readonly preferredHost?: string
  readonly readinessWindowMs?: number
  readonly shareWindowContext?: boolean
}

export const DOMAIN_SPEC = {
  name: 'byo_service_hosts',
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    workspaces: { valueSchema: workspaceRecordSchema },
    meta: { valueSchema: settingsOverrideSchema },
  },
} as const

const SETTINGS_KEY = 'settings'

export class ServiceStore {
  private readonly workspaces = new Map<string, WorkspaceRecord>()
  private settingsOverride: SettingsOverride = {}
  private domain: Domain<typeof DOMAIN_SPEC> | undefined
  private workspacesTable: KvTable<string, WorkspaceRecord> | undefined
  private metaTable: KvTable<string, SettingsOverride> | undefined
  private writeChain: Promise<void> = Promise.resolve()
  private readonly warn: (message: string) => void

  constructor(warn: (message: string) => void = () => {}) {
    this.warn = warn
  }

  /** Attach to DSH's `storageDomain` and return a disposer that flushes writes and closes the domain. */
  async attach(facility: DomainFacility): Promise<() => Promise<void>> {
    let opened: Domain<typeof DOMAIN_SPEC>
    try {
      opened = await facility.open(DOMAIN_SPEC)
    } catch (error) {
      this.warn(`storageDomain open failed; falling back to memory: ${error instanceof Error ? error.message : String(error)}`)
      return async () => {}
    }
    this.domain = opened
    const wsTable = opened.table('workspaces') as unknown as KvTable<string, WorkspaceRecord>
    const metaTable = opened.table('meta') as unknown as KvTable<string, SettingsOverride>
    this.workspacesTable = wsTable
    this.metaTable = metaTable

    const persistedSettings = metaTable.get(SETTINGS_KEY)
    if (persistedSettings !== undefined) {
      this.settingsOverride = { ...persistedSettings, ...this.settingsOverride }
    }
    // Flush any in-memory mutations accumulated before storage attached.
    for (const [key, record] of this.workspaces) {
      await this.enqueueWrite(async () => {
        await wsTable.put(key, record)
      })
    }

    return async () => {
      await this.writeChain
      if (this.domain === opened) {
        this.domain = undefined
        this.workspacesTable = undefined
        this.metaTable = undefined
      }
      try {
        await opened.close()
      } catch (error) {
        this.warn(`storageDomain close failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  private enqueueWrite(op: () => Promise<void>): Promise<void> {
    const next = this.writeChain.then(op).catch(error => {
      this.warn(`storage write failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    this.writeChain = next
    return next
  }

  getWorkspace(workspaceKey: string, workspacePath: string): WorkspaceRecord {
    const cached = this.workspaces.get(workspaceKey)
    if (cached !== undefined) return cached
    const persisted = this.workspacesTable?.get(workspaceKey)
    if (persisted !== undefined) {
      this.workspaces.set(workspaceKey, persisted)
      return persisted
    }
    return { workspacePath, leases: {}, preferences: {} }
  }

  async saveWorkspace(workspaceKey: string, record: WorkspaceRecord): Promise<void> {
    this.workspaces.set(workspaceKey, record)
    const table = this.workspacesTable
    if (table === undefined) return
    await this.enqueueWrite(async () => {
      await table.put(workspaceKey, record)
    })
  }

  getSettingsOverride(): SettingsOverride {
    return this.settingsOverride
  }

  async saveSettingsOverride(patch: Partial<RuntimeSettings>): Promise<SettingsOverride> {
    const next: SettingsOverride = {
      ...this.settingsOverride,
      ...(patch.decisionMode === undefined ? {} : { decisionMode: patch.decisionMode }),
      ...(patch.preferredHost === undefined ? {} : { preferredHost: patch.preferredHost }),
      ...(patch.readinessWindowMs === undefined ? {} : { readinessWindowMs: patch.readinessWindowMs }),
      ...(patch.shareWindowContext === undefined ? {} : { shareWindowContext: patch.shareWindowContext }),
    }
    this.settingsOverride = next
    const table = this.metaTable
    if (table !== undefined) {
      await this.enqueueWrite(async () => {
        await table.put(SETTINGS_KEY, next)
      })
    }
    return next
  }
}
