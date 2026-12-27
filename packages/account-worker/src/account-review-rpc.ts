// A workspace's review (`workspace.review.*`): a holder asks people to look at what is committed, and they say LGTM or
// that it needs changes. The workspace's own object keeps it (`workspace-review.ts`); the project index keeps what each
// person's list shows. The procedure policy has checked that whoever asks holds the workspace. What a file's change was is
// read from the workspace's cloud copy, so it takes no GitHub, no machine and no Review Guide.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import {
  askWorkspaceReviewContract, getWorkspaceReviewContract, listWorkspaceReviewsContract, markWorkspaceReviewContract, ownersWorkspaceReviewContract, REVIEW_FILES_SHOWN, REVIEW_NOTE_MAX, reviewOnGitHubContract, sinceWorkspaceReviewContract, type WorkspaceReview,
} from '@gitspace/protocol/rpc-contract';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import { projectRepositories } from '@gitspace/protocol/project-authority';
import { locate, workspaceRepositories } from '@gitspace/protocol/workspace-repositories';
import { readInspectorContext, type InspectorCloudContext } from './account-inspector-data.js';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { accountObject } from './account-objects.js';
import { cloudCodeOwners, cloudRepositoryDiff, cloudRepositoryStatus, cloudReviewChanges, reviewCommits, withCloudCheckout, withPinnedCloudCheckout } from './cloud-repository.js';
import { clientLabel, DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE, deviceAuthority } from './device-authority.js';
import type { ProjectViewer } from './project-authority.js';
import { reviewLine } from './github-pull-review.js';
import { acrossRelease } from './release-worker.js';
import { projectRefusal } from './runtime-access.js';
import { setCloudWorkspacePhase } from './cloud-workspace-lifecycle.js';
import { phaseRefusal } from './turn-starters.js';
import { fileOwners, heldFiles, reviewNeeds, reviewStanding, reviewSummary, type ReviewAsk, type ReviewChange, type ReviewCommits, type ReviewFile, type ReviewNow, type ReviewOwnersFile, type ReviewPoint, type ReviewTeam } from './workspace-review.js';
import type { SpaceAuthorityDO } from './space-authority.js';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** A workspace the caller cannot see. */
class ReviewWorkspaceMissing extends Error {}
/** A workspace the caller sees, and the object that keeps its review. */
interface ReviewPlace { projectId: string; source: InspectorCloudContext; identity: { projectId: string; workspaceId: string }; authority: DurableObjectStub<SpaceAuthorityDO> }

/** Files whose change is another now than in the version, or gone from it. */
function changedSince(files: readonly ReviewChange[], now: readonly ReviewChange[]): number {
  const known = new Map(files.map((file) => [file.path, file.fingerprint])), left = new Set(known.keys());
  let changed = 0;
  for (const change of now) { left.delete(change.path); if (known.get(change.path) !== change.fingerprint) changed++; }
  return changed + left.size;
}

