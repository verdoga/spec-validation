Feature: Восстановление двух записей публикации

  Scenario: Откат после сбоя до подтверждения фиксации
    Given snapshot before publication = {"manifest":"m1","summary":"s1"}
    When I call ReleaseDesk.publish(resume=false, probe=false) as publication
    And I call ReleaseDesk.replace(value="m2") as manifest at publication.ReleaseDesk.Site.manifest
    Then manifest is ReleaseDesk.Done
    When I call ReleaseDesk.replace(value="s2") as summary at publication.ReleaseDesk.Site.summary
    Then summary is ReleaseDesk.Interrupted
    When I call ReleaseDesk.undo() as rollback at publication.ReleaseDesk.Site.rollback
    Then rollback is ReleaseDesk.Done
    And publication is ReleaseDesk.Interrupted
    And snapshot after publication = {"manifest":"m1","summary":"s1"}

  Scenario: После неудачного отката чтение ждёт восстановления
    Given snapshot before publication = {"manifest":"m1","summary":"s1"}
    When I call ReleaseDesk.publish(resume=true, probe=true) as publication
    And I call ReleaseDesk.replace(value="m2") as manifest at publication.ReleaseDesk.Site.manifest
    Then manifest is ReleaseDesk.Done
    When I call ReleaseDesk.replace(value="s2") as summary at publication.ReleaseDesk.Site.summary
    Then summary is ReleaseDesk.Interrupted
    When I call ReleaseDesk.undo() as rollback at publication.ReleaseDesk.Site.rollback
    Then rollback is ReleaseDesk.Interrupted
    When I call ReleaseDesk.open() as read at publication.ReleaseDesk.Site.read
    Then read is ReleaseDesk.RecoveryRequired
    When I call ReleaseDesk.replay() as recover at publication.ReleaseDesk.Site.recover
    Then recover is ReleaseDesk.Done
    And publication is ReleaseDesk.Interrupted
    And snapshot after publication = {"manifest":"m1","summary":"s1"}

  Scenario: После подтверждения фиксации восстанавливается новый набор
    Given snapshot before publication = {"manifest":"m1","summary":"s1"}
    When I call ReleaseDesk.publish(resume=true, probe=true) as publication
    And I call ReleaseDesk.replace(value="m2") as manifest at publication.ReleaseDesk.Site.manifest
    Then manifest is ReleaseDesk.Done
    When I call ReleaseDesk.replace(value="s2") as summary at publication.ReleaseDesk.Site.summary
    Then summary is ReleaseDesk.Done
    When I call ReleaseDesk.confirm() as commit at publication.ReleaseDesk.Site.commit
    Then commit is ReleaseDesk.Done
    When I call ReleaseDesk.replay() as recover at publication.ReleaseDesk.Site.recover
    Then recover is ReleaseDesk.Done
    When I call ReleaseDesk.open() as read at publication.ReleaseDesk.Site.read
    Then read is ReleaseDesk.Publication = {"manifest":"m2","summary":"s2"}
    And publication is ReleaseDesk.Done
    And snapshot after publication = {"manifest":"m2","summary":"s2"}
