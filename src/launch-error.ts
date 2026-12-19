export class BlockDownloadError extends Error {
  readonly hash: string
  readonly cdnStatus?: number

  constructor(message: string, hash: string, cdnStatus?: number) {
    super(message)
    this.hash = hash
    this.cdnStatus = cdnStatus
  }
}

// Only surface known diagnostics. A raw exception can include a private URL or package-supplied text.
export function launchError(error: unknown): string {
  if (error instanceof BlockDownloadError) {
    const status = error.cdnStatus ? ` cdn.iris.to returned HTTP ${error.cdnStatus}.` : ''
    console.warn(`Game download failed for block ${error.hash}.${status}`)
    return `Couldn’t open this game. Block ${error.hash.slice(0, 12)}… is unavailable.${status}`
  }
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return 'The game download timed out. Try again.'
    if (error.message.startsWith('Wasm policy: ') || error.name === 'CompileError') {
      return 'The WebAssembly module failed sandbox validation.'
    }
    if (error.message === 'Game and listing differ.') return 'The signed release doesn’t match this listing.'
    if (error.message === 'Missing Haps block.' || error.message === 'Missing Haps file.') {
      return 'A required game file is missing from the published catalog.'
    }
    if (error.message === 'Invalid Haps block.' || error.message === 'Block failed verification') {
      return 'A game file failed hash verification.'
    }
  }
  return 'Couldn’t open this game. Check the link or try again.'
}
