/**
 * Services: what the library asks of the world outside it. An effect never
 * sends anything itself: it `emit`s a message, stored in the outbox with the
 * action and delivered after commit.
 */
import { f, type ServiceHistory } from "ontic"
import { Schema } from "effect"

/** A message to one member. */
export const Notice = Schema.Struct({ member: f.ref("Member").schema, text: Schema.String })

export const services = { Notice }

/** Every version's service Schemas: a stored message is decoded with the Schema of the version that wrote it. */
export const serviceHistory: ServiceHistory = [{ since: 1, services }]
