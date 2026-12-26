/**
 * The error of a refused group operation. In its own module so the main entry's
 * declarations never reach Baileys' types through `groups.ts`.
 */
import { ProviderError } from '@botmesh/core'

/**
 * WhatsApp refused a `provider.groups` operation. `code` is its answer: `401` and `403` usually
 * mean the bot is not an admin (or not a member), `404` no such group and `410` a revoked invite.
 */
export class GroupRequestError extends ProviderError {
  constructor(public readonly code: number, message: string) {
    super(message)
    this.name = 'GroupRequestError'
  }
}
