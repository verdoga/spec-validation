# language: ru
Функция: Отправка посылки
  Предыстория:
    Дано состояние Parcel.Phase.Queued
    И значение Parcel.Id "p" как parcel

  Структура сценария: Посылка весом <weight> кг
    Когда вызываю Parcel.dispatch(id=$parcel, weight=<weight>) как delivery
    И вызываю Parcel.prepare(id=$parcel, weight=<weight>) как ticket на delivery.Parcel.Step.prepare
    Тогда ticket имеет тип Parcel.Label = {"id":"p"}
    И состояние Parcel.Phase.Ready
    Когда вызываю Parcel.send(id=$parcel, label=$ticket) как sent на delivery.Parcel.Step.send
    Тогда sent имеет тип void
    И состояние Parcel.Phase.Sent
    И delivery имеет тип void
    Примеры:
      | weight |
      | 1      |
      | 10     |

  Сценарий: Нулевой вес
    Когда вызываю Parcel.dispatch(id=$parcel, weight=0) как delivery
    Тогда нарушение PRECONDITION_FAILED
