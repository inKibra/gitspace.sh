# Teams — Design Doc

> **Status: design, decided 2026-11-25, revised 2026-11-28.** Nothing here is built. The locked visual reference is the
> clickable mock in `packages/account-web/src/teams-mock/` (entry `mock-teams.html`; see its README). It uses an
> invented team, Crumb & Co, with projects Crumb, Ledger and Field notes. Where this doc and the mock name a page, field
> or refusal, they use the same words. The project environment (Instructions, machine profiles, approved scripts) is in
> `ENVIRONMENT-DESIGN.md`; projects with several repositories are in `MULTI-REPO-DESIGN.md`.

Today a GitSpace account is one person: every check that matters is `userId === env.ACCOUNT_ID`, and the account's
`USER_*` objects are keyed by the account. Teams turns an account into a **team**: several **principals** act inside
it, each with roles that decide what they may do, and every action records who did it.

## 1. The model

- **An account is a team.** A company may run several team accounts on one deployment.
- **Principals** are what acts in an account. Three kinds:
  - **person**: someone invited into the team;
  - **bot**: an identity an Admin or Owner creates and sponsors (section 10);
  - **system**: GitSpace itself (automations, the team's Slack bot, the GitHub App), as today.
- **A person in two teams is two users**, one per account. Their personal resources are per account too.
- **No guests in v1.** Everyone joins through the team's allowed email domains (section 3). The role model leaves room
  to add an external role later without changing stored data.
- **A passkey is required to create any identity**: joining as a person, or creating a bot.
- **One GitHub App per account** (section 11).

## 2. Navigation and information architecture

There are two kinds of place:

- **The app shell** holds work and live state.
- **Settings** is configuration. It is a full page that replaces the sidebar, with a **"← Back to work"** button that
  returns to the exact screen you left.

### Sidebar

The sidebar's top row has nine icons, in this order:

1. **Board.** Its **Needs you** column is the Inbox, which absorbed Monitoring.
2. **Projects:** a grid of cards with health; a card opens the project overview.
3. **People:** presence, with a page per person (section 4).
4. **Services:** workspace services reached through the relay, deployed sites and previews, and share links.
5. **Machines**, 6. **Browsers**, 7. **Sessions**, 8. **Usage:** live monitoring dashboards with stats strips,
   sparklines, browser thumbnails and timelines.
9. **Settings.**

Removed from the row: Inference, Plugins, Skills, Secrets, Monitoring, Automations. Their configuration moved into
Settings and Project settings; their live state moved to the dashboards and Needs you.

### Settings

The heading a page sits under says whose it is: nothing personal is under Team, nothing the team owns is under You.

| Where | A Member | An Owner or Admin |
|---|---|---|
| Settings › **User · You** | Their own setup | Their own setup |
| Settings › **Team** | Not shown: no group in the nav; a direct link reads "Owners and Admins manage this" | The team's setup, with other people's own items on the pages where they belong |
| Top-level pages (Board, Projects, People, Services, Machines, Browsers, Sessions, Usage) | Their own and the team's | The team's and everyone's |

- **"Settings for" picker** at the top of the nav: you, then each bot you may manage (bots you sponsor; every bot for
  Owners and Admins). It switches the personal section between you and that bot. It is hidden when you manage no bots.
- **The personal section**, titled "You · <name>" (e.g. "You · Maya"): Profile (your name and appearance, who signs your
  commits, your GitHub, the SSH key your own machines use, and your Slack links, on one page), Agent preferences,
  Inference (your own provider accounts), Plugins, Browsers (your Chromes; Pair a Chrome offers Mine first), Skills,
  Secrets & values, Approved scripts, Machines (your own, with your decisions on machine profiles for them and which
  machine your new work starts on; a Member sees the team's there too, and can't change them), Passkeys and devices
  (your passkeys, your **signed-in browsers** and any legacy API clients of yours), MCP clients. Each other page lists
  only the viewer's own. For a bot, see section 10. On a phone the menu and the page show one at a time.
- **The team section**, titled "Team · <team name>" (e.g. "Team · Crumb & Co"), for Owners and Admins only: People &
  roles (with Bots, and everyone's signed-in browsers, each with whose it is and Revoke as `whyRevokeCredential`
  allows), Inference (profiles and team accounts), Plugins (with the Composio setup), Browsers (team Chromes and the
  cloud browser), Skills, Secrets & values, Approved scripts, Machines, Machine profiles, Slack (the app and its
  channels), GitHub (the App and the team machines' SSH key), Domains (with the team's GitSpace handle), Releases,
  Runtime (with Run setup again), Audit log. A Member's nav has no Team group, and a direct link to any of these pages
  shows "Owners and Admins manage this". An Owners' action an Admin sees (the GitHub App, Back to default) renders
  disabled with the role refusal.
- **Everyone else's**, for Owners and Admins: Team › Machines, Browsers and Approved scripts are one list each, with
  whose an item is and tabs by whom it belongs to: other people's own Chromes and personal scripts are there too, with
  the controls an Owner or Admin has on them (Forget). Team › Inference, Plugins and Skills list no one's own items.
- **Each page's kicker is its section's title.** User-facing text calls the team "team", never "account"; "account"
  names only a provider, GitHub or Slack account, or the sign-in identity (passkeys, recovery key).
- **The team's name** is set by an Owner or Admin beside the title of Team › People & roles (`team.name.set`, audited
  `team.name`). Until somebody does, the team goes by its Owner's name, else its handle; on an invitation, by its
  handle. The name changes no address and no handle.
- **Signed-in browsers and paired Chromes are different things.** A signed-in browser is a browser signed in to
  GitSpace with a passkey or a link, with its own device key; `devices.list` returns each with its `principalId`,
  every person's to an Owner or Admin and only the caller's own to anyone else. A paired Chrome is the extension agents
  drive (section 7, Browsers).
- **Old addresses.** `?whose=yours` opens the page's You page and `?whose=team` its Team page; the top-level Machines
  and Browsers pages' Configure opens the Team page for Owners and Admins and the You page for anyone else.
- **A project Lead who is a Member** proposes machine profiles from Project settings › Environment › Machine profiles,
  where they choose the project's profiles.
- **Someone else's pages** are reached from **People › person**: read-only, with **Revoke** (section 5).
- **Every Settings action is a real dialog or wizard**, built from account-web's Dialog components with a step
  indicator. The mock's `flows/` folder is the reference for each one.
- **A Chrome's default is a person's or the team's.** A person makes one of their own Chromes their default under You ›
  Browsers (Make default, Clear default; `browser-relay/default` refuses a Chrome that is not theirs); a project's
  default is a team Chrome, made so by its Leads, Owners and Admins where its approvals are edited. A call that names no
  Chrome uses the default of the person whose turn it is when it is approved there and available, then the project's
  team default, then the only approved Chrome available (`defaultChrome`); the workspace's Browser tab says which
  Chrome that is and why. A project default stored earlier that names a person's Chrome becomes that person's default
  (unless they have one) the next time the project's Chromes are read, and the project is left with none.

### Still proposed (2026-12-12; not built)

- **Each thing is edited in one place.** A personal plugin is edited under You › Plugins; the AI page shows it
  read-only with a link there.
- **The AI page** replaces Usage in the sidebar:
  - **Your accounts:** connect, remove, usage per account, and the profiles that let each kind pay (today's My
    inference). An account a profile doesn't let pay says so and names who can change it.
  - **What your agents get**, per project you're in: the profile, its model per role, and the team's, the project's and
    your plugins and skills, read-only.
  - **Usage:** yours, and the team's totals; for Owners and Admins, by person, and who has which provider connected.
  - **Who paid**, per turn on the workspace too: the payer the inference object already records per conversation
    (`runtime-inference.ts`, `payer`), named as "Team" or the person.
  - For Owners and Admins, a warning when a profile in use has no team account that can pay: a turn no person started
    (an automation's, the project agent's) pays with team accounts only (section 7), so it can't run.
