// Every event foldrun sends out by webhook, in one list (FOL-683).
//
// A project's `notify:` webhook and an account's webhook subscriptions
// (POST /v1/webhooks) send the same events with the same body. This list is
// the one place their names live: the subscription API checks `events`
// against it, the AsyncAPI document (/v1/asyncapi.json) and the OpenAPI
// document's `webhooks` describe them from it, and the docs table is
// checked against it. A new event is a new row here, and only ever added:
// a receiver may have been written against any of these names.

export interface WebhookEventInfo {
  /** The name: `X-Foldrun-Event`, and the body's `status`. */
  name: string;
  /** One line: when it is sent. */
  about: string;
  /** Is it about one run (the body carries runId, flow, verdict, cost)? */
  run: boolean;
}

export const WEBHOOK_EVENTS: readonly WebhookEventInfo[] = [
  { name: "failed", about: "a run failed", run: true },
  { name: "completed", about: "a run completed (not sent for eval cases and adhoc runs)", run: true },
  { name: "blocked", about: "a run completed but its verdict is BLOCKED: the work refused itself", run: true },
  { name: "awaiting-approval", about: "a run is waiting on a person: a gate, or a question an agent asked (body reason: \"question\")", run: true },
  { name: "quarantined", about: "a flow has stopped firing: its disable_after: tripped, or it has never completed and keeps failing the same way or lacks a secret", run: false },
  { name: "sla", about: "a run has passed its flow's sla: and is still going", run: false },
  { name: "budget", about: "a project has spent 80%, then 95%, of its budget: for the window", run: false },
  { name: "security", about: "the daily rescan found a new security finding", run: false },
  { name: "room", about: "a run has waited an hour for room to start", run: false },
  { name: "alert", about: "a threshold in alerts: was crossed", run: false },
  { name: "provider", about: "a model provider the organization uses is not answering", run: false },
  { name: "paused", about: "a flow paused itself: its work is done", run: false },
  { name: "test", about: "a test send from a person", run: false },
];

/** The names alone, in the list's order. */
export const WEBHOOK_EVENT_NAMES: readonly string[] = WEBHOOK_EVENTS.map((e) => e.name);

/** A subscription's filter word that is not an event: `asking` takes the
 *  `awaiting-approval` deliveries that are an agent's question (as
 *  `notify: events: [asking]` does), and `*` takes every event but `test`. */
export const WEBHOOK_EVENT_FILTERS: readonly string[] = ["asking", "*"];

/** Is `name` one a subscription may list? */
export function isWebhookEventFilter(name: string): boolean {
  return WEBHOOK_EVENT_NAMES.includes(name) || WEBHOOK_EVENT_FILTERS.includes(name);
}

/**
 * Does a subscription listing `events` take this event? `asking` marks a
 * question (an `awaiting-approval` send whose body says `reason:
 * "question"`). A test send is never matched here: it goes to the one
 * subscription a person tested.
 */
export function webhookEventMatches(events: readonly string[], event: string, opts: { asking?: boolean } = {}): boolean {
  if (event === "test") return false;
  if (events.includes(event) || events.includes("*")) return true;
  return opts.asking === true && events.includes("asking");
}
