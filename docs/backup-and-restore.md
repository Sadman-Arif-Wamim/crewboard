# Backup and restore

crewboard keeps its state in two places: the Postgres database, and every project's git repository. A backup holds both, taken in that order, so every commit the database names exists in the backup ([ADR 0042](adr/0042-backups-online-indexes-and-progress-retention)). It runs on the Compose stack and needs no cloud storage.

## Back up

With the stack's Postgres running:

```bash
sh deploy/compose/backup.sh /srv/backups/crewboard-2026-12-20
```

The folder must not exist. It will hold `database.dump`, a `pg_dump` of the crewboard database, and `repositories/<org_id>/<project_id>.bundle`, a `git bundle` of each repository with all its branches. A repository with no commits, which git cannot bundle, is recorded as an empty `<project_id>.empty` marker and restored as an empty repository. Only you can read it: it holds everything crewboard knows, including people's names and what their agents wrote. Keep it where you keep other secrets. The stack can keep running during a backup. To back up on a schedule, run the command from cron or a timer with a new folder each time, and delete old ones yourself.

Run the restore below on a spare machine from time to time. A backup you have not restored is a guess; CI restores one on every change.

## What is not in a backup

| Left out                 | What happens after a restore                                                                                                                                                                      | What to do                                                                                                                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Temporal's databases     | Pipelines that were running have no workflow waiting for them, so they do not continue. Tickets, runs, jobs and the event log are all restored.                                                   | Look at the board for tickets that were in progress when the backup was taken. Do not restore Temporal's databases from another moment than crewboard's: a workflow and the ticket it works on could then disagree.            |
| Imports in progress      | Their files are not saved, and no workflow continues them. The project says it is importing for up to two hours after the import began.                                                           | Upload the repository again after that ([ADR 0051](adr/0051-importing-a-repository)).                                                                                                                                          |
| The capability key       | The `capability-key` job makes a new key on the first start with an empty volume. Tokens signed with the old key are refused, so a run that was in progress cannot report, and its lease expires. | Nothing, unless runs must survive a restore. Then keep the key (`CREWBOARD_CAPABILITY_PRIVATE_KEY`, or the volume's file) in your secret store and set it in `.env` before the first start. Never put it in the backup folder. |
| Runners' own credentials | Each runner keeps its credential in its own volume, and its hash is in the database, so runners stay paired.                                                                                      | Nothing.                                                                                                                                                                                                                       |
| Deleted progress entries | Entries of jobs that ended more than `CREWBOARD_PROGRESS_RETENTION_DAYS` ago are deleted, and the run page says when. A backup made earlier still holds them.                                     | Nothing.                                                                                                                                                                                                                       |

## Restore

Restore into a fresh stack: an empty Postgres data volume and an empty repositories volume, on a new machine or after `docker compose -f deploy/compose/compose.yaml down --volumes`, which **deletes all data** in the stack. `restore.sh` refuses a database that already has tables, and a repository that already exists.

1. Start only Postgres. On a fresh volume it creates the roles `crewboard_app` and `crewboard_worker`, which a database dump does not carry.

   ```bash
   docker compose -f deploy/compose/compose.yaml up -d --wait postgres
   ```

2. Restore the database and the repositories:

   ```bash
   sh deploy/compose/restore.sh /srv/backups/crewboard-2026-12-20
   ```

   The database restores in one transaction: whole, or not at all. If a repository fails afterwards, fix the cause and restore the repositories alone with `sh deploy/compose/restore.sh --repositories-only <folder>`; a repository that already restored is refused, so remove it first with `docker compose run --rm --no-deps --entrypoint rm worker -rf <path>`.

3. Start the rest of the stack. The `migrate` job finds every migration applied and does nothing.

   ```bash
   docker compose -f deploy/compose/compose.yaml up -d
   ```

4. Sign in and open a project. Check the board against what you expect, and look for tickets that were in progress when the backup was taken.

To restore into a stack with other passwords, set them in `deploy/compose/.env` before step 1: the roles are created with them.

## Moving to the worker role

A database made before [ADR 0042](adr/0042-backups-online-indexes-and-progress-retention) has `crewboard_worker` without a password, because a migration cannot choose one. Before the worker connects as it, set one and point the worker at it:

```sql
ALTER ROLE crewboard_worker LOGIN PASSWORD 'a-password-only-you-know';
```

Then set the worker's `CREWBOARD_DATABASE_URL` to the same user and password. Until then the worker's hourly cleanup of old run progress fails and says so in its log.
