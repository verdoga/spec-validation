Feature: Происхождение резерва билета

  Scenario: Подтверждение и отмена двух запросов с равными билетами
    Given snapshot before first = {}
    When I call TicketDesk.reserve(opening="A", request="one") as first
    Then first is TicketDesk.Issued = {"ticket":{"number":"7"}}
    And snapshot after first = {"pending":{"number":"7"}}
    Given snapshot before second = {}
    When I call TicketDesk.reserveAtDesk(opening="B", request="one") as second
    And I call TicketDesk.issue() as issued at second.TicketDesk.Site.issue
    Then issued is TicketDesk.Issued = {"ticket":{"number":"7"}}
    And second is void
    And snapshot after second = {"pending":{"number":"7"}}
    Given snapshot before confirmed = {"pending":{"number":"7"}}
    When I call TicketDesk.confirm(opening="A", request="one", ticket=$first.ticket) as confirmed
    Then confirmed is void
    And snapshot after confirmed = {}
    Given snapshot before cancelled = {"pending":{"number":"7"}}
    When I call TicketDesk.cancel(opening="B", request="one") as cancelled
    And I call TicketDesk.release(ticket=$issued.ticket) as released at cancelled.TicketDesk.Site.release
    Then released is void
    And cancelled is void
    And snapshot after cancelled = {}

  Scenario: Без билета резерв не создаётся
    Given snapshot before first = {}
    When I call TicketDesk.reserve(opening="A", request="one") as first
    Then first is TicketDesk.Unavailable = {"reason":"Нет мест"}
    And snapshot after first = {}
