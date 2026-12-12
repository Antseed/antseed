/** `read`'s answer if it comes within `ms`, else `fallback`; the read goes on either way (its errors are the caller's). */
export async function withDeadlineFallback<T, F>(read: () => Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<F>((resolve) => { timer = setTimeout(() => resolve(fallback), ms) })
  try {
    return await Promise.race([read(), deadline])
  } finally {
    clearTimeout(timer)
  }
}
