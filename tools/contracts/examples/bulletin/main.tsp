import "@spec-validation/contracts";
using Spec;
namespace Bulletin;

scalar Slug extends string;
model Version { revision: int32; }

@protocol(Phase.Staged, Slug, {terminal: [Phase.Live]})
enum Phase { Staged, Live }

op approved(slug: Slug): Version;
op working(slug: Slug): Version;

@requires(#{gt: #[#{path: "arg.version.revision"}, 0]})
@transition(Phase.Staged, Phase.Live, void)
op publish(slug: Slug, version: Version): void;

op replicate(region: string): void;
op announce(): void;

enum Step { approved, working, publish, copy, announce }
@call(Step.approved, approved)
@call(Step.working, working)
@call(Step.publish, publish)
@flow(Step.approved, Version, Step.publish, publish::parameters.version)
@call(Step.copy, replicate, {after: Step.publish, count: 2})
@call(Step.announce, announce, {after: Step.copy})
op release(slug: Slug): void;
