# 53. Importing a repository from its address

- Status: Accepted
- Date: 2026-12-25
- Amends: [ADR 0051](0051-importing-a-repository.md)

## Context

Making a bundle is a detour for a repository that is already public. But a server that opens an address of a person's choice can be made to open its own network: the database beside it, or a cloud's metadata service. The name in an address can lead there, change where it leads after it was checked, or be a redirect to it.

## Decision

**The operator lists the hosts,** in `CREWBOARD_IMPORT_ALLOWED_HOSTS`, for the server and the worker. Each is an exact name; there are no wildcards. The list is empty by default. Then `POST /v1/orgs/{org_id}/projects/{project_id}/imports/url` refuses every address, and the page does not offer it. The worker checks the list again, since only it connects.

**An address is `https`, a host's name and a path, and nothing else.** One with a username, password, query, fragment, other port or IP address is refused before anything is stored or logged. The answer does not repeat it. A check in the database refuses the same. The parser is a pattern of our own, stricter than any URL parser, and git gets the address put together again from the parts that were checked.

**The worker decides where git connects.** It looks the name up once. If any of its addresses is not on the public internet, the import is refused, even if others are. Private, link-local, shared and reserved ranges are not, nor is any IPv4 address inside an IPv6 one. The worker then opens a connection to at most four of the addresses, IPv4 first, and git gets the first that answers, through `http.curloptResolve`. So a name that changes its answer changes nothing. git before 2.37 ignores that setting, so with a list and an older git the worker does not start.

**git may use nothing else.**

| Setting                                                         | What it rules out                                                    |
| --------------------------------------------------------------- | -------------------------------------------------------------------- |
| `protocol.allow=never`, `protocol.https.allow=always`           | Every protocol but `https`, such as `file` and `ext`                 |
| `http.followRedirects=false`                                    | Redirects, and other hosts a plain file server names for its objects |
| `transfer.bundleURI=false`, `fetch.uriProtocols=`               | Addresses the host offers for parts of the repository                |
| `http.proxy=`                                                   | A proxy, which would look the name up itself                         |
| `credential.helper=`, `core.askPass=`, a home folder of its own | Sending a password or key of the worker's                            |
| `http.sslVerify=true`                                           | An environment that turns certificate checks off                     |

Nothing in crewboard turns certificate checks off. Tests give git a certificate to trust, through code that production does not use.

**A clone goes through the checks of a bundle, in the same code.** git fetches the host's `HEAD` into the scratch repository of ADR 0051, with its limit on memory, one thread and no search for new deltas. From there on nothing differs: the files are counted, and `main` is fetched into a clean repository, where every object is checked.

**The size is measured while it arrives.** git has no limit of its own on a fetch. The worker adds up the scratch folder four times a second, counts each file as 4 KiB or more, and stops git above `CREWBOARD_IMPORT_MAX_BYTES`. Under 1 KB a second for a minute also ends it, as does `CREWBOARD_IMPORT_TIMEOUT_MS`. The page shows how much has arrived.

**The worker's container has a limit on memory, 3 GiB in Compose.** A host can list branches without end. git keeps them all in memory, where the size on disk shows nothing, and in pieces too small for ADR 0051's limit on one request: 2.5 GB in eight seconds, measured. Over the container's limit the system ends git, the import fails, and the worker goes on. An operator who runs the worker without Compose sets such a limit too.

**Each failure has a reason in words,** such as `address_not_allowed`, `redirected` or `repository_unavailable`. git's own message holds the address and what the host said, so it is neither stored nor logged.

**The address is in Postgres only.** The workflow is given the import's ID, and the activity reads the address, so Temporal's history does not hold it.

## Consequences

- Only public repositories can be imported this way. For a private one, or one on a private network, upload a bundle.
- A repository that moved is refused, and the person has to enter its new address.
- Hosts that serve a repository from a second name do not work, unless that name is entered and listed.
- On a network that reaches IPv4 through NAT64 with DNS64, names get addresses in `64:ff9b::/96`, and every import from an address is refused.
- The worker must reach the listed hosts directly on port 443, not through a proxy. Its image has the usual certificate authorities.
- A fast host can send more than the limit in the quarter of a second between two measurements. The volume needs that much room.
- The previous release cannot read an import from an address. Set the list only once every server and worker runs this one.
- `repository import failed` with `reason: server_fault` stays the message to alert on.

## Alternatives

- **Any public host.** The server could then be used to send requests to anybody, and every host's software would be trusted to answer git well.
- **Refusing only the bad addresses of a name.** A name that leads both inside and outside is either a mistake or an attack.
- **Checking the name and letting git look it up again.** The second answer can differ from the first.
- **Following redirects and checking each.** git follows them itself and cannot ask in between.
- **A proxy that filters requests.** Stronger, and one more service to run. An operator can still limit the worker's network.