- **First connect asks whose.** Connecting a provider from the Inbox or onboarding asks "for you or for the team"; the
  team choice is an Owner's or Admin's. A subscription connected for the team warns that every turn in the team, and
  automations, may use it.
- **An Owner's account already in a team profile** shows on their AI page with **Move to mine**, refused while it is
  the only account that profile pays automations with.
- **Open:** whether a Member should see which team plugins and skills exist beyond the ones their projects enable.
  Proposed: no; "What your agents get" shows what reaches their projects.

### Proposed: one page per thing (2026-12-15; not built; replaces the You/Team page pairs if accepted)

The You/Team split fits what has one scope (a profile, a passkey, the people of the team) and not what has three.
Approved scripts, skills, plugins and secrets each exist as a person's, a project's and the team's, so two nav groups
give two or three pages per thing and no page that shows what a project's agents actually get. The Automations page
is the pattern that works: one page, "All projects" above the title, a project picked from it (`ProjectPicker`, `?for=`).

| Group | Pages | Who |
|---|---|---|
| **You** | Profile (with Git identity and the Slack link), Agent preferences, Passkeys and devices, MCP clients | Everyone |
| **Library** | Skills, Approved scripts, Plugins, Secrets & values | Everyone; each sees what reaches them |
| **Fleet** | Machines, Browsers, Machine profiles | Everyone; each sees their own and the team's |
| **Team** | People & roles, Inference (profiles and the team's accounts), Slack, GitHub, Domains, Releases, Runtime, Audit log | Owners and Admins |

- **A Library or Fleet page is one list.** Above the title, the scope: **All · Mine · Team · <project>** (the
  Automations picker, with Mine and Team beside the projects). Each row carries its scope badge (Yours, Team, the
  project's name, or "<name>’s" for Owners and Admins). Choosing a project shows what that project's agents get: the
  team's and the project's items that are on there, and the viewer's own. New asks for the scope first, offering only
  the scopes the viewer's role allows.
- **A Member** sees their own items, the items of the projects they are in, and the team's items that are on in those
  projects (decided 2026-12-15). They change only their own. Owners and Admins see and manage every scope; a project's
  Leads manage the project scope.
- **Slack is a Team page**: the Slack app (install, update, Agents & AI Apps, the assistant's model) and its
  channels. A person's Slack link stays under You.
- **Inference** stays split by what it is: a person's provider accounts move to the AI page (above), the team's
  profiles and accounts stay under Team.
- **Project settings** keeps Members, Repositories, Inference, Environment and Automations; its Plugins and Secrets
  pages become the Library pages opened on that project.
- **Long lists fold.** A row names at most three of what hangs off it (a machine's workspaces, a profile's projects)
  and counts the rest.
- **Old addresses** (`?page=my-skills`, `?page=skills`, …) open the Library or Fleet page on Mine or Team.

### Project settings

A full page with **"← Back to <project>"**. Sections: **Members, Repositories, Inference, Plugins, Secrets,
Environment, Automations.** Repositories is described in `MULTI-REPO-DESIGN.md`, Environment in
`ENVIRONMENT-DESIGN.md`.

**The team owns, the project enables, you bring your own.** The one merged view is the workspace's environment popover,
where every line is badged Team, Project or the person's name.

## 3. Joining and account roles

- **By invite, or with GitHub.** An invite names an email, an account role and a project role per project. Members of a
  GitHub organization an Owner or Admin let in join without one ("Joining with GitHub" below).
- **Allowed email domains:** an account setting (Owners and Admins) lists the domains invites may go to. An invite to
  any other domain is refused with that reason. They say nothing about who joins with GitHub, whose email GitSpace never
  asks for.
- **A person's identity is GitSpace's own** stable user id, never an identity provider's object id. GitHub lets somebody
  new in, once; it signs nobody in who is on the team.
- Joining enrolls the person's browser with a passkey, as today.

Account roles are fixed and govern **only the account's own pages**. Everything inside a project is governed by project
roles. **Owners count as Admins in every rule** in this doc.

| Role | May |
|---|---|
| **Owner** | Everything, including billing, integrations, and making, changing or removing Owners. The last Owner can't be demoted or removed. Owners are implicitly **Lead in every project**. |
| **Admin** | People, invites, allowed domains, bots (and sponsoring them), project roles, inference profiles, team secrets, team machines, browsers and machine profiles, the audit log. Admins **edit roles**. Admins are not implicit members of projects: they **Join project** explicitly, which shows in the member list and the audit log. |
| **Member** | Their own personal section, and the top-level pages with their own and the team's. No team settings pages (section 2). |

### Joining with GitHub (built 2026-12-25)

Per GitHub organization with the team's App, on **People & roles › Who can join**, off until an Owner or Admin turns it
on. Its dialog shows who would get which project, read from GitHub then, and takes a passkey.

**Who gets what.** A member of the organization gets each project with a repository there, when they can use **every**
repository of the project: **Contributor** when they can write to all of them (or administer), **Viewer** when one is
only read, never Lead. With **Only people who can write**, a project somebody can only read isn't given, counted per
project. Somebody who gets no project doesn't join. A public repository counts for the people GitHub lists on it, not for
everyone who can read it. A project with a repository GitSpace can't see gives nobody new a place, and takes none away.

**What follows.** GitHub decides those places from then on: a role goes up or down, a project comes or goes. Somebody
who left the organization is off the team, through the same steps as anybody who leaves (below). Three things win over
GitHub:

- A role a person set by hand, a project somebody was added to or taken out of by hand: it stays until someone picks
  **Use GitHub's again**.
- An Owner stays, and the Owners are told: only an Owner removes an Owner.
- Somebody removed by hand can't come back this way: the accounts they signed in with are kept out by number, under any
  name they have later. When GitSpace knows none, the removal dialog says so and asks for their login, and GitHub says whose
  it is. While it hasn't, or knows nobody by that name, GitSpace has no number to keep out and **nobody new gets in**: the
  person could have another name by now. Whoever asks waits, and **Needs you** and **Who can join** ask an Owner or Admin
  to settle it, with the right login, or by saying that nobody can tell, which keeps nobody out (audited,
  `github.kept-out`). GitSpace goes on asking GitHub as another step of the leaving. **Who can join** lists who is kept out,
  and an Owner lets somebody join again.

Invited people are never touched. Turning joining off lets nobody new in; GitHub still decides for those who came.

**When GitSpace looks.** When somebody who joined this way signs in, when GitHub says something about the organization or
its repositories changed, and at least daily. An event only says when to look; what GitHub answers then decides. While it
doesn't answer, nobody new joins and nobody loses anything, and GitSpace looks again after 5 minutes, then 10, up to a
day. Where the App is uninstalled nothing tells GitSpace who leaves: Needs you says so until somebody installs it again
or leaves it.

**How somebody joins.** The team's address offers **Continue with GitHub** to a browser that isn't signed in, while an
organization is on. GitHub's answer counts only in the browser that started (a cookie), once, for ten minutes. GitSpace
reads the account's number, login and name, and drops the token. Whoever may join sees their projects, creates a passkey
there and **asks**: GitSpace keeps the request for seven days. The next open browser of an Owner or Admin signs the
passkey's registration, unasked, as a browser signs any passkey's, and beside it an **admission** it writes itself: a new
person, whose id that browser makes up, with team role Member and that passkey (`PASSKEYS-DESIGN.md`). GitSpace asks GitHub
once more, checks both signatures against the request, and they are in; their page goes on by itself, and their passkey
signs them in.

**What an open browser checks first.** It signs for somebody nobody there looks at, so it wants a person's word that their
organization is let in. Whoever turns joining on, or changes who may, signs a **rule** with their browser after their passkey
confirmed it (`JoinRuleStatement`): the team, the organization's number, who in it, whose browser signs, when. The vault takes
no other, and hands each browser that asks who waits the rules with the grants of the browsers that signed them
(`confirmedJoinOrganizations`). A browser signs for somebody only from an organization whose rule verifies up to the team's
root key, as the signing browser stood then, and was signed by somebody who is an Owner or Admin now. The team's id, which each
browser keeps from its sign-in, is the hash of that root key, so another key passes for none. Without such a rule, because
joining was turned on before rules were signed or whoever signed it is an Owner or Admin no more, it signs nothing, and
**Needs you** asks an Owner or Admin to confirm the organization once. Turning joining off takes no signature.

**What that does and doesn't keep out.** While joining is off and was never on, nothing the servers answer makes a browser
sign for a new person. While it is on, the account Worker says who waits, with which passkey, and what GitHub answered. Its
own code could name anybody there, and an Owner's or Admin's open browser would sign for them, as a new Member. A rule stays
valid evidence after joining is turned off, too, since a browser reads only from the Worker that it is off. Who is an Owner or
Admin now, and whose browser is whose, is the vault's word as well. Leaving joining off, or inviting people instead, is what
keeps every new person a click of somebody's.

Open: the registration a browser signs for a joiner looks like any other passkey's. A field that marks it would be dropped by
computers and machines of the release before, whose check of the signature then fails, so marking waits until they are gone.

The cost is waiting: nobody gets in while no Owner or Admin has GitSpace open. The page says so. After ten minutes the
Owners and Admins find them in **Needs you**, with what keeps them out, and in a Slack direct message where they linked
themselves to the team's Slack app.

An account GitSpace knows as somebody on the team is refused: GitHub proves who is new, never who somebody here is.
Whoever left with their organization and joins again is somebody new here.

**Numbers, not names.** People, organizations and installations are matched by GitHub's numeric ids. A renamed
organization keeps its people; another one, or another person, taking a former name gets nothing by it. Whom a person is
there GitSpace knows only from GitHub: they joined, or signed in with it, or gave a token of theirs. A login somebody
types in their settings names their commits and proves nothing.

**Which repository a project means.** GitSpace keeps GitHub's number of each project repository beside its name
(`project_repository_numbers` in the project index), set when the repository is set, and everything decided by a
repository asks for that number: who joins and with what, the App's and people's tokens, service and Review Guide links
GitHub decides, and the events that move a project. A renamed or moved repository keeps its number, so GitSpace follows it.
When another repository has the name, nobody gets a place by it and nobody loses one, and GitSpace makes no token and no
link by it. The Owners and Admins read so in **Needs you** on this page: they point the project at the right repository, or
confirm this one. A project from before numbers were kept gets them once, in the background
(`account-worker/src/github-repositories.ts`). An unknown number lets nobody in: until then nobody joins by it and nobody
loses it, a new service or Review Guide link for people who sign in with GitHub is refused, and one from before lets nobody
in. Its tokens go on, since the number is known wherever the App covers the repository, and elsewhere a person's own access
decides. A repository GitSpace can't read there gets its number when it is first used and GitSpace can see it, so a link
from before goes on with its first visitor.

**Who may change what a project means.** A project's repository says who may join it, and whoever runs that repository on
GitHub can add people to it later. So an Owner or Admin says yes, per project, to each repository in an organization that is
let in, by its number (`repositories_let_in` in the App's object): by turning joining on after the preview, by creating the
project, by setting, confirming or restoring its repository, or by accepting one that waits. Nobody joins a project by a
repository nobody accepted, whoever can use it.

When somebody else, a Lead or an agent working for one, changes the repository (`project.setRepository`, in Settings or
through a client) to one of such an organization, the change waits (`waiting_repository_changes`, one per project),
whoever could join by it right then: the project keeps its repository, and everybody their place. It waits too when GitHub
doesn't say whose repository it is. The Owners and Admins find it in **Needs you**, read who isn't on the team and could join
now, and that others can be given it later, and accept or decline; accepting names the repository they were shown, by its
number, and GitSpace asks GitHub again. The project's settings say for whom it waits and what was declined, and
**Withdraw** takes it back. A repository elsewhere, or any while joining is off, is set at once.

A project's own repository can come into such an organization later, by a transfer on GitHub, or be another one than the
preview showed whoever let the organization in. It waits in the same list, with no **Withdraw**: until it is decided nobody
joins the project by it, and nobody who joined loses it.

Restoring an archived project (`project.restore`) lets people in the same way. Somebody who is no Owner or Admin restores one
whose repositories are elsewhere, or were accepted before and let in nobody new right now; otherwise they read whom to ask.
The code: `account-worker/src/github-repository-changes.ts`.

**The App's permission.** It takes **Members** (read only). A new App asks for it; an older one is changed by its owner,
and each organization approves that. Until then its row says so and can't be turned on.

**Single sign-on.** GitSpace reads access with the App's token, so GitHub's own checks on a person's sign-in don't apply:
an organization's SAML sign-in and the addresses its IP allow list lets people come from decide nothing here. An
organization GitHub says has a SAML identity provider can't be turned on, and lets nobody new in once it has one. GitHub
doesn't tell an App of an enterprise's provider or of an IP allow list, so the guide says to leave joining off there. An
allow list covers the App's own requests too, as GitHub documents: from an address that isn't on it they are refused, which
is GitHub not answering, so nobody new joins and nobody loses anything.

Each joining, leaving and changed role is in the audit log (`github.join`, with whose browser signed, `github.leave`,
`github.role`, `github-join.set`, `github.let-back`) and in **New** on the page, for each Owner and Admin until they pick
**Got it**. A person's name comes from GitHub, where anybody can call themself anything, so the list and the news show
their login beside it. The code: `account-worker/src/github-joining.ts` (the App's object: the visit, GitHub's side, the
looks), `github-joiners.ts` (the vault: who may, who asked, who did, who is kept out), `github-access.ts` (reads),
`join-route.ts`; `account-web/src/TeamDoorPage.tsx` and `JoinAdmissions.tsx`.

### Leaving (built 2026-12-25)

Somebody removed, or gone with their organization, is refused from that moment: browsers, passkeys, MCP clients and
invitations end in one transaction. Then, each step tried again until it is done (`leaving.ts`):

- their handles end, and turns in workspaces nobody else drives stop, unless whoever removed them left those running;
- automations they turned on **pause**, until somebody takes each on in their own name or leaves it off;
- links they shared end, their paired Chromes and plugin sign-ins too;
- their bots go to the Owner or Admin picked, else they are blocked (section 10).

**What they left** is a row on People & roles until it is sorted out: their machines, paused automations, workspaces
nobody drives, projects without a Lead, and what they had stored for themself (scripts, skills, secrets: names only),
to hand over or delete. An Admin sees the parts in projects they are in. Being taken out of one project does the same for
that project.

**A lost passkey or device.** An Owner makes a **sign-in link** for somebody who has no passkey left: it works once, for a
day, and a new link or passkey ends it. **Lost a device** cuts off the browsers, passkeys, clients, computers and Chromes
picked, with one passkey confirmation.

**After somebody else ended a person's last passkey**, by Lost a device, by revoking it or by removing the person, a
sign-in link for them takes two people for three days (`SIGN_IN_LINK_WAIT_MS`):

- another Owner than who ended the passkey makes it at once, confirming with their own passkey; or
- any Owner confirms it with the team's recovery key; or
- it waits until the three days are over.

There is no request to approve: the one who makes the link is the second Owner. Whoever ended the passkey can't make it
without the recovery key; the page names them the other Owners to ask, and one of those makes it with their own passkey. So
two people have confirmed: one that the passkey ends, the other that the person is signed in again. When an Admin ended the
passkey, any Owner is that second person. Both must have had their team role for three days (`principals.role_since`);
somebody given it since doesn't count yet. Who ended a passkey is kept with the passkey
(`passkeys.ended_by_principal`), so changes to the person's role, browsers or membership leave the wait as it is; while it
isn't known who ended it (an earlier release didn't keep it), every Owner waits. A person who ended their own last passkey,
or never had one, is not covered. The vault decides (`signInLinkWait`), and the page reads the same
(`people.connections` with `signInLink`).

**Who is told.** Every Owner, and the person once they are in, gets a notice when a link is made and when it is used
(`sign-in-link.made`, `sign-in-link.used`). Pages and clients ask for these kinds (`signInLinks`), so a tab of an earlier
release keeps the notices it can read. The audit log records the browser that joins by a link as the act of the Owner who
made it, with the person as its subject and the link's id (`device.join`).

### First steps (built 2026-12-26)

One list in Settings (`?page=start`), above Needs you, replaces the wizard that ran for the first Owner only. It can be
left and come back to, and nothing waits for it. It goes when every step is done or its person dismisses it.

- **Who has one:** the team's first Owner, from the first time they open GitSpace, and everyone who joined between
  2026-12-26 and the pages after joining (SIMPLIFICATION 775), which whoever joins now goes through instead.
- **For the team**, the first Owner only: name the team, connect GitHub, set up the Default inference profile, add a
  machine, and invite people (optional).
- **For you**, everyone: a passkey, the secrets their projects ask them for, a skill of their own, an app of their own,
  and, where a project's profile lets a person's account pay, their own subscription (optional). Someone who may edit a
  project's secrets, so works in the code, also checks the name and email on their commits and may pair their own Chrome
  (optional).
- **A step is read from what it is about** (`account-first-steps-rpc.ts`), so it ticks itself whoever did it. Only a
  commit author left as it is takes the person's word. What is stored with the person's settings is that they have the
  list, dismissed it, or left that step as it was.
- The first run makes the team's own GitSpace project and opens the list. If that project can't be made, the person may
  go on without it.

The seven-step wizard (Profile, Machine, Inference, Voice, Advanced, Git, New work) stays under Runtime › **Run setup
again**.

**Not built:** choosing how the team pays for AI as a step of its own (GitSpace credits, a team API key, or each person's
own accounts), and a second passkey or the recovery key as a step.

## 4. Project roles

- **Visibility:** a project is visible only to its members (Owners see all).
- **Lead** is a fixed role with every permission, including **Manage members**. A Lead can't change an Admin's or an
  Owner's project role. The other roles are editable, and teams can add their own: **Engineer, Designer, Contributor,
  Viewer**, and custom roles.
- The permission matrix, per role:
  - **Workspaces:** create, claim a free workspace, ask a holder for the handle, take over a held workspace, assign
    holders, archive, delete.
  - **Phase moves, per target phase:** move into Plan, Work, Review, Ship. Only Leads move into Ship by default, and so
    do Owners and Admins; an agent or a bot does only while a Lead, Admin or Owner holds the workspace.
  - **Environment:** edit the project's Instructions and approve environment proposals (Leads; any member may propose,
    see `ENVIRONMENT-DESIGN.md`).
  - **Services:** share a running service outside the team (Leads by default): a public link, a private link, or GitHub
    access while every repository of the project is public. Whoever made a share may also end it. Someone who loses the
    permission, by a change of project role, team role or what the role allows, loses the shares that take it.
    GitHub access needs the team's GitHub App, through which visitors sign in.
  - **Secrets and connections:** see; edit project secrets; turn the team's plugins and skills on and off
    (`connections.edit`). Each is its own permission.
  - **Automations:** propose; enable and pause.
  - **Chatter:** post; pin and rename topics; close topics.
  - **Manage members:** add and remove people in the project and set their project roles.
- **Refusals name the level and the role**: "Your project role in Crumb (Designer) can't move into Code",
  "Your account role (Member) can't edit inference profiles".

### Visibility on live pages

- **Owners and Admins see the whole team. Members see their own, plus their projects'.**
- **Presence** (where someone is, what they are doing) shows only to people who share a project with them. Everyone
  else sees online or offline.
- **Sessions › Everyone** is for Owners and Admins only.
- **Usage:** Members see team totals plus their own. Built for who paid (`providers.serviceUsage` `payers`): a Member,
  or a bot acting, reads by name the rows whose payer and starter are themself, the team's accounts or GitSpace
  automation; the rest come as one row per day and model marked `others`, without payer, starter, project or
  workspace, so the rows still sum to the team's total.
  A bot's sponsor is an Owner or Admin and reads everything. Plan windows (`providers.usage`) are the team accounts'
  and name no person.
- **Browsers:** a project's Leads may take over or stop browser tabs in their projects. Built with one deviation: on a
  person's own paired Chrome, Take over, Watch, share links and Allow everything are its owner's alone (Stop is not).
- **Share links** can be revoked by the sharer, Owners, Admins and the project's Leads.
- **Machines:** a project's Leads see that project's team MCP servers (section 13).

### Needs you

Needs you is the Board's first column and the Inbox. Beyond what it carries today (questions, approvals, handle
requests), it receives:

- **Failed automation runs**, sent to Owners, Admins, the project's Leads and whoever enabled the automation, with
  "Enabled by …" on the row. Today a failed run notifies nobody.
- **Environment proposals**, approved-script approvals and forwarded refusals, machine-profile approvals, a sponsor's
  per-use approvals for their bot's secrets, and interactive script prompts (sections 12 and 14,
  `ENVIRONMENT-DESIGN.md`).
