import "../src/decorators.mjs";

using TypeSpec.Reflection;

namespace Spec;

/** Связь между конечным множеством состояний и начальной позицией протокола. */
extern dec protocol(target: Enum, initial: EnumMember, scope?: Scalar, rule?: Model);
extern dec transition(target: Operation, from: EnumMember, to: EnumMember, outcome: unknown, rule?: Model, guard?: valueof unknown);
extern dec call(target: Operation, site: EnumMember, callee: Operation, rule?: Model, guard?: valueof unknown);
extern dec flow(target: Operation, from: EnumMember, result: unknown, to: EnumMember, parameter: ModelProperty, rule?: Model);
extern dec derive(target: Operation, from: EnumMember, result: unknown, to: EnumMember, parameter: ModelProperty, via: Operation, rule?: Model);

extern dec requires(target: Operation, condition: valueof unknown);
extern dec ensures(target: Operation, condition: valueof unknown);
extern dec invariant(target: Operation, condition: valueof unknown);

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
extern dec timeout(target: Operation, milliseconds: valueof int32);
extern dec retry(target: Operation, attempts: valueof int32);
extern dec scheduled(target: Operation, milliseconds: valueof int32);
extern dec parallel(target: Operation, left: EnumMember, right: EnumMember);
extern dec join(target: Operation, left: EnumMember, right: EnumMember);
extern dec delivers(target: Operation, event: unknown, count: valueof int32);
