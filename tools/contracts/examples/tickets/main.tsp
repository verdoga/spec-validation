import "@spec-validation/contracts";

using Spec;

namespace TicketDesk;

scalar OpeningId extends string;
model Ticket { number: string; }
model Issued { ticket: Ticket; }
model Unavailable { reason: string; }
model Reservations { pending?: Ticket; }
enum Site { issue, release }

op issue(): Issued;
op release(ticket: Ticket): void;

@snapshot(Reservations, OpeningId)
@stateFlow(#{
  mode: "store", state: "new.data.pending", value: "result.ticket",
  key: #["arg.opening", "arg.request"],
  when: #{`is`: #[#{path: "result"}, "TicketDesk.Issued"]},
})
op reserve(opening: OpeningId, request: string): Issued | Unavailable;

@snapshot(Reservations, OpeningId)
@call(Site.issue, issue)
@stateFlow(#{
  mode: "store", state: "new.data.pending", value: "steps.TicketDesk.Site.issue.result.ticket",
  key: #["arg.opening", "arg.request"],
})
op reserveAtDesk(opening: OpeningId, request: string): void;

@snapshot(Reservations, OpeningId)
@stateFlow(#{
  mode: "close", state: "old.data.pending", value: "arg.ticket",
  key: #["arg.opening", "arg.request"],
})
op confirm(opening: OpeningId, request: string, ticket: Ticket): void;

@snapshot(Reservations, OpeningId)
@call(Site.release, release)
@stateFlow(#{
  mode: "close", state: "old.data.pending", value: "steps.TicketDesk.Site.release.arg.ticket",
  key: #["arg.opening", "arg.request"],
})
op cancel(opening: OpeningId, request: string): void;
