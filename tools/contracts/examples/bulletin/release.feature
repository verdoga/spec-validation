# language: ru
Функция: Выпуск статьи
  Сценарий: Публикация утверждённой версии и анонс после двух копий
    Дано значение Bulletin.Slug "news" как slug
    Когда вызываю Bulletin.release(slug=$slug) как job
    И вызываю Bulletin.approved(slug=$slug) как checked на job.Bulletin.Step.approved
    Тогда checked имеет тип Bulletin.Version = {"revision":1}
    Когда вызываю Bulletin.working(slug=$slug) как draft на job.Bulletin.Step.working
    Тогда draft имеет тип Bulletin.Version = {"revision":1}
    Когда вызываю Bulletin.publish(slug=$slug, version=$checked) как article на job.Bulletin.Step.publish
    Тогда article имеет тип void
    И состояние Bulletin.Phase.Live
    Когда вызываю Bulletin.replicate(region="east") как first на job.Bulletin.Step.copy
    И вызываю Bulletin.replicate(region="west") как second на job.Bulletin.Step.copy
    И вызываю Bulletin.announce() как notice на job.Bulletin.Step.announce
    Тогда job имеет тип void

  Сценарий: Версию с нулевым номером нельзя опубликовать
    Когда вызываю Bulletin.publish(slug="news", version={"revision":0}) как article
    Тогда нарушение PRECONDITION_FAILED
