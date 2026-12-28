# language: ru
Функция: Подтверждение заявки
  Сценарий: Принять запрошенную сумму и отправить уведомление
    Когда вызываю Approval.process() как job
    И вызываю Approval.requested() как request на job.Approval.Step.request
    Тогда request имеет тип int32 = 1
    Когда вызываю Approval.estimated() как estimate на job.Approval.Step.estimate
    Тогда estimate имеет тип int32 = 1
    Когда вызываю Approval.approve(id="x", amount=$request) как approved на job.Approval.Step.approve
    Тогда approved имеет тип void
    И состояние Approval.Phase.Approved
    Когда вызываю Approval.notify() как notice на job.Approval.Step.notify
    Тогда job имеет тип void

  Структура сценария: Отклонить сумму <amount>
    Когда вызываю Approval.approve(id="x", amount=<amount>) как approved
    Тогда нарушение PRECONDITION_FAILED
    Примеры:
      | amount |
      | -1     |
      | 0      |

  Сценарий: Подтвердить заявку напрямую
    Когда вызываю Approval.approve(id="x", amount=1) как approved
    Тогда approved имеет тип void
    И состояние Approval.Phase.Approved