- **Budget alerts** (section 15, not built yet).

**What waits in Settings (built 2026-12-26)** is one list on the server, `needsYou.list`'s `settings`
(`account-worker/src/needs-you/`). Settings › Needs you, the band over each page, the counts in the menu and the Inbox's
cards are all cut from it, so no page collects its own.

- A row is read from its cause at every read and nothing is stored: it goes when its cause does, whoever dealt with it.
- Each part (scripts, secrets, inference, people, machines, plugins, browsers, GitHub, approvals) has 4 seconds. One that
  fails leaves its rows out and is named; the others show.
- A row is on the page where its reader fixes it: an Owner's or Admin's on the team's page, a Member's on their own. Who
  can't act on it doesn't get it. What the reader asked somebody for is gray and uncounted.
- Its button opens the page with `?item=` and `?do=`, which open a panel or a dialog and never change anything by
  themselves: an address can be sent to somebody.

## 5. People

**People** in the sidebar shows every person and bot with presence, as visibility allows (section 4). A **person page**
shows their roles, projects, and what they are working on (to people sharing a project).

From a person page, Owners and Admins (and a sponsor for their own bot) open that principal's settings pages
**read-only**:

- **They see** what is connected (providers, connections, machines, browsers, MCP clients, devices), its status, last
  use, the projects that use it, and usage and cost.
