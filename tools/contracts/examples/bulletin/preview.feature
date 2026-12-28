Feature: Article preview
  Scenario: Inspect a draft without publishing
    When I call Bulletin.working(slug="news") as draft
    Then draft is Bulletin.Version = {"revision":1}
