import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  LaunchProposalBroker,
  ProposalAbortedError,
  ProposalUnavailableError,
  parseDecisionPayload,
} from '../lib/broker.js'
import type { LaunchProposal } from '../lib/protocol.js'

function sampleProposal(overrides: Partial<LaunchProposal> = {}): LaunchProposal {
  return {
    proposalId: 'prop-1',
    sessionId: 'sess-1',
    workspacePath: '/tmp/ws',
    intent: 'start',
    recommendedName: 'web',
    recommendedHostId: 'tmux',
    recommendedCommand: 'pnpm dev',
    recommendedCwd: '.',
    candidates: [
      {
        id: 'tmux',
        label: 'tmux',
        launchMode: 'exec',
        formSummary: 'Headless terminal session · exec',
        availability: 'active',
        available: true,
        recommended: true,
      },
      {
        id: 'herdr-core',
        label: 'herdr-core',
        launchMode: 'exec',
        formSummary: 'Persistent terminal · exec',
        availability: 'unavailable',
        available: false,
        unavailableReason: '"hc" not found on PATH',
        recommended: false,
      },
    ],
    createdAt: 1000,
    ...overrides,
  }
}

describe('LaunchProposalBroker', () => {
  test('fails closed with ProposalUnavailableError when no SSE client is subscribed', async () => {
    const broker = new LaunchProposalBroker()
    await assert.rejects(
      () => broker.request(sampleProposal()),
      (error: unknown) => error instanceof ProposalUnavailableError && error.code === 'PROPOSAL_UNAVAILABLE',
    )
  })

  test('streams proposals over SSE and settles confirm/cancel decisions while rejecting invalid payloads', async () => {
    const broker = new LaunchProposalBroker()
    const streamAbort = new AbortController()
    const response = broker.watchEvents(streamAbort.signal)
    assert.equal(broker.hasSubscribers(), true)
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()

    const firstChunk = await reader.read()
    assert.match(decoder.decode(firstChunk.value), /"proposals":\[\]/)

    const decisionPromise = broker.request(sampleProposal())
    const secondChunk = await reader.read()
    assert.match(decoder.decode(secondChunk.value), /"proposalId":"prop-1"/)

    // Reject unavailable host
    const unavailableResp = broker.decide({
      proposalId: 'prop-1',
      action: 'confirm',
      name: 'web',
      hostId: 'herdr-core',
      command: 'pnpm dev',
      cwd: '.',
    })
    assert.equal(unavailableResp.ok, false)
    assert.match(unavailableResp.error ?? '', /unavailable/)

    // Reject malformed service name
    const badNameResp = broker.decide({
      proposalId: 'prop-1',
      action: 'confirm',
      name: 'INVALID_NAME',
      hostId: 'tmux',
      command: 'pnpm dev',
      cwd: '.',
    })
    assert.equal(badNameResp.ok, false)

    // Accept valid edited confirm decision
    const okResp = broker.decide({
      proposalId: 'prop-1',
      action: 'confirm',
      name: 'frontend',
      hostId: 'tmux',
      command: 'pnpm dev --port 4000',
      cwd: 'apps/web',
    })
    assert.deepEqual(okResp, { ok: true })

    const settled = await decisionPromise
    assert.deepEqual(settled, {
      proposalId: 'prop-1',
      action: 'confirm',
      name: 'frontend',
      hostId: 'tmux',
      command: 'pnpm dev --port 4000',
      cwd: 'apps/web',
    })

    // Duplicate decision fails cleanly
    assert.equal(broker.decide({ proposalId: 'prop-1', action: 'cancel' }).ok, false)

    // suggest_placement validates surfaceLabel and settles edited draft
    const suggestPromise = broker.request(sampleProposal({
      proposalId: 'prop-suggest',
      candidates: [
        {
          id: 'tmux',
          label: 'tmux',
          launchMode: 'exec',
          formSummary: 'Headless terminal session · exec',
          availability: 'active',
          available: true,
          recommended: true,
        },
        {
          id: 'herdr-core',
          label: 'herdr-core',
          launchMode: 'exec',
          formSummary: 'Persistent terminal · exec',
          availability: 'active',
          available: true,
          surfaceLabel: 'herdr-app',
          recommended: false,
        },
      ],
    }))
    const unsupportedResp = broker.decide({
      proposalId: 'prop-suggest',
      action: 'suggest_placement',
      name: 'web',
      hostId: 'tmux',
      command: 'pnpm dev',
      cwd: '.',
    })
    assert.equal(unsupportedResp.ok, false)
    assert.match(unsupportedResp.error ?? '', /does not support placement suggestions/)

    const badDraftResp = broker.decide({
      proposalId: 'prop-suggest',
      action: 'suggest_placement',
      name: 'BAD',
      hostId: 'herdr-core',
      command: 'pnpm dev',
      cwd: '.',
    })
    assert.equal(badDraftResp.ok, false)

    const suggestResp = broker.decide({
      proposalId: 'prop-suggest',
      action: 'suggest_placement',
      name: 'api',
      hostId: 'herdr-core',
      command: 'pnpm dev --port 4001',
      cwd: 'apps/api',
    })
    assert.deepEqual(suggestResp, { ok: true })
    assert.deepEqual(await suggestPromise, {
      proposalId: 'prop-suggest',
      action: 'suggest_placement',
      name: 'api',
      hostId: 'herdr-core',
      command: 'pnpm dev --port 4001',
      cwd: 'apps/api',
    })

    streamAbort.abort()
    await reader.cancel()
  })

  test('withdraws proposals on AbortSignal and dispose()', async () => {
    const broker = new LaunchProposalBroker()
    const streamAbort = new AbortController()
    const response = broker.watchEvents(streamAbort.signal)
    const reader = response.body!.getReader()
    await reader.read()

    const reqAbort = new AbortController()
    const p1 = broker.request(sampleProposal({ proposalId: 'prop-abort' }), reqAbort.signal)
    reqAbort.abort()
    await assert.rejects(() => p1, ProposalAbortedError)

    const p2 = broker.request(sampleProposal({ proposalId: 'prop-dispose' }))
    broker.dispose()
    await assert.rejects(() => p2, ProposalAbortedError)

    streamAbort.abort()
    await reader.cancel()
  })

  test('parseDecisionPayload rejects malformed input shapes', () => {
    assert.throws(() => parseDecisionPayload(null), /JSON object/)
    assert.throws(() => parseDecisionPayload({ proposalId: 'p1', action: 'nope' }), /confirm.*suggest_placement.*cancel/)
    assert.throws(() => parseDecisionPayload({ proposalId: 'p1', action: 'confirm', name: 'web', hostId: 'tmux', command: '   ' }), /command/)
    assert.throws(() => parseDecisionPayload({ proposalId: 'p1', action: 'suggest_placement', name: 'web', hostId: 'herdr-core', command: '   ' }), /command/)
    assert.deepEqual(
      parseDecisionPayload({
        proposalId: 'p1',
        action: 'suggest_placement',
        name: 'web',
        hostId: 'herdr-core',
        command: 'npm dev',
      }),
      {
        proposalId: 'p1',
        action: 'suggest_placement',
        name: 'web',
        hostId: 'herdr-core',
        command: 'npm dev',
        cwd: '.',
      },
    )
    assert.throws(
      () => parseDecisionPayload({
        proposalId: 'p1',
        action: 'confirm',
        name: 'web',
        hostId: 'tmux',
        command: 'npm dev',
        placement: { spaceMode: 'existing', spaceId: 'sp-1', tabMode: 'nope', tabId: 'tab-1' },
      }),
      /tabMode/,
    )
    assert.throws(
      () => parseDecisionPayload({
        proposalId: 'p1',
        action: 'confirm',
        name: 'web',
        hostId: 'tmux',
        command: 'npm dev',
        placement: { spaceMode: 'existing', spaceId: ' ', tabMode: 'new', tabId: 'tab-1' },
      }),
      /spaceId/,
    )
    assert.deepEqual(
      parseDecisionPayload({
        proposalId: 'p1',
        action: 'confirm',
        name: 'web',
        hostId: 'herdr-core',
        command: 'npm dev',
        placement: { spaceMode: 'existing', spaceId: 'sp-1', tabMode: 'new', tabId: 'tab-1' },
      }),
      {
        proposalId: 'p1',
        action: 'confirm',
        name: 'web',
        hostId: 'herdr-core',
        command: 'npm dev',
        cwd: '.',
        placement: { spaceMode: 'existing', spaceId: 'sp-1', tabMode: 'new', tabId: 'tab-1' },
      },
    )
  })
})