- **They can revoke:** disconnect a connection, sign out a provider, unpair a machine or browser, revoke an MCP client
  or a device, revoke a secret's open shell. Each revoke is in the audit log and the person is told ("Theo
  disconnected your Slack"). This is how offboarding and "revoke active sessions" work.
- **They never** see secret values or tokens, use the person's resources, connect anything in their name, or edit their
  profile.
- **Project Leads** have no access to people's pages beyond presence; they see the effect in their project's
  environment popover.

## 6. The handle

The handle says who drives a workspace. It is in v1: it makes several people in one workspace safe, and it anchors whose
resources a turn uses.

- **Several people can hold it at once.** Prompts are labelled by sender.
- **Getting it:** a free workspace can be claimed. A held one: ask a holder (the request reaches the holders' Needs
  you); roles that allow it take over or assign holders.
- **Notes.** *Holders* message the agent; anyone else in the project is a *writer*: in place of the composer they get a
  note bar ("Leave a note for Maya…", Add note) and a line naming the holders with **Ask for handle**. Holders write no
  notes. Writing one takes the commenting right (`chatter.post`).
- **Machines and services** (`machinesRefusal`): attaching or detaching a machine, starting, stopping or restarting its
  services, and discarding, restoring or resolving its changes are the holders'. Reading them, and Sync now, which only
  hurries what the machine does by itself, are every member's. Two exceptions: a computer's own owner may always detach
  it and stop its services, and the project's own space, while nobody holds it, is for whoever may edit the project's
  settings, since the machine attached there keeps the project's copy of its repository. An agent acts for its holders,
  and an automation needs no handle.
