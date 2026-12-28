import "@spec-validation/contracts";
using Spec;
namespace Meter;

@minLength(1)
scalar Id extends string;

@protocol(Phase.Idle, Id, {instances: true, terminal: [Phase.Done]})
enum Phase { Idle, Active, Done }

model Reading {
  @invariant(#{le: #[#{path: "self"}, 1000]})
  total: uint32;
  @invariant(#{ne: #[#{path: "self"}, ""]})
  unit: string;
}

@error model Refused {
  @invariant(#{ne: #[#{path: "self"}, ""]})
  reason: string;
}

@snapshot(Reading, Id)
@transition(Phase.Idle, Phase.Active, void)
@requires(#{eq: #[#{path: "old.data.total"}, 0]})
@ensures(#{changed: "data.total"})
@ensures(#{unchanged: "data.unit"})
@ensures(#{eq: #[#{path: "new.data.total"}, #{path: "arg.amount"}]})
op start(id: Id, amount: uint32): void;

@snapshot(Reading, Id)
@atomic(Reading)
@transition(Phase.Active, Phase.Active, Refused)
@transition(Phase.Active, Phase.Done, true)
@ensures(#{implies: #[#{eq: #[#{path: "result"}, true]}, #{unchanged: "data"}]})
op finish(id: Id): true | Refused;
