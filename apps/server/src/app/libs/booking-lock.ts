const bookingQueues = new Map<string, Promise<unknown>>()

/**
 * One cancel or balance charge at a time per booking (the server runs as a single process).
 * Order: take this before the quote money lock, never the other way round.
 */
export const acquireBookingLock = async (bookingId: string): Promise<() => void> => {
  const previous = bookingQueues.get(bookingId) || Promise.resolve()
  let done = () => {}
  const current = new Promise<void>((resolve) => (done = resolve))
  const tail = previous.then(() => current)
  bookingQueues.set(bookingId, tail)
  await previous

  return () => {
    done()
    if (bookingQueues.get(bookingId) === tail) bookingQueues.delete(bookingId)
  }
}

export const withBookingLock = async <T>(bookingId: string, task: () => Promise<T>): Promise<T> => {
  const release = await acquireBookingLock(String(bookingId))
  try {
    return await task()
  } finally {
    release()
  }
}
