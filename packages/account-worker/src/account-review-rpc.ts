// A workspace's review (`workspace.review.*`): a holder asks people to look at what is committed, and they say LGTM or
// that it needs changes. The workspace's own object keeps it (`workspace-review.ts`); the project index keeps what each
// person's list shows. The procedure policy has checked that whoever asks holds the workspace. What a file's change was is
// read from the workspace's cloud copy, so it takes no GitHub, no machine and no Review Guide.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import {
  askWorkspaceReviewContract, getWorkspaceReviewContract, listWorkspaceReviewsContract, markWorkspaceReviewContract, REVIEW_FILES_SHOWN, REVIEW_NOTE_MAX, sinceWorkspaceReviewContract, type WorkspaceReview,
} from '@gitspace/protocol/rpc-contract';
import { readInspectorContext, type InspectorCloudContext } from './account-inspector-data.js';
import { accountObject } from './account-objects.js';
import { cloudRepositoryDiff, cloudRepositoryStatus, cloudReviewChanges, reviewCommits, withCloudCheckout, withPinnedCloudCheckout } from './cloud-repository.js';
import { clientLabel, DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE, deviceAuthority } from './device-authority.js';
import type { ProjectViewer } from './project-authority.js';
import { projectRefusal } from './runtime-access.js';
import { heldFiles, reviewStanding, reviewSummary, type ReviewAsk, type ReviewChange, type ReviewFile, type ReviewNow, type ReviewPoint } from './workspace-review.js';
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
    if (version && repositories.every((repoId) => version.repositories[repoId]?.head === heads[repoId])) return { changed: 0, problem: null };
    try { return { changed: changedSince(version?.files ?? [], await cloudReviewChanges(env, userId, source, await reviewCommits(env, source, heads), version?.files ?? [])), problem: null }; }
    catch (error) { return { changed: null, problem: message(error) }; }
  };

  const view = async (place: ReviewPlace): Promise<WorkspaceReview> => {
    const stored = await place.authority.review(place.identity), summary = reviewSummary(stored), { version, asked } = stored;
    const [people, members, now, uncommitted] = await Promise.all([
      vault.teamPeople(), index.projectMembers(place.projectId), compared(place.source, stored),
      // A checkout that can't be read says so in `problem`.
      withCloudCheckout(env, userId, place.source, 'current', null, async (checkout) => (await cloudRepositoryStatus(checkout, 'current', null)).length).catch(() => 0),
      summary && index.workspaceReviewed(place.identity.workspaceId, summary),
    ]);
    const team = new Map(people.map((person) => [person.principalId, person])), inProject = new Set(members.map((member) => member.principalId));
    const nameOf = (principalId: string): string => team.get(principalId)?.displayName ?? team.get(principalId)?.email ?? principalId;
    const you = reviewStanding(stored, viewer.principalId);
    return {
      workspaceId: place.identity.workspaceId,
      version: version && {
        n: version.n, at: version.at, askedBy: { principalId: version.by, name: nameOf(version.by) }, fileCount: version.files.length,
        repositories: Object.entries(version.repositories).map(([repoId, commits]) => ({ repoId, ...commits })),
        files: version.files.slice(0, REVIEW_FILES_SHOWN).map(({ path, status, additions, deletions }) => ({ path, status, additions, deletions })),
      },
      people: (summary?.people ?? []).map(({ principalId }) => {
        const person = team.get(principalId), { said, before, own, left } = reviewStanding(stored, principalId);
        return {
          principalId, name: nameOf(principalId), asked: asked.includes(principalId), ownFiles: own.length, toLook: left.length,
          here: person?.status === 'active' && (person.accountRole === 'owner' || inProject.has(principalId)),
          said: said && { decision: said.decision, version: said.n, at: said.at, note: said.note, noteId: said.noteId, via: said.via },
          before: before && { decision: before.decision, version: before.n },
        };
      }),
      you: { ownFiles: you.own.length, toLook: you.left.length, files: you.left.slice(0, REVIEW_FILES_SHOWN), since: you.before?.n ?? null },
      ...now, uncommitted,
    };
  };
  const via = async (): Promise<string | null> => {
    const authority = await deviceAuthority(env).current();
    if (!authority) throw new Error(DEVICE_AUTHORITY_UNAVAILABLE_MESSAGE);
    return clientLabel(authority.device(deviceId, Date.now()));
  };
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
      const place = await located(input.workspaceId), { source } = place, { version, heads, hands } = await place.authority.review(place.identity), people = [...new Set(input.people)];
      const seen = version?.n ?? 0, asks = { seen, people, by: viewer.principalId };
      if (!people.length) await place.authority.reviewAsk(place.identity, { ...asks, version: null });
      else {
        await mayLook(people, place.projectId);
        if (!Object.keys(heads).length) throw new Error('Nothing is committed here yet');
        const repositories = await reviewCommits(env, source, heads), changes = await cloudReviewChanges(env, userId, source, repositories, version?.files ?? []);
        if (!changes.length) throw new Error('There is nothing to look at: what is committed here is what the base has');
        let files: readonly ReviewFile[], next: ReviewAsk['version'] = null;
        if (version && changedSince(version.files, changes) === 0) files = version.files;
        else {
          const points: ReviewPoint[] = [];
          for (const hand of hands) {
            let fingerprints: Map<string, string> | null = null;
            try { fingerprints = new Map((await cloudReviewChanges(env, userId, source, await reviewCommits(env, source, hand.heads), changes)).map((change) => [change.path, change.fingerprint])); }
            catch (error) { console.error(JSON.stringify({ event: 'review_hand_unread', workspaceId: input.workspaceId, message: message(error) })); }
            points.push({ before: hand.before, fingerprints });
          }
          const holders = (await index.workspaceHandle(input.workspaceId, viewer))?.holders.map((holder) => holder.principalId) ?? [];
          files = heldFiles(changes, version?.files ?? [], points, holders);
          next = { repositories, files, lastHand: hands.at(-1)?.seq ?? 0 };
        }
        // Their LGTM would count for nothing, and the review would wait for it.
        const author = people.find((principalId) => files.every((file) => file.heldBy.includes(principalId)));
        if (author !== undefined) {
          const person = (await vault.teamPeople()).find((one) => one.principalId === author);
          throw new Error(`${person?.displayName ?? person?.email ?? author} made all of these changes: ask somebody else`);
        }
        await place.authority.reviewAsk(place.identity, { ...asks, version: next });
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
  const since = server.implement(sinceWorkspaceReviewContract).handler(async ({ input, errors }) => {
    try {
      const place = await located(input.workspaceId), stored = await place.authority.review(place.identity), { left, before } = reviewStanding(stored, viewer.principalId);
      if (!stored.version || !before) throw new Error('There is no earlier version you said something of');
      // From the head they looked at to the newest version's; a repository that came since, from its base.
      const commits = Object.fromEntries(Object.entries(stored.version.repositories).map(([repoId, { head, base }]) => [repoId, { head, base: before.repositories[repoId]?.head ?? base }]));
      return ok(await withPinnedCloudCheckout(env, place.source, commits, (checkout) => cloudRepositoryDiff(env, userId, checkout, 'base', null, new Set(left.slice(0, REVIEW_FILES_SHOWN)))));
    } catch (error) { return err(error instanceof ReviewWorkspaceMissing ? errors.WorkspaceNotFound({ workspaceId: input.workspaceId }) : errors.OperationFailed({ operation: 'read what changed since', message: message(error) })); }
  });
  return { list, get, since, ask, mark };
}
