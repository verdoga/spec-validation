import "../src/decorators.mjs";

using TypeSpec.Reflection;

namespace Spec;

/** Связь между конечным множеством состояний и начальной позицией протокола. */
extern dec protocol(target: Enum, initial: EnumMember, scope?: Scalar, rule?: Model);
/** Идентификатор получателя вызова, передаваемый отдельно от аргументов. */
extern dec receiver(target: Operation, scope: Scalar);
/** Наблюдаемые данные до и после операции, при необходимости на отдельный ключ. */
extern dec snapshot(target: Operation, data: Model, scope?: Scalar);
/** Конечная модель сбоя между записями и фиксацией, отката и восстановления. */
extern dec recoveryPlan(target: Operation, options: valueof unknown);
/** Передача происхождения через поле снимка с типизированным ключом. */
extern dec stateFlow(target: Operation, options: valueof unknown);
extern dec transition(target: Operation, from: EnumMember, to: EnumMember, outcome: unknown, rule?: Model, guard?: valueof unknown);
/** Независимое разрешение или запрещение исхода в состоянии до вызова. */
extern dec outcome(target: Operation, from: EnumMember, result: unknown, mode: valueof ("allowed" | "forbidden"));
extern dec call(target: Operation, site: EnumMember, callee: Operation, rule?: Model, guard?: valueof unknown);
extern dec inputFlow(target: Operation, source: ModelProperty, to: EnumMember, parameter: ModelProperty, rule?: Model);
extern dec returnFlow(target: Operation, from: EnumMember, result: unknown, outcome: unknown, rule?: Model);
extern dec flow(target: Operation, from: EnumMember, result: unknown, to: EnumMember, parameter: ModelProperty, rule?: Model);
extern dec derive(target: Operation, from: EnumMember, result: unknown, to: EnumMember, parameter: ModelProperty, via: Operation, rule?: Model);

extern dec requires(target: Operation, condition: valueof unknown);
extern dec ensures(target: Operation, condition: valueof unknown);
extern dec invariant(target: Operation | Model | ModelProperty, condition: valueof unknown);
/** Обоснованное исключение из расчёта полноты формализации. */
extern dec formalizationException(target: Operation | Model, reason: valueof string);

extern dec reads(target: Operation, resource: unknown, guard?: valueof unknown);
extern dec writes(target: Operation, resource: unknown, guard?: valueof unknown);
extern dec creates(target: Operation, resource: unknown, guard?: valueof unknown);
extern dec consumes(target: Operation, resource: unknown, guard?: valueof unknown);
extern dec invalidates(target: Operation, resource: unknown, guard?: valueof unknown);

extern dec acquires(target: Operation, resource: unknown, guard?: valueof unknown);
extern dec releases(target: Operation, resource: unknown, guard?: valueof unknown);
extern dec exclusive(target: Operation, resource: unknown, guard?: valueof unknown);
extern dec atomic(target: Operation, resource: unknown, guard?: valueof unknown);

extern dec emits(target: Operation, event: unknown, guard?: valueof unknown);
extern dec handles(target: Operation, event: unknown, guard?: valueof unknown);
extern dec trigger(target: Operation, event: unknown, guard?: valueof unknown);
extern dec authorizedBy(target: Operation, permission: unknown, guard?: valueof unknown);

extern dec forbids(target: Operation, callee: Operation, guard?: valueof unknown);
extern dec finally(target: Operation, callee: Operation, guard?: valueof unknown);
extern dec compensates(target: Operation, callee: Operation, guard?: valueof unknown);
extern dec waitsFor(target: Operation, callee: Operation, guard?: valueof unknown);

extern dec `async`(target: Operation);
extern dec idempotent(target: Operation);
extern dec cancellable(target: Operation);
extern dec timeout(target: Operation, milliseconds: valueof (int32 | Record<unknown>));
extern dec retry(target: Operation, attempts: valueof (int32 | Record<unknown>));
extern dec scheduled(target: Operation, milliseconds: valueof (int32 | Record<unknown>));
extern dec parallel(target: Operation, left: EnumMember, right: EnumMember);
extern dec join(target: Operation, left: EnumMember, right: EnumMember);
extern dec delivers(target: Operation, event: unknown, count: valueof int32);
