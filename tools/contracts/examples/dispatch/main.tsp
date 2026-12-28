import "@spec-validation/contracts";
using Spec;
namespace Parcel;

@minLength(1)
scalar Id extends string;

model Label {
  id: Id;
}

@protocol(Phase.Queued, Id, {terminal: [Phase.Sent, Phase.Rejected]})
enum Phase { Queued, Ready, Sent, Rejected }

enum Step { prepare, send }

@transition(Phase.Queued, Phase.Ready, Label)
@transition(Phase.Queued, Phase.Rejected, "heavy")
@ensures(#{eq: #[#{le: #[#{path: "arg.weight"}, 10]}, #{`is`: #[#{path: "result"}, "Parcel.Label"]}]})
@ensures(#{implies: #[
  #{`is`: #[#{path: "result"}, "Parcel.Label"]},
  #{eq: #[#{path: "result.id"}, #{path: "arg.id"}]}
]})
op prepare(id: Id, weight: int32): Label | "heavy";

@transition(Phase.Ready, Phase.Sent, void)
@requires(#{eq: #[#{path: "arg.label.id"}, #{path: "arg.id"}]})
op send(id: Id, label: Label): void;

@requires(#{gt: #[#{path: "arg.weight"}, 0]})
@call(Step.prepare, prepare)
@call(Step.send, send, {after: Step.prepare, on: Label, count: 1})
@flow(Step.prepare, Label, Step.send, send::parameters.label)
@ensures(#{and: #[
  #{eq: #[#{path: "arg.weight"}, #{path: "steps.Parcel.Step.prepare.arg.weight"}]},
  #{eq: #[#{path: "arg.id"}, #{path: "steps.Parcel.Step.prepare.arg.id"}]}
]})
op dispatch(id: Id, weight: int32): void;
