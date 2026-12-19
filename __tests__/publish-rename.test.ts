import { describe, expect, it, mock } from 'bun:test'
import { publishRename } from '../src/archives'

const fail = (code: string) => Object.assign(new Error(code), { code })

describe('publishRename', () => {
  it('retries a rename that Windows refuses while a file is held', async () => {
    const move = mock(async () => {})
    move
      .mockRejectedValueOnce(fail('EPERM'))
      .mockRejectedValueOnce(fail('EBUSY'))
    await publishRename('a', 'b', [0, 0, 0], move)
    expect(move).toHaveBeenCalledTimes(3)
  })

  it('gives up after its delays and rethrows the last error', async () => {
    const move = mock(async () => {
      throw fail('EACCES')
    })
    await expect(publishRename('a', 'b', [0, 0], move)).rejects.toThrow(
      'EACCES'
    )
    expect(move).toHaveBeenCalledTimes(3)
  })

  it('does not retry other errors', async () => {
    const move = mock(async () => {
      throw fail('ENOENT')
    })
    await expect(publishRename('a', 'b', [0, 0], move)).rejects.toThrow(
      'ENOENT'
    )
    expect(move).toHaveBeenCalledTimes(1)
  })
})