- **A note is a comment by a non-holder** (docs/BLOCK-DOCUMENTS-DESIGN.md §4). It belongs to the turn it was written on
  and may anchor to a passage, block or item of that turn's agent message, with the same gestures as comments ("+ Note"
  where a holder sees "Comment"), or to a drive file: a place on a picture or page, a passage of a drive doc. One without
  such an anchor, and one on a file, goes on the newest turn. Notes don't carry over: the
  *current* notes are those of the turns since the last message from a person (the comment window), shown in a strip
  above the composer or the note bar; older turns' notes stay on their turns, in the margin like comments.
- **Everyone in the project sees every note and its thread.** Anyone in the project who may post replies under a
  note, person to person. The agent sees neither until a holder includes the note.
- **Holders' actions:** **Include in my message** stages a chip in the holder's composer, prefilled with the note's
  text; the holder edits it, and the agent gets the edited text as "Note from Jules: …" with the message, or, for a note
  on a drive file, as a comment from Jules, which it answers: Jules gets a notice that leads to the answer. The workspace
  keeps the edit as the holder types, as it keeps staged comments, so it survives a reload. The writer is credited
  (Co-authored-by on the turn's commits). Removing the chip takes the note back. **Dismiss**: the writer sees
  "Dismissed by Maya". **Delete**: recorded in the audit log.
- **Writers and everyone else:** the writer edits or deletes their own note while it is open (deleting leaves no
  trace). A Lead or Owner deletes any note, recorded in the audit log. Once included, the note reads "Included by Maya",
  then "Sent" when her message goes. Archiving the workspace closes its open notes.
- **The strip** is collapsed by default ("3 notes · Jules, Ada", a "new reply" mark while a reply or note came since
  the viewer last opened it); expanded, the notes stack as cards with their quote, thread, a reply box and the actions
  the viewer may take. Notes never reach Needs you.
- **The agent's questions go to the holders.** In a free workspace they go to the project roles that may assign holders.
- **Phase moves:** the agent moves its workspace itself, as whoever started the turn; the move is checked against that
  person's project role (a bot's turn, against the bot's role). Approvals are checked against the role of whoever
  approves them.
- **Leaving:** "Let go" releases the handle. A removed person's work stays; their handles are released.

## 7. Resources: team and personal

| Resource | Team | Personal (you, or a bot) |
|---|---|---|
| Inference providers | Team API keys, cloud accounts and subscriptions, which every turn of the team may use | Your own: a Claude or ChatGPT subscription, your own keys. A bot: its own keys; subscriptions refused |
| Plugins (MCP connections) | Team connections (e.g. Jira with a service-account token, the Slack app), team browsers, team MCP servers on a team machine | Your own sign-ins, Composio links, paired Chrome, MCP servers on your machine |
| Machines | Team machines and the team SSH key | Your machines |
| Skills | Team, on per project | Your own |
| Secrets | Team and project secrets | My secrets; a bot's secrets (section 12) |
| Approved scripts | Team and project libraries | Personal library (section 14) |

- **Machines of any kind at either scope:** a container machine, a cloud VM, or a physical computer.
- **Someone's own computer** (`ownComputerRefusal`) joins only workspaces its owner holds, and starts work only there,
  whoever asks: a person, an agent, an automation or the computer itself. In the project's own space, while nobody holds
  it, its owner brings it in when they may edit the project's settings. Once its owner lets go it stays attached: syncing,
  reading and stopping go on, and nothing new starts on it. Copying a project's repository in on a computer not attached
  there follows the same rule, and only its owner asks for it.
- **A team machine** works in the projects of the workspaces it is attached to, and where someone asked it to launch a
  release, copy a project in, read a project's origin or run a plugin server (`TEAM_MACHINE_RULES`). A person or an
  agent attaches it; it only asks again for an attachment it has.
- **Personal resources are used while their owner holds the handle**, not only in turns they start. Automations and the
  team's Slack bot use team resources only.
- **Inference:** the project's inference profile decides whether holders' own credentials may pay: in a new profile,
  from any provider it allows; in one from before the four providers, from the kinds it let pay then, until somebody
  changes that. With several holders, a **sticky rotation** stays on one person's credential (per workspace and model
  role) until it is out (rate-limited, exhausted, expired, failing), then moves to the holder who has spent least today;
  when all are out, it falls back to the team's credentials. Per-person usage is shown for visibility only.
