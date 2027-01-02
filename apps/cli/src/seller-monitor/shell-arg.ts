/** A value safe to paste back into a shell. */
export const shellArg = (value: string) => (/^[\w@./:-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`)
