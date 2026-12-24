// Opaque tokens for work the researcher has started but not finished (a file read for import, a data dictionary
// waiting to be applied). Each token belongs to the project that was open when it was issued: it cannot be
// redeemed in another project, and every token is dropped when the open project changes.
import { randomUUID } from 'node:crypto'

export class ProjectTokens<T> {
  private readonly items = new Map<string, { owner: string; value: T }>()

  /** Stores a value for the project at `owner` (its folder) and returns a new token for it. */
  issue(owner: string, value: T): string {
    const token = randomUUID()
    this.items.set(token, { owner, value })
    return token
  }

  /** The value for a token, or undefined when it is unknown, was discarded, or belongs to another project. */
  get(owner: string | null, token: string): T | undefined {
    const e = this.items.get(token)
    return e && owner !== null && e.owner === owner ? e.value : undefined
  }

  delete(token: string): boolean {
    return this.items.delete(token)
  }

  /** Forgets every token. Call whenever a project is opened, created or closed. */
  clear() {
    this.items.clear()
  }

  get size(): number {
    return this.items.size
  }
}