- **Connections:** any MCP sign-in method works at either level: OAuth with automatic client registration, an OAuth
  client metadata document, a client id and secret registered in advance (Slack's MCP server needs this), or static
  headers and API tokens. When both levels connect the same service, the person's connection wins while they hold.
  Turning a team connection on in a project takes `connections.edit` there; a person turns their own on in any project
  they are in (`own_mcp_grants`), which reaches only their turns and the workspaces they hold and is told to nobody
  else. Until they set it, their own follows the project's grant of the same id, as before they could. An app connects
  with the kinds of tools chosen; Destructive starts off.
- **Skills:** the team's list (Team › Skills) is read by anyone; Owners and Admins write, change and delete its skills
  (`written_skills`) and set each one's default, and `connections.edit` turns one on or off in a project. A person's own
  list (You › Skills) starts with every built-in skill off, and holds the ones they write; a skill on there is on in
  turns they start and in workspaces they hold, even where the team's is off, and wins over the team's of the same name.
  A bot's turn uses the bot's own list as a person's does. Agents are told a skill's name and description and read it at
  `skill://<name>`. A skill's `offered` decides whether MCP clients are given it; a client limited to some projects gets
  the offered ones that are on there.
- **Browsers (paired Chrome):** a Chrome is the person's who paired it; an Owner or Admin may pair one as the team's
  (Plugins › Browsers, Mine / The team's, as Add machine asks). A person sees their own and the team's; Owners and
  Admins see every one, with its owner's name. Its owner alone confirms, names and notes it, approves it for projects
  and sets its powers; a team Chrome is managed by Owners and Admins and approved by a project's Leads, Owners and
  Admins. Its owner and every Owner and Admin unpair it; each unpair is in the audit log, and an owner whose Chrome
  someone else unpaired is told who. A personal Chrome runs agent steps and scripts only in a turn its owner alone wrote
  in, while they hold the workspace: a co-holder's message never reaches it; automations' and bots' turns use team Chromes only, and the agent's
  Chrome list and refusals say why one is not available. Comments and captures made at a Chrome are its owner's. A
  Chrome's popup adds tabs only to workspaces it may be used in: a personal Chrome's owner's projects, a team Chrome's
  approving projects. Chromes paired before owners existed were unpaired once by that release, and the Owners and
  Admins told.
- **The team's Slack bot** is a team resource, one bot per team: installed once by an Admin from a generated app
  manifest (Settings › Slack), it posts phase moves, merged pull requests and failed automation runs to the channels
  added for a project, in sentences GitSpace writes. It is also the GitSpace assistant in Slack:
  - **Where it answers.** A mention in a channel or group DM is answered in the thread, for everyone there, after
    anything private is sent to the asker alone. A direct message is answered with a normal message. A group DM
    message is answered only when it mentions the bot.
  - **Who asks.** The asker is the person who linked that Slack user from a one-time link a reply sent them, else the
    person whose email equals the email Slack confirmed; anyone else is sent that link or told to use GitSpace. It
    answers with what that person can see in GitSpace.
  - **How it answers.** The team's Decisions service, paid by the team, reads what was asked: what is waiting on the
    asker, one workspace, one project or an overview is answered in sentences GitSpace writes from its records;
    anything else goes to the assistant's agent on the team's Default profile, with read-only tools only. A question
    that names nothing is about the thread's subject, else the one project the channel posts.
  - **Slack context.** When someone mentions or messages the bot, it reads that thread, or the latest messages
    before the question, for that answer. The agent is told it is untrusted text. None of that text is stored: a
    thread keeps its subject, the agent's tool calls (never their results), the answers GitSpace wrote and suggestions,
    for 14 days after its last activity.
  - **Channel reading.** The manifest subscribes to `message.channels` and `message.groups`, so Slack sends every
    message of every channel the bot is in; a channel's are discarded unless an Owner or Admin picked **Slack →
    Project Chatter** or **Ghost thread updates** for it. With either picked, once a thread (or the channel outside
    threads) is quiet for 90 seconds, 5 minutes at most, the bot reads the thread (up to 30 messages) or the channel's
    latest 15 and sends the last 15, from anyone, to the Default profile's Decisions service; nothing sent is kept.
    **Slack → Project Chatter:** when that service judges a linked teammate stated a decision, priority, constraint or
    blocker, the new messages of linked teammates are copied word for word, up to 800 characters in all, into the
    Chatter of the channel's first project, and kept until 90 days after their topic's last post; nobody else's are
    copied. **Ghost thread updates:** when it judges a workspace's or the project's agent knows something the thread
    needs, the last 12 messages (up to 4,000 characters) are put to a ghost of it, which lives in memory only and
    fades 10 minutes after its last answer (no storage, no log); an answer a second model check finds worth posting
    is posted in the thread as the agent's words, at most once every 30 minutes a thread. Clearing the kind on the
    channel, or removing the channel, stops it; the Slack tables hold only channel and thread ids, times and a hash
    of the last post.
  - **Writes.** The assistant makes the change it is asked for at once, as the asker and under their permissions; only
    their message sets it off, and only from a Slack account they linked themselves (one known by its email alone is
    offered the link). GitSpace adds a line of its own for each change, with the workspace it touched. A change that
    needs a passkey waits for it: the link goes to the asker alone, and the thread is told how it went. A prompt it
    sends to a workspace reports its end back to the thread. An app that posts as a person who linked their account
    counts as that person; every other bot is ignored. In Cmd+K it is the same. An MCP client gets the change as a
    suggestion and makes it with its own call.
  - **Plugins.** In Slack and Cmd+K it also uses the asker's plugins: their own, but for those they keep from it in
    Settings (`mcp.assistant.set`), then the team's that are on in a project of theirs. A tool that changes something
    gets a line like any change. In a channel, an answer that used a plugin of the asker's own goes to them alone,
    unless they said it may be shared; an account known by its email alone uses none.
  - **Older installs.** An app made from the manifest before the assistant lacks the history scopes: it answers
    mentions only, in fixed sentences, and the Owners and Admins get a Needs-you row to update the app and reinstall.
    An app made before channel reading holds every scope but not the two channel events, which GitSpace cannot see
    (the update is detected from scopes): it gets no row, and the reading kinds read nothing until an Admin pastes the
    manifest Settings shows (**Show the manifest**) into the app in Slack.
  - **Slack's Agents & AI Apps.** An Owner or Admin may turn it on in Settings (off by default). The manifest then adds
    the assistant panel, the `assistant:write` scope and the `assistant_thread_started` and
    `assistant_thread_context_changed` events, so the app needs the same update and reinstall. With the scope granted,
    a new assistant thread offers three starter questions drawn from the assistant's playbooks, keeps the channel it
    is opened beside (whose one project becomes the default subject), shows "is thinking…" while it is answered, and
    is titled with what it is about. Off, or without the scope, direct messages are answered as above.
  - **Scopes.** Settings › Slack lists what each scope is for. The same assistant answers MCP clients as
    `gitspace_assistant_ask`. People's own Slack connections are separate.
- **Personal machines** use the member's own SSH key and GitHub setup, never the team key. A secret reaches one only
  when its owner may use that secret too, whoever the run or connection is for, and nobody else's own value ever does.

## 8. GitSpace's MCP server, per person

GitSpace's `/mcp` (OAuth, scoped consent, several connections) acts as the account today. With Teams:

- **A person's MCP client acts as that person.** The consent page grants a slice of the person's own permissions
  (projects, capabilities, expiry) through the slice picker; it can never exceed their roles.
- **Attribution names the client:** "Maya via Claude Code".
- **A client shares its person's handle**; its prompts are labelled.
- **Passkey actions stay human:** a client never opens a cleared shell for a secret; that needs the person's passkey
  (section 12).
- **Step-up actions need the person's passkey on every surface.** Changing a project's base branch, archiving or
  deleting a project, and changing a secret's rule ask for a passkey confirmation whether a person starts them in the web
  app or an MCP client asks for them: one security model. In the web app the confirmation follows the click. Over MCP
  the tool call answers with a URL elicitation (as person-only waits do, #245): the person opens the link, sees the
  change, and confirms with their passkey in the browser, which is the only place a passkey works. A client without
  elicitation support gets the same link in the tool result.

## 9. Attribution and audit

Every turn, phase move, approval, comment, note and commit records its principal (and the MCP client, when there is
one). Commits keep the person as author, GitSpace as committer, and Co-authored-by for co-holders and note writers; a
bot is the author of its own commits (section 10). The **Audit log** lists every account and project action with its
principal, filterable by bot and sponsor; Owners and Admins read it.

## 10. Bots

A **bot** is a principal with the **same profile pages as a person**. It replaces today's account integrations (a token
that acts as the whole account): clean cutover, one concept.

- **Sponsor:** an Admin or Owner. Creating a bot needs a passkey, like any identity.
- **Roles:** account role Member at most; project memberships and project roles as for a person. Refusals name the
  bot's role.
- **Pages**, picked with **Settings for** (section 2): Profile (with its commits and GitHub), Inference (its own providers;
  subscriptions refused), Plugins (sign-ins made as the bot), Skills, Machines, **<bot>'s secrets**, **<bot>'s
  approved scripts**, and **Sign-ins**. Not shown for a bot: Voice and step-up (passkeys).
- **Sign-ins:** connected MCP clients and client secrets, each with its slice of projects and capabilities. MCP clients
  are merged in; there is no separate MCP clients page for a bot. Only Owners and Admins create client secrets. A bot's
  sign-ins are scoped like a person's MCP client: the bot's roles are the ceiling, narrowed per client by the slice
  picker.
- **The bot's own credentials are its secrets.** The separate "bot credentials" list is gone.
- **Git:** the bot is the commit author, `<handle>@bots.<team domain>`. It reaches GitHub through the team's App by
  default, or through its own machine-user account with a fine-grained token.
- **Attribution:** "Release bot (sponsored by Theo)" on turns, phase moves, comments and commits.
- **It can hold the handle**, start workspaces, prompt agents, comment and move phases within its role. Agent questions
  in a workspace it holds go to its MCP session, and escalate to its sponsor or the project's Leads if unanswered.
- **No passkey:** a bot never gets a cleared shell. Its secrets reach scripts and browser autofill, or a use its sponsor
  approves with a passkey (section 12).
- **Sponsor gone:** the bot's sign-ins are **blocked, not deleted**, until another Admin takes the bot over. Demoting an
  Admin offers to hand their bots over in the same dialog. A blocked bot's sign-ins expire after 30 days; Admins are
  notified when it is blocked and a week before expiry. Its history stays attributed.
- **API clients end.** GitSpace no longer creates API clients (`gsk_` keys a browser minted for scripts); a script signs
  in as a bot with a client secret instead. Existing ones keep working as their person until 30 days after the account
  first ran the release that stopped them, recorded once in the vault (`api_client_cutover`). Settings › Passkeys and
  devices lists them with that date and **Make a bot for this**, which opens Create bot named after the client. At 23
  days a Needs-you row tells the Owners and Admins which are left and who each acts as; at 30 days GitSpace revokes
  each, audited and noticed to its person. A person's MCP clients, a bot's sign-ins, browsers and machines are not API
  clients and stay.

## 11. GitHub access

- **Team default:** the team's GitHub App, through installation tokens. One App per account.
- **Per person:** under **You › Profile**, a person can connect GitHub by signing in with the App (a user token,
  only where the App is installed), or with a fine-grained token as fallback.
- **Token order for agent commands:** the acting person's App user token, then their fine-grained token, then the App
  installation token. The chosen token also sets `GH_TOKEN` and the git credential helper.
- **Bots:** the App by default, or the bot's own machine-user fine-grained token (section 10).
- **Personal machines** use their owner's own SSH key and GitHub setup, never the team key.
- **Off GitHub, a copy and a team machine's fetches offer that one key:** `ssh` runs with `-F none`, so no key the
  computer's own configuration names reaches the host. Someone's checkouts on their own computer keep its configuration.
- **Team machines' SSH key is read-only.** It fetches origins the App does not cover and never pushes: Owners and
  Admins register it as a read-only deploy key on each repository, or on a machine user that can only read, never on a
  person's GitHub account. A team machine's push to such an origin goes as the workspace's holder: the acting person
  when they hold the workspace, else its first holder, over HTTPS with their fine-grained token (`pushInsteadOf` on the
  checkout, its credential helper asking the account). The acting person is the turn's starter for an agent command,
  the person whose browser or client opened a terminal, and who asked for a lifecycle or approved script run
  (`GITSPACE_GIT_PERSON` in its environment); services and runs the system started name no one and push as the first
  holder. A turn no person started, a workspace nobody holds, and an origin off GitHub are refused, naming why; the SSH
  command refuses `git-receive-pack` and LFS uploads. Origins the App covers keep the order above.
- **Checkout identity:** each checkout's `user.name` and `user.email` are its workspace's first holder's Git identity
  (else their GitSpace identity), re-applied when the holders change (a `settings` notice naming the workspace); the
  machine's settings apply only while nobody holds it. GitSpace records what it wrote (`gitspace.appliedAuthorName`,
  `gitspace.appliedAuthorEmail`) and only replaces or removes a value still equal to it: one set by hand stays.
  Attributed commands still author as their turn's starter (section 9).

## 12. Secrets

One model replaces the earlier step-up credentials and workspace credentials. Secrets exist at these places:

- **Team secrets** (Settings › Secrets) and **project secrets** (Project settings › Secrets).
- **My secrets:** a person's own.
- **<bot>'s secrets:** a bot's own.
- **Values a project asks each holder for**, which each person sets in My secrets. A new one asks everyone whose
  project role may hold a workspace.

**Every secret has a rule:**

- **Who:** account and project role chips. A new project secret is for everyone in the project, and a new team secret
  for everyone in each project it is turned on in. One somebody has limited is never widened by turning it on elsewhere.
- **Holding:** "only while holding the workspace".
- **Delivery**, any of:
  - **only to approved scripts**, the default for sensitive secrets (section 14);
  - **browser autofill on named sites:** the browser fills the login form and the agent never sees the value. The
    transcript reads "Filled X on site · value not shown";
  - **commands once a person unlocks it with a passkey, for 1 minute to 12 hours** (a cleared shell, in the code). An
    Admin can forbid it per secret. Never for bots, which have no passkey. The unlock is its person's in the project: it
    reaches the commands of their turns in each workspace they hold, while every word of the turn is theirs
    (`turn-words.ts`, SIMPLIFICATION 787). Never on somebody else's own computer for a value that is the person's own;
    An approved script unlocks a login the same way (SIMPLIFICATION 788); it is always the person's own;
  - for a bot's secrets, **"the sponsor approves each use with a passkey"**, through the sponsor's Needs you. Built,
    not deployed (SIMPLIFICATION 477, 482): a bot's own secrets under Settings for <bot> › <bot>'s secrets, managed by
    its sponsor, Owners and Admins; a bot's secret starts as only while holding, only to approved scripts, and takes
    approved scripts or the sponsor rule, never a shell, roles or browser autofill. Under the sponsor rule each use (a
    command or lifecycle phase, an approved script run, an MCP binding) raises a `bot-secret` row in the sponsor's
    Needs you; approving takes their passkey and covers that one use, and a later use asks again. A denial (with a
    reason) or an hour without an answer fails the use with why, and a blocked bot's use is refused. A script run waits
    unsent and the bot runs it again with its run id once approved; the bot's conversation is not told of the decision.
- There is no network-secret or proxy delivery.

**Redaction:** known secret values are redacted from command output. This is best effort: values derived from a secret
are not covered. GitSpace claims authority only over secrets it stores.

## 13. MCP servers on machines

Plugins gains a transport **"on <machine>"**:

- **Personal** (on my machine): only my workspaces and agents use it.
- **Team** (on a team machine): projects turn it on per project, and each person uses it within their role. A project's
  Leads see that project's team servers on Machines.
- **Credentials stay on the machine.** A workspace on any machine calls the server through the relay.
- **Host offline:** the server and its tools stay listed, marked **"Unavailable: <machine> is offline"**. Turning on an
  offline server in a project is allowed, after a confirmation.
- **Team servers never take "only while holding" secrets**, since a team server has no holder.
- **The Add-server wizard:** where it runs → how it starts → a test that lists its tools → who can use it.

## 14. Approved scripts

Built (SIMPLIFICATION 470, 472–476, 479); not deployed. A summary for admins is in the user docs, "Approvals".

Approved scripts are a library at team, project and personal level: Settings › Approved scripts under your team and under
You, a bot's under Settings for <bot>, and a project's under Project settings › Environment. A script's panel shows what
it runs with every file, what it can reach, whom it is for, any version waiting, every version with its submitter and
approver, its last 50 runs in the projects you see, **Edit**, **Approve for more people** and **Stop agents running it**.

- **Submitting:** an agent submits through its `script` tool (`submit`), as the person its turn acts as; a turn no
  person started can't, nor can a subagent. A version holds a bash body (≤ 64 KiB) and a manifest: secrets by name,
  typed inputs (an enum of ≤ 32 values or a whole-value pattern with a matching example; a pattern that accepts shell
  metacharacters is refused as free text), prompts, network destinations and a machine profile. The body may read only
  what it declares and hold no credential. A pending version is replaced by a resubmit. The submit answers with who
  can approve and the link to the version's approval page, which the agent gives the person. While the version waits,
  its approval card shows under the submit call in the conversation, the workspace shows as waiting on a person, and
  the Inspector says how many scripts wait. An approval, a decline or a request for changes reaches the agent as its
  conversation's next input, starting a turn when it is idle; each decision, a later revocation too, is also added
  once to its conversation's next model request with who decided and why.
- **What an approval covers:** the version hash, over the body, the whole manifest and the files of the working copy the
  body runs, so changing a secret, input, prompt, destination, profile or file makes a new version (Q-V1). Submitting
  keeps those files, at most 64 and 1 MB in all; the approver opens each before the approval counts, and the machine
  refuses a run once one holds something else (this replaces Q-V3, which left them the agent's code). The content hash
  `sha256("script\n"+body)` is what the machine checks of the body before running. Network destinations are shown
  "Declared, not enforced" (Q-V4).
- **Approving:** the card (Needs you, `/approve/<script>/<n>`, and the confirmation page of an MCP client's
  `scripts.approve` or `scripts.revoke`) shows the body, its diff from the previous approved version, and each secret
  with whether the viewer may use it. Approve takes a passkey. Who decides each scope: **For me**, a holder of the
  submitting workspace (for a bot holder, its sponsor, into the bot's library, Q-V7); **For the project**, its Leads and
  every Owner and Admin (Q-V6); **For the team**, Owners and Admins. Bots never approve. Nobody approves a script using
  a secret its rule wouldn't give them in the submitting project, whether or not they hold the workspace; the card
  names the secret. A bot's own secret, in a script the bot submitted, is approved only by its sponsor. Whoever may
  approve can ask colleagues in the project to check a script or say they lack a value it asks for, and whoever's agent
  is stuck on one asks who can help: a request shows in their Needs you, is answered yes or no with a note, never
  carries a value and decides nothing. An MCP client can also forward a version to people who can approve it
  (`scripts.forward`). The first approval fixes the scope; a wider scope later copies the version there (**Approve for
  more people**), and narrowing is stopping and resubmitting (Q-V5). Decline needs a reason, Ask for changes a note.
- **Running:** `script run` by name: the person's own script while they hold the workspace, then the project's, then
  the team's, or the scope named; the newest approved version unless an older approved one is named (Q-V8, Q-V12). It
  runs on a machine that reports approved scripts and is ready for its profile, in the working copy, as
  `bash --noprofile --norc` on the approved body. Secrets are checked for the run's person in the run's own project
  (Q-V11), pulled by the machine for that run only, put only into that process and redacted from its output; each use
  is audited. An automation's turn runs as the person who enabled it, and with nobody to run as, a script with
  secrets is refused (Q-V16). A bot's run needing a sponsor-rule secret waits for its sponsor (section 12).
- **Versions:** an edit (body only) of an approved version makes a new pending version while the old stays in use; of
  a pending one replaces it. Approving a new version offers to revoke the earlier approved ones, ticked by default;
  unticked, both stay approved. Revoke takes one version or the whole script (pending versions declined), the typed
  name and a passkey. A personal script is revoked or edited by its owner (a bot's by its sponsor), others by their
  scope's deciders. Runs already going finish.
- **Interactive prompts** (code, password, choice, open-a-link) are in `ENVIRONMENT-DESIGN.md` § 5.

## 15. Budgets (not built yet)

A new feature. Budgets **alert only**; they never stop work. An alert goes to Owners and Admins, plus the person whose
spending crossed it, or the bot's sponsor. Budgets sit with the team's providers under Settings › Inference.

## 16. Build order

Each step ships on its own and is proven on a live account, with old and new code running side by side.

1. **Teams step 1: identity split.** Today a request names the account (`userId`, always `ACCOUNT_ID`) and a device;
   the device id stands in for the person in Chatter authors, journal and inspector actors, lifecycle approvals,
   comments and drafts, and per-person settings (git author, defaults) are account-wide. About 29
   `userId !== ACCOUNT_ID` and 12 `registry.userId` / `config.user_id` checks are real tenancy checks and stay. Step 1:
   - **Principals live in `CredentialVaultDO`**, which already owns the device registry every request checks:
     `principals(principal_id, kind person|bot|system, display_name, …)` and a sparse `device_principal(device_id,
     principal_id)`. Both go into the cached registry snapshot, so a verified device carries `principalId` with no
     extra call.
   - **The first Owner's principal id is the account id.** Every existing `USER_*` object, device, MCP connection
     (`USER_MCP_CONNECTIONS` already keys rows by `principal_id`) and Composio link keeps working with no data moved; a
     device with no mapping row is the owner.
   - **No signed shape changes.** `DeviceInvite`, `ApiKey`, `SignedControlRequest` and machine grants keep `userId` as
     the account id; the principal is resolved server-side. The RPC caller gains `principalId`.
   - **Two helpers** replace direct lookups: per-principal objects (`USER_SETTINGS`, `USER_MCP_CONNECTIONS`, later
     `USER_SKILLS`, personal secrets and scripts) by principal, team objects (`USER_PROJECTS`, `USER_STORAGE`, project
     secrets, the rest) by account. For the owner both resolve to today's names, so old and new code share every object
     during a deploy. Skills are the exception: the account id's skills object is the team's list, as it behaved before
     teams, and the first Owner's own list is a separate object, `<account id>:first-owner`, which starts empty.
   - **New attribution records principals**; readers accept old device-id values and fall back when a name can't be
     resolved.
   - **Risk:** `UserSettings.profile.handle` doubles as the account's hostname handle (`routeAccountRpc` refuses any
     other host). It moves to account state with one release that writes both and reads the new place first.
2. **Navigation:** the nine-icon sidebar, Settings as a full page with "← Back to work", the "Settings for" picker,
   Project settings as a full page; remove the Team | Mine switch and the removed sidebar entries. Settings actions as
   dialogs and wizards.
3. **People, invites (allowed domains), account roles, project memberships and roles, visibility** on project and live
   pages; People and person pages with read-only views and Revoke.
4. **Attribution and the audit log.**
5. **The handle:** holders, requests, take-over and assign, notes, questions to holders, approvals by role.
6. **Personal resources**, including the inference rotation, and GitHub access per person (token order, `GH_TOKEN`,
   credential helper).
7. **Secrets with rules:** team, project, personal and asked-for values; delivery to approved scripts, browser
   autofill and the cleared shell; redaction. Replaces today's account Secrets and workspace credentials.
8. **Approved scripts** library and approvals (and prompts, per `ENVIRONMENT-DESIGN.md`). Built, not deployed
   (SIMPLIFICATION 469–480, 482): the library, card and pages, running by name, prompts, a bot's own secrets with its
   sponsor approving each use, and machine profile approvals.
9. **Per-person MCP grants** with the slice picker.
10. **Bots**, replacing account integrations: profile pages, Sign-ins, the bot's secrets with sponsor approval per use,
    commit author, blocked sign-ins when the sponsor goes.
11. **MCP servers on machines** through the relay.
12. **Needs you additions:** failed automation runs and the other new rows.
13. **The team's Slack bot** and pre-registered OAuth clients for MCP connections.
14. **Budgets** (alert only).

## 17. Open questions

Carried from the 2026-11-25 list, each with the suggestion it still carries:

1. Does a new holder inherit the open questions? *Yes.*
2. A limit on handles per person? *No.*
3. Can a permitted non-holder change a workspace's phase? *Only holders, plus Leads.*
4. ~~A phase proposal with several permitted holders.~~ No phase proposals: the agent moves the phase itself (section 6).
5. The payer changes mid-turn: *usage splits by request; the turn's starter stays its author.*
6. Handle requests: *expire after about a day; cancelled when the asker leaves or every holder lets go.*
7. A per-viewer status ("Waiting on Rina"): *yes.*
8. Header crowding next to the board: *fold the handle's actions into one menu.*
9. Two holders connect the same service: *the turn starter's connection wins.*
10. A removed person's pending invites: *cancelled.*
11. Who gets a handle request for a workspace a bot holds? *Its sponsor.*
12. Who accepts a bot's proposal when only a bot holds the handle? *Any project member whose role allows it.*
13. The role an Admin gets on Join project: *chosen on joining, default Lead.*
14. Can a project's Lead remove a bot from their project, or change its project role, when someone else sponsors it?
    *Yes.*
15. Does creating a bot's client secret need a passkey, as account integrations do today? *Yes.*

New with this revision:

16. Since only Admins and Owners may sponsor a bot, a Member never manages one and never sees the "Settings for"
    picker. Is that intended, or should a Member be able to manage a bot without sponsoring it?
17. How are today's account Secrets and account integrations moved into team secrets and bots: a one-time migration,
    or re-entered by hand? Secrets: a one-time migration, built (SIMPLIFICATION 424). Each account secret becomes a
    team secret with the same name and value, and each grant becomes its rule for that project; the old tables stay one
    release as a rollback copy. Integrations: open.
18. Where budgets are set (per person, per bot, per project, team-wide) and over what period is not decided.
