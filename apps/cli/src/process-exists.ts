/**
 * A signal-0 probe of a process id. `present` covers EPERM (the process exists,
 * owned by someone else); `unknown` is any other failure.
 */
export function probeProcess(pid: number): 'present' | 'absent' | 'unknown' {
  try {
    process.kill(pid, 0)
    return 'present'
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'EPERM' ? 'present' : code === 'ESRCH' ? 'absent' : 'unknown'
  }
}

/** Whether a process with this id exists. */
export function processExists(pid: number): boolean {
  return probeProcess(pid) === 'present'
}
