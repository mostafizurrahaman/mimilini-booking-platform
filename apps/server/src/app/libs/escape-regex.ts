/** Makes user-typed search text safe to use inside a RegExp or $regex. */
export const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
