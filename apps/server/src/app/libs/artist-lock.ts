const artistQueues = new Map<string, Promise<unknown>>()

/** Runs one task at a time per professional (the server runs as a single process). */
export const withArtistLock = async <T>(artistId: string, task: () => Promise<T>): Promise<T> => {
  const previous = artistQueues.get(artistId) || Promise.resolve()
  const next = previous.catch(() => null).then(task)
  artistQueues.set(artistId, next)
  try {
    return await next
  } finally {
    if (artistQueues.get(artistId) === next) artistQueues.delete(artistId)
  }
}
