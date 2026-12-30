import "@spec-validation/contracts";

using Spec;

namespace ReleaseDesk;

model Publication { manifest: string; summary: string; }
model Done {}
@error model Interrupted {}
@error model RecoveryRequired {}

enum Site { manifest, summary, commit, rollback, recover, read }

op replace(value: string): Done | Interrupted;
op confirm(): Done | Interrupted;
op undo(): Done | Interrupted;
op replay(): Done | Interrupted;
op open(): Publication | RecoveryRequired;

@snapshot(Publication)
@call(Site.manifest, replace)
@call(Site.summary, replace, { after: Site.manifest, on: Done })
@call(Site.commit, confirm, { after: Site.summary, on: Done })
@call(Site.rollback, undo, { after: Site.summary, on: Interrupted })
@call(Site.recover, replay, { when: { path: "arg.resume" } })
@call(Site.read, open, { when: { path: "arg.probe" } })
@recoveryPlan(#{
  writes: #[
    #{site: "ReleaseDesk.Site.manifest", field: "manifest", value: "value"},
    #{site: "ReleaseDesk.Site.summary", field: "summary", value: "value"},
  ],
  commit: "ReleaseDesk.Site.commit",
  rollback: "ReleaseDesk.Site.rollback",
  recover: "ReleaseDesk.Site.recover",
  read: "ReleaseDesk.Site.read",
  rollbackRestores: "old",
  recoverBeforeCommit: "old",
  recoverAfterCommit: "new",
  pendingRead: "blocked",
})
op publish(resume: boolean, probe: boolean): Done | Interrupted;