export function reviewCloudProcedures(env: Env, userId: string, deviceId: string, viewer: ProjectViewer) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const index = accountObject(env.USER_PROJECTS, userId), vault = accountObject(env.CREDENTIALS, userId);

  const located = async (workspaceId: string): Promise<ReviewPlace> => {
    const projectId = await index.locateWorkspace(workspaceId, viewer);
    if (projectId === null) throw new ReviewWorkspaceMissing(workspaceId);
    const source = await readInspectorContext(env, userId, workspaceId, projectId);
    if (source.workspace.kind === 'base') throw new Error('A project’s own space has no changes to review');
    return { projectId, source, identity: { projectId, workspaceId }, authority: accountObject(env.SPACE_AUTHORITY, `${userId}:${workspaceId}`) };
  };
  /** What is committed now against the base, read only when a head is another than the version's. */
  const compared = async (source: InspectorCloudContext, { version, heads }: ReviewNow): Promise<Pick<WorkspaceReview, 'changed' | 'problem'>> => {
    const repositories = Object.keys(heads);
    if (!repositories.length) return { changed: null, problem: 'Nothing is committed here yet' };
    const problem = (commits: ReviewCommits) => Object.values(commits).some(({ began }) => began) ? 'This branch can’t be compared with its base, so only what changed since this workspace began is shown' : null;
    if (version && repositories.every((repoId) => version.repositories[repoId]?.head === heads[repoId])) return { changed: 0, problem: problem(version.repositories) };
    try {
      const commits = await reviewCommits(env, source, heads);
      return { changed: changedSince(version?.files ?? [], await cloudReviewChanges(env, userId, source, commits, version?.files ?? [])), problem: problem(commits) };
    } catch (error) { return { changed: null, problem: message(error) }; }
  };

  /** The team as CODEOWNERS and a review need it: only people who can open the project's workspaces are anybody here. */
  const peopleOf = async (projectId: string): Promise<{ team: ReviewTeam; here: ReadonlySet<string>; nameOf(principalId: string): string }> => {
    const [people, logins, members, roles] = await Promise.all([vault.teamPeople(), vault.githubLogins(), index.projectMembers(projectId), index.projectRoles()]);
    const known = new Map(people.map((person) => [person.principalId, person])), roleOf = new Map(members.map((member) => [member.principalId, member.roleId]));
    const inside = people.filter((person) => person.kind === 'person' && person.status === 'active' && (person.accountRole === 'owner' || roleOf.has(person.principalId))), here = new Set(inside.map((person) => person.principalId));
    const ship = new Set(roles.filter((role) => role.allowed.includes('phase.ship')).map((role) => role.roleId));
    return {
      here,
      team: {
        names: new Map([
          ...inside.flatMap((person): [string, string][] => person.email ? [[person.email.toLowerCase(), person.principalId]] : []),
          ...logins.flatMap(({ principalId, login }): [string, string][] => here.has(principalId) ? [[`@${login.toLowerCase()}`, principalId]] : []),
        ]),
        leads: inside.filter((person) => person.accountRole !== 'member' || ship.has(roleOf.get(person.principalId) ?? '')).map((person) => person.principalId),
      },
      nameOf: (principalId) => known.get(principalId)?.displayName ?? known.get(principalId)?.email ?? principalId,
    };
  };
  /** The files as they are committed now, whose each change is and who owns it. `next`: the version asking makes of them;
   * null when the newest one holds the same. */
  const committed = async ({ source, identity }: ReviewPlace, { version, heads, hands }: ReviewNow): Promise<{ files: readonly ReviewFile[]; codeowners: readonly ReviewOwnersFile[]; next: ReviewAsk['version'] }> => {
    if (!Object.keys(heads).length) throw new Error('Nothing is committed here yet');
    const repositories = await reviewCommits(env, source, heads), changes = await cloudReviewChanges(env, userId, source, repositories, version?.files ?? []);
    if (!changes.length) throw new Error('There is nothing to look at: what is committed here is what the base has');
    if (version && changedSince(version.files, changes) === 0) return { files: version.files, codeowners: version.codeowners, next: null };
    const points: ReviewPoint[] = [];
    for (const hand of hands) {
      let fingerprints: Map<string, string> | null = null;
      try { fingerprints = new Map((await cloudReviewChanges(env, userId, source, await reviewCommits(env, source, hand.heads), changes)).map((change) => [change.path, change.fingerprint])); }
      catch (error) { console.error(JSON.stringify({ event: 'review_hand_unread', workspaceId: identity.workspaceId, message: message(error) })); }
      points.push({ before: hand.before, fingerprints });
    }
    const [handle, found] = await Promise.all([index.workspaceHandle(identity.workspaceId, viewer), cloudCodeOwners(env, source, Object.keys(heads))]);
    const list = workspaceRepositories(source.workspace), files = heldFiles(changes, version?.files ?? [], points, handle?.holders.map((holder) => holder.principalId) ?? []).map((file) => {
      const at = locate(list, file.path);
      return { ...file, rule: at ? found.find(({ repoId }) => repoId === file.repoId)?.owners?.ruleFor(at.repoPath) ?? null : null };
    });
    const codeowners = found.map(({ owners: _owners, ...file }) => file);
    return { files, codeowners, next: { repositories, files, codeowners, lastHand: hands.at(-1)?.seq ?? 0 } };
  };

  const view = async (place: ReviewPlace): Promise<WorkspaceReview> => {
    const [stored, { team, here, nameOf }] = await Promise.all([place.authority.review(place.identity), peopleOf(place.projectId)]), summary = reviewSummary(stored, team), { version, asked } = stored;
    const [now, uncommitted] = await Promise.all([
      compared(place.source, stored),
      // A checkout that can't be read says so in `problem`.
      withCloudCheckout(env, userId, place.source, 'current', null, async (checkout) => (await cloudRepositoryStatus(checkout, 'current', null)).length).catch(() => 0),
      summary && index.workspaceReviewed(place.identity.workspaceId, summary),
    ]);
    const named = (principalId: string): { principalId: string; name: string } => ({ principalId, name: nameOf(principalId) }), you = reviewStanding(stored, viewer.principalId, team);
    return {
      workspaceId: place.identity.workspaceId,
      version: version && {
        n: version.n, at: version.at, askedBy: named(version.by), fileCount: version.files.length,
        repositories: Object.entries(version.repositories).map(([repoId, { path, head, base }]) => ({ repoId, path, head, base })),
        files: version.files.slice(0, REVIEW_FILES_SHOWN).map(({ path, status, additions, deletions }) => ({ path, status, additions, deletions })),
      },
      people: (summary?.people ?? []).map(({ principalId }) => {
        const { said, before, own, left } = reviewStanding(stored, principalId, team);
        return {
          ...named(principalId), asked: asked.includes(principalId), ownFiles: own.length, toLook: left.length, here: here.has(principalId),
          said: said && { decision: said.decision, version: said.n, at: said.at, note: said.note, noteId: said.noteId, via: said.via },
          before: before && { decision: before.decision, version: before.n },
        };
      }),
      needs: reviewNeeds(stored, team).map(({ rule, files, people, outside, byLead, state }) => ({ line: rule.line, pattern: rule.pattern, people: people.map(named), outside, byLead, files: files.slice(0, REVIEW_FILES_SHOWN), fileCount: files.length, state })),
      codeowners: (version?.codeowners ?? []).map(({ path, problem, skipped }) => ({ path, problem, skipped })),
      you: { ownFiles: you.own.length, toLook: you.left.length, files: you.left.slice(0, REVIEW_FILES_SHOWN), since: you.before?.n ?? null },
      ...now, uncommitted,
    };
  };
  const callerDevice = async () => {
    const authority = await deviceAuthority(env).current();
    if (!authority) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
    return authority.device(deviceId, Date.now());
  };
  const via = async (): Promise<string | null> => clientLabel(await callerDevice());
  /** Refuses anybody in `people` who can't look: a bot, someone who left, someone outside the project, the asker. */
  const mayLook = async (people: readonly string[], projectId: string): Promise<void> => {
    const team = new Map((await vault.teamPeople()).map((person) => [person.principalId, person]));
    for (const principalId of people) {
      const person = team.get(principalId), name = person?.displayName ?? person?.email ?? principalId;
      if (principalId === viewer.principalId) throw new Error('Ask somebody else: it’s you who asks');
      if (person?.kind !== 'person' || person.status !== 'active') throw new Error(`${name} can’t look at it: only people on the team can`);
      if ((await index.projectAccess({ principalId, accountRole: person.accountRole }, projectId)).status !== 'member') throw new Error(`${name} isn’t in the project`);
    }
  };

  const list = server.implement(listWorkspaceReviewsContract).handler(async ({ errors }) => {
    try {
      const [reviews, people] = await Promise.all([index.workspaceReviews(viewer), vault.teamPeople()]);
      const names = new Map(people.map((person) => [person.principalId, { principalId: person.principalId, name: person.displayName ?? person.email ?? person.principalId }]));
      return ok(reviews.map((review) => ({
        ...review, askedBy: names.get(review.askedBy) ?? { principalId: review.askedBy, name: review.askedBy },
        people: review.people.map((person) => ({ ...person, name: names.get(person.principalId)?.name ?? person.principalId })),
      })));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read your reviews', message: message(error) })); }
  });
  const get = server.implement(getWorkspaceReviewContract).handler(async ({ input, errors }) => {
    try { return ok(await view(await located(input.workspaceId))); }
    catch (error) { return err(error instanceof ReviewWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'read the review', message: message(error) })); }
  });
  const ask = server.implement(askWorkspaceReviewContract).handler(async ({ input, errors }) => {
    try {
      const place = await located(input.workspaceId), stored = await place.authority.review(place.identity), people = [...new Set(input.people)];
      const asks = { seen: stored.version?.n ?? 0, people, by: viewer.principalId };
      if (!people.length) await place.authority.reviewAsk(place.identity, { ...asks, version: null });
      else {
        await mayLook(people, place.projectId);
        const [{ files, next }, { team, nameOf }] = await Promise.all([committed(place, stored), peopleOf(place.projectId)]);
        // Their LGTM would count for nothing, and the review would wait for it.
        const author = people.find((principalId) => files.every((file) => file.heldBy.includes(principalId) && !fileOwners(file, team)?.people.includes(principalId)));
        if (author !== undefined) throw new Error(`${nameOf(author)} made all of these changes: ask somebody else`);
        await place.authority.reviewAsk(place.identity, { ...asks, version: next });
        // Asked from Work, it goes into Review where the asker's role may move it there. One stacked on a workspace still
        // in Work stays (no workspace is ahead of its parent), and people are asked all the same.
        const move = { projectId: place.projectId, phase: 'review', by: { principalId: viewer.principalId }, workspaceId: input.workspaceId } as const;
        if (place.source.workspace.phase === 'code' && await phaseRefusal(env, move) === null) await setCloudWorkspacePhase(env, userId, RuntimeIdentitySchema.parse(place.identity), 'review', 'code', { principalId: viewer.principalId, via: await via(), deviceId, requestId: null }).catch(() => undefined);
      }
      return ok(await view(place));
    } catch (error) { return err(error instanceof ReviewWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'ask for a review', message: message(error) })); }
  });
  const mark = server.implement(markWorkspaceReviewContract).handler(async ({ input, errors }) => {
    try {
      const place = await located(input.workspaceId), note = input.note?.trim() || null;
      if ((await vault.teamPeople()).find((person) => person.principalId === viewer.principalId)?.kind !== 'person') throw new Error('A bot can’t review: a person does');
      if (note !== null && note.length > REVIEW_NOTE_MAX) throw new Error(`Keep the note to ${REVIEW_NOTE_MAX} characters`);
      if (input.decision === 'changes') {
        if (note === null) throw new Error('Say what needs to change');
        if ((await index.workspaceHandle(input.workspaceId, viewer))?.holders.some((holder) => holder.principalId === viewer.principalId)) throw new Error('You hold this workspace: tell the agent what to change');
        const refusal = projectRefusal(await index.projectAccess(viewer, place.projectId), 'chatter.post');
        if (refusal !== null) throw new Error(refusal);
      }
      await place.authority.reviewMark(place.identity, input.version, { principalId: viewer.principalId, via: await via(), decision: input.decision, note });
      return ok(await view(place));
    } catch (error) { return err(error instanceof ReviewWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'say what you think of it', message: message(error) })); }
  });
  const github = server.implement(reviewOnGitHubContract).handler(async ({ input, errors }) => {
    try {
      // GitHub takes it as the person's own word, so nothing that acts for them may give it.
      if ((await callerDevice())?.kind !== 'browser') throw new Error('A review on GitHub is given in a signed-in GitSpace browser');
      const place = await located(input.workspaceId), note = input.note?.trim() || null, { version, heads } = await place.authority.review(place.identity);
      if (input.version !== null && version?.n !== input.version) throw new Error('A newer version is out: look at what changed first');
      const looked = input.version === null ? heads : Object.fromEntries(Object.entries(version?.repositories ?? {}).map(([repoId, { head }]) => [repoId, head]));
      const commits = new Map(projectRepositories(place.source.project).flatMap(({ id, url }): [string, string][] => { const name = url && githubRepositoryOf(url), commit = looked[id]; return name && commit ? [[name.toLowerCase(), commit]] : []; }));
      const linked = await acrossRelease(() => accountObject(env.PROJECT_AUTOMATIONS, `${userId}:${place.projectId}`).workspacePullRequests(place.projectId, input.workspaceId));
      const pulls = linked.flatMap(({ repository, number }) => { const commit = commits.get(repository.toLowerCase()); return commit ? [{ repository, number, commit }] : []; });
      return ok({ line: pulls.length ? reviewLine(input.decision, await acrossRelease(() => accountObject(env.GITHUB_APP, userId).reviewAsPerson(viewer.principalId, place.projectId, pulls, input.decision, note))) : null });
    } catch (error) { return err(error instanceof ReviewWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'review it on GitHub', message: message(error) })); }
  });
  const since = server.implement(sinceWorkspaceReviewContract).handler(async ({ input, errors }) => {
    try {
      const place = await located(input.workspaceId), [stored, { team }] = await Promise.all([place.authority.review(place.identity), peopleOf(place.projectId)]), { left, before } = reviewStanding(stored, viewer.principalId, team);
      if (!stored.version || !before) throw new Error('There is no earlier version you said something of');
      // From the head they looked at to the newest version's; a repository that came since, from its base.
      const commits = Object.fromEntries(Object.entries(stored.version.repositories).map(([repoId, { head, base }]) => [repoId, { head, base: before.repositories[repoId]?.head ?? base }]));
      return ok(await withPinnedCloudCheckout(env, place.source, commits, (checkout) => cloudRepositoryDiff(env, userId, checkout, 'base', null, new Set(left.slice(0, REVIEW_FILES_SHOWN)))));
    } catch (error) { return err(error instanceof ReviewWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'read what changed since', message: message(error) })); }
  });
  const owners = server.implement(ownersWorkspaceReviewContract).handler(async ({ input, errors }) => {
    try {
      const place = await located(input.workspaceId), [stored, { team, nameOf }] = await Promise.all([place.authority.review(place.identity), peopleOf(place.projectId)]), { files, codeowners } = await committed(place, stored);
      const people = new Map<string, number>(), outside = new Map<string, number>();
      let unowned = 0, you = 0, byLead = 0;
      for (const file of files) {
        const owned = fileOwners(file, team);
        if (!owned) { unowned++; continue; }
        if (owned.byLead) { byLead++; continue; }
        if (!owned.people.length) for (const owner of owned.outside) outside.set(owner, (outside.get(owner) ?? 0) + 1);
        // Their own change, that only they own: nobody else has to be asked about it.
        if (owned.people.includes(viewer.principalId) && file.heldBy.includes(viewer.principalId)) { you++; continue; }
        for (const principalId of owned.people) people.set(principalId, (people.get(principalId) ?? 0) + 1);
      }
      return ok({
        people: [...people].filter(([principalId]) => principalId !== viewer.principalId).map(([principalId, fileCount]) => ({ principalId, name: nameOf(principalId), fileCount })),
        outside: [...outside].map(([owner, fileCount]) => ({ owner, fileCount })), you, byLead, unowned: codeowners.length ? unowned : 0, codeowners: codeowners.map(({ path, problem, skipped }) => ({ path, problem, skipped })),
      });
    } catch (error) { return err(error instanceof ReviewWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'read who has to look', message: message(error) })); }
  });
  return { list, get, since, owners, ask, mark, github };
}
