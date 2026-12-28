import "@spec-validation/contracts";
using Spec;
namespace Approval;

@protocol(Phase.Pending, string, {terminal: [Phase.Approved]})
enum Phase { Pending, Approved }

op requested(): int32;
op estimated(): int32;

@requires(#{gt: #[#{path: "arg.amount"}, 0]})
@transition(Phase.Pending, Phase.Approved, void)
op approve(id: string, amount: int32): void;

op notify(): void;

enum Step { request, estimate, approve, notify }
@call(Step.request, requested)
@call(Step.estimate, estimated)
@call(Step.approve, approve)
@flow(Step.request, int32, Step.approve, approve::parameters.amount)
@call(Step.notify, notify, {after: Step.approve})
op process(): void;
