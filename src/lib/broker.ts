/**
 * Host-side interactive Launch Proposal broker over authenticated SSE + POST.
 *
 * Bridges blocking `service_ensure` tool calls (when `decisionMode === 'ask'`)
 * to the browser `ServiceLaunchComposer` mounted on `conversation.composer`.
 * Fails closed when no interactive client is subscribed.
 */

import {
  isValidServiceName,
  type DecideApiResponse,
  type LaunchDecision,
  type LaunchProposal,
  type PlacementSelection,
  type ProposalStreamSnapshot,
} from './protocol.js'

interface PendingProposalEntry {
  readonly proposal: LaunchProposal
  readonly resolve: (decision: LaunchDecision) => void
  readonly reject: (reason: unknown) => void
  readonly cleanupAbort: () => void
}

export class ProposalUnavailableError extends Error {
  readonly code = 'PROPOSAL_UNAVAILABLE'
  constructor(message: string) {
    super(message)
    this.name = 'ProposalUnavailableError'
  }
}

export class ProposalAbortedError extends Error {
  readonly code = 'PROPOSAL_ABORTED'
  constructor(message = 'Service launch proposal was cancelled before confirmation.') {
    super(message)
    this.name = 'ProposalAbortedError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function parseDecisionPayload(raw: unknown): LaunchDecision {
  if (!isRecord(raw)) throw new Error('decision payload must be a JSON object')
  if (typeof raw.proposalId !== 'string' || raw.proposalId.trim() === '') {
    throw new Error('proposalId is required')
  }
  const proposalId = raw.proposalId.trim()
  if (raw.action === 'cancel') {
    const reason = typeof raw.reason === 'string' && raw.reason.trim() !== '' ? raw.reason.trim() : undefined
    return { proposalId, action: 'cancel', ...(reason === undefined ? {} : { reason }) }
  }
  if (raw.action === 'confirm' || raw.action === 'suggest_placement') {
    if (typeof raw.name !== 'string' || !isValidServiceName(raw.name.trim())) {
      throw new Error('name must match /^[a-z][a-z0-9-]{0,31}$/')
    }
    if (typeof raw.hostId !== 'string' || raw.hostId.trim() === '') {
      throw new Error('hostId is required')
    }
    if (typeof raw.command !== 'string' || raw.command.trim() === '') {
      throw new Error('command must be a non-empty string')
    }
    const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() !== '' ? raw.cwd.trim() : '.'
    if (raw.action === 'suggest_placement') {
      return {
        proposalId,
        action: 'suggest_placement',
        name: raw.name.trim(),
        hostId: raw.hostId.trim(),
        command: raw.command.trim(),
        cwd,
      }
    }
    let placement: PlacementSelection | undefined
    if (raw.placement !== undefined && raw.placement !== null) {
      if (!isRecord(raw.placement)) throw new Error('placement must be an object')
      const { spaceMode, spaceId, tabMode, tabId } = raw.placement
      if (spaceMode !== 'existing' && spaceMode !== 'new') {
        throw new Error('placement.spaceMode must be "existing" or "new"')
      }
      if (tabMode !== 'existing' && tabMode !== 'new') {
        throw new Error('placement.tabMode must be "existing" or "new"')
      }
      if (typeof spaceId !== 'string' || spaceId.trim() === '') {
        throw new Error('placement.spaceId is required')
      }
      if (typeof tabId !== 'string' || tabId.trim() === '') {
        throw new Error('placement.tabId is required')
      }
      placement = {
        spaceMode,
        spaceId: spaceId.trim(),
        tabMode,
        tabId: tabId.trim(),
      }
    }
    return {
      proposalId,
      action: 'confirm',
      name: raw.name.trim(),
      hostId: raw.hostId.trim(),
      command: raw.command.trim(),
      cwd,
      ...(placement === undefined ? {} : { placement }),
    }
  }
  throw new Error('action must be "confirm", "suggest_placement", or "cancel"')
}

export class LaunchProposalBroker {
  private readonly pending = new Map<string, PendingProposalEntry>()
  private readonly subscribers = new Set<() => void>()
  private readonly encoder = new TextEncoder()
  private cachedFrame: Uint8Array | undefined

  hasSubscribers(): boolean {
    return this.subscribers.size > 0
  }

