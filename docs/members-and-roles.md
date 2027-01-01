# Members and roles

People belong to an organization as an **admin** or a **member**. Whoever creates an organization is its first admin, and it always keeps at least one.

The **Members** page lists everyone, with their role and the day they joined. Admins invite people, change roles and remove people there. Anyone can leave, except the last admin.

## What each role may do

Some actions make agents work. That uses the compute of the machine a runner is on, and the AI plan or API key its owner gave it. The last column marks them.

| Action                                                | Admin | Member | Can start agents                                         |
| ----------------------------------------------------- | ----- | ------ | -------------------------------------------------------- |
| Approve or revoke a runner                            | Yes   | No     | An approved runner takes waiting work at once            |
| Choose the engines and limits of each role            | Yes   | No     | Waiting work may start with another engine               |
| Change someone's role, or remove them                 | Yes   | No     | No                                                       |
| Invite someone, and see or revoke open invites        | Yes   | No     | No                                                       |
| See the members, and leave                            | Yes   | Yes    | No                                                       |
| See projects, tickets, runs, reviews and runners      | Yes   | Yes    | No                                                       |
| Create a project, import a repository or download one | Yes   | Yes    | No                                                       |
| Write or edit a draft, and change labels              | Yes   | Yes    | No                                                       |
| Add a blocker to a ticket                             | Yes   | Yes    | No                                                       |
| Remove a blocker from a ticket                        | Yes   | Yes    | **Yes**, if the ticket is Ready and it was the last one  |
| Mark a ticket Ready                                   | Yes   | Yes    | **Yes**, once everything it waits for is done            |
| Submit a brief                                        | Yes   | Yes    | **Yes**, the planner reads the project and writes a plan |
| Approve a plan                                        | Yes   | Yes    | **Yes**, for every ticket of the plan                    |
| Reject a plan                                         | Yes   | Yes    | No                                                       |
| Approve a change in review                            | Yes   | Yes    | **Yes**, for the tickets that waited for this one        |
| Ask for changes in review                             | Yes   | Yes    | **Yes**, the ticket goes back to the builder and QA      |

So let in only people who may spend what your runners cost. The limits an admin sets hold for each run, not for each person.

## Inviting someone

1. On **Members**, choose **Create invite link** and copy the link. It is shown only this once.
2. Send it to the person yourself. crewboard sends no email.
3. They open it, see which organization it is for and who made it, and join. They can create an account there or use the one they have.

They join as a member. An admin can then make them an admin.

- **Whoever opens the link first can join**, so send it only to the person it is for.
- A link works once, and for 7 days. An organization can have 20 open at a time.
- Any admin can revoke an open link under **Open invites**.
- When an admin is removed, leaves or becomes a member, the open links they made stop working.

If a link does not work, the page does not say why. It may be incomplete, used, revoked or expired. Make a new one.

## When someone leaves or is removed

- They lose access at their next request, and their live pages close.
- What they did stays, with their name marked as left.
- Work they started goes on.
- **Runners they approved stay paired.** An admin can revoke them on **Agents and runs**. If the runner is on that person's own machine, revoke it.
- If it was their last organization, they can still sign in. They see that they are in none, and can sign out or join another with an invite link.

[ADR 0059](adr/0059-members-roles-and-leaving.md) says how this works, and [ADR 0060](adr/0060-invites-by-link.md) how invites do.
