Feature: Rejected delivery
  Scenario: Предел превышен
    Given a Parcel.Id "p" as parcel
    When I call Parcel.dispatch(id=$parcel, weight=11) as delivery
    And I call Parcel.prepare(id=$parcel, weight=11) as ticket at delivery.Parcel.Step.prepare
    Then ticket is "heavy"
    And state Parcel.Phase.Rejected
    And delivery is void

  Scenario: Наклейка от другой посылки
    When I call Parcel.prepare(id="p", weight=1) as ticket
    Then ticket is Parcel.Label = {"id":"p"}
    And state Parcel.Phase.Ready
    When I call Parcel.send(id="p", label={"id":"q"}) as sent
    Then violation PRECONDITION_FAILED
