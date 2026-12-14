// The webhook route's default, as an import-free leaf: the onboarding step
// that names it must not load the receiver (and through it the state store).

/** The route the receiver listens on, and the one the webhook healer reads back, unless configured. */
export const DEFAULT_WEBHOOK_PATH = "/webhook";
