import { describe, expect, it, vi } from 'vitest'
import { createWorkflowVerifier, type VerificationCheckout } from '../src/env/workflow-verifier.ts'

const base = 'a'.repeat(40)
const after = 'b'.repeat(40)
const command = { argv: ['/trusted/bin/test', 'regression'], environmentFingerprint: 'image-1' } as const

function fixture(commit = base) {
  const checkout: VerificationCheckout = {
    inspect: vi.fn(async () => ({ commit, clean: true })),
    run: vi.fn(async () => ({ outcome: { kind: 'exit', code: 1 }, environmentFingerprint: command.environmentFingerprint } as const)),
    dispose: vi.fn(async () => {}),
  }
  const open = vi.fn(async () => checkout)
  return { checkout, open, verifier: createWorkflowVerifier({ repository: 'project', command, open }) }
}

describe('workflow verifier', () => {
  it('binds results to the proven checkout and the owner command', async () => {
    const { checkout, open, verifier } = fixture()
    await expect(verifier.verify(base)).resolves.toMatchObject({
      repository: 'project', commit: base, commandFingerprint: verifier.commandFingerprint,
      environmentFingerprint: 'image-1', outcome: { kind: 'exit', code: 1 },
    })
    expect(open).toHaveBeenCalledWith(base)
    expect(checkout.run).toHaveBeenCalledWith(command.argv)
    expect(checkout.dispose).toHaveBeenCalledOnce()
  })

  it('rejects a wrong or changed checkout and disposes either way', async () => {
    const { checkout, verifier } = fixture(after)
    await expect(verifier.verify(base)).rejects.toThrow('verification checkout')
    expect(checkout.run).not.toHaveBeenCalled()
    expect(checkout.dispose).toHaveBeenCalledOnce()

    const changed = fixture()
    vi.mocked(changed.checkout.inspect).mockResolvedValueOnce({ commit: base, clean: true })
      .mockResolvedValueOnce({ commit: base, clean: false })
    await expect(changed.verifier.verify(base)).rejects.toThrow('verification checkout')
    expect(changed.checkout.dispose).toHaveBeenCalledOnce()
  })
})
