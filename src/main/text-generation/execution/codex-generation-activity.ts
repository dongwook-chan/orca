// One-shot generations can begin and finish between two quota reads without a chat or PTY.
let running = 0
let revision = 0

export function idleCodexGenerationRevision(): number | undefined {
  return running === 0 ? revision : undefined
}

export async function trackCodexGeneration<T>(run: () => Promise<T>): Promise<T> {
  running++
  try {
    return await run()
  } finally {
    running--
    revision++
  }
}
