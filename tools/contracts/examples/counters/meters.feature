# language: ru
Функция: Независимые счётчики
  Сценарий: Завершение после отказа
    Дано значение Meter.Id "a" как first
    И состояние Meter.Phase.Idle для $first
    И снимок до a = {"total":0,"unit":"m"}
    Когда вызываю Meter.start(id=$first, amount=3) как a
    Тогда снимок после a = {"total":3,"unit":"m"}
    И состояние Meter.Phase.Active для $first
    Дано снимок до b = {"total":0,"unit":"s"}
    Когда вызываю Meter.start(id="bb", amount=8) как b
    Тогда снимок после b = {"total":8,"unit":"s"}
    И состояние Meter.Phase.Active для "bb"
    Дано значение Meter.Reading {"unit":"m","total":3} как current
    И снимок до retry = $current
    Когда вызываю Meter.finish(id=$first) как retry
    Тогда retry имеет тип Meter.Refused = {"reason":"busy"}
    И снимок после retry = $current
    И состояние Meter.Phase.Active для "a"
    Дано снимок до completed = $current
    Когда вызываю Meter.finish(id="a") как completed
    Тогда completed имеет тип true
    И снимок после completed = $current
    И состояние Meter.Phase.Done для $first
    И состояние Meter.Phase.Active для "bb"
    Дано снимок до last = {"total":8,"unit":"s"}
    Когда вызываю Meter.finish(id="bb") как last
    Тогда last имеет тип true
    И снимок после last = {"total":8,"unit":"s"}
    И состояние Meter.Phase.Done для "bb"

  Сценарий: Повторная инициализация с ненулевым показанием
    Дано снимок до bad = {"total":1,"unit":"m"}
    Когда вызываю Meter.start(id="a", amount=2) как bad
    Тогда снимок после bad = {"total":1,"unit":"m"}
    И нарушение PRECONDITION_FAILED