  snapshot(): ProposalStreamSnapshot {
    const proposals = [...this.pending.values()]
      .map(entry => entry.proposal)
      .sort((a, b) => a.createdAt - b.createdAt)
    return { proposals }
  }

  private frame(): Uint8Array {
    if (this.cachedFrame === undefined) {
      this.cachedFrame = this.encoder.encode(`data: ${JSON.stringify(this.snapshot())}\n\n`)
    }
    return this.cachedFrame
  }

  private broadcast(): void {
    this.cachedFrame = undefined
    for (const notify of this.subscribers) notify()
  }

  /** Request a user launch decision; fails closed when no interactive client is connected. */
  request(proposal: LaunchProposal, signal?: AbortSignal): Promise<LaunchDecision> {
    if (signal?.aborted) {
      return Promise.reject(new ProposalAbortedError())
    }
    if (!this.hasSubscribers()) {
      return Promise.reject(
        new ProposalUnavailableError(
          'No interactive DSH Web client is connected to review the service launch proposal while decisionMode is "ask".',
        ),
      )
    }

    return new Promise<LaunchDecision>((resolve, reject) => {
      const onAbort = (): void => {
        if (!this.pending.delete(proposal.proposalId)) return
        this.broadcast()
        reject(new ProposalAbortedError())
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const cleanupAbort = (): void => {
        signal?.removeEventListener('abort', onAbort)
      }
      this.pending.set(proposal.proposalId, {
        proposal,
        resolve,
        reject,
        cleanupAbort,
      })
      this.broadcast()
    })
  }

  /** Read a still-pending proposal (used for placement previews). */
  getPendingProposal(proposalId: string): LaunchProposal | undefined {
    return this.pending.get(proposalId)?.proposal
  }

  /** Settle a pending proposal from an authenticated Client POST request. */
  decide(rawPayload: unknown): DecideApiResponse {
    let decision: LaunchDecision
    try {
      decision = parseDecisionPayload(rawPayload)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    const entry = this.pending.get(decision.proposalId)
    if (entry === undefined) {
      return { ok: false, error: `proposal "${decision.proposalId}" is no longer pending` }
    }
    if (decision.action === 'confirm' || decision.action === 'suggest_placement') {
      const candidate = entry.proposal.candidates.find(item => item.id === decision.hostId)
      if (candidate === undefined) {
        return { ok: false, error: `unknown service host "${decision.hostId}"` }
      }
      if (!candidate.available) {
        return {
          ok: false,
          error: `service host "${candidate.label}" is unavailable: ${candidate.unavailableReason ?? 'not ready'}`,
        }
      }
      if (decision.action === 'suggest_placement' && candidate.surfaceLabel === undefined) {
        return {
          ok: false,
          error: `service host "${candidate.label}" does not support placement suggestions`,
        }
      }
    }
    this.pending.delete(decision.proposalId)
    entry.cleanupAbort()
    this.broadcast()
    entry.resolve(decision)
    return { ok: true }
  }

  /** Create a backpressure-aware Server-Sent Events response stream for one browser client. */
  watchEvents(signal: AbortSignal): Response {
    let send: () => void = () => {}
    let stop: () => void = () => {}

    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        let lastFrame: Uint8Array | undefined
        send = () => {
          const nextFrame = this.frame()
          if (nextFrame !== lastFrame && (controller.desiredSize ?? 0) > 0) {
            controller.enqueue(nextFrame)
            lastFrame = nextFrame
          }
        }
        this.subscribers.add(send)
        const abort = (): void => {
          stop()
          try {
            controller.close()
          } catch {
            // Stream may already be closed by peer cancel.
          }
        }
        stop = () => {
          this.subscribers.delete(send)
          signal.removeEventListener('abort', abort)
        }
        if (signal.aborted) {
          abort()
        } else {
          signal.addEventListener('abort', abort, { once: true })
          send()
        }
      },
      pull: () => send(),
      cancel: () => stop(),
    })

    return new Response(body, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      },
    })
  }

  /** Withdraw all pending proposals cleanly during bundle teardown. */
  dispose(): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    this.broadcast()
    for (const entry of entries) {
      entry.cleanupAbort()
      entry.reject(new ProposalAbortedError('Service launch broker was disposed.'))
    }
  }
}
