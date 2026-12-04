# 16. S3-compatible object storage, served by RustFS

- Status: Accepted
- Date: 2026-12-04

## Context

crewboard stores run artifacts, such as logs, patches and reports, in object storage, and makes them visible only once a fenced write commits them (ADR 0008). The development stack and single-server installs need an object store that runs in a container on both amd64 and arm64.

MinIO was the planned choice. Its open-source repository was archived in April 2026, and its server image is no longer published on Docker Hub, so it would receive no more security fixes.

## Decision

- crewboard talks to object storage **only through the S3 API**, with an S3 client configured by endpoint, region, bucket and credentials. No code depends on a particular server's own API, admin tools or extensions.
- The Compose stack runs **RustFS** (Apache-2.0) as its S3-compatible server, pinned by version and image digest.
- The S3 settings come from `CREWBOARD_*` environment variables, so the same code works against RustFS, another S3-compatible server, or a hosted service.

## Consequences

- The object store can be replaced, for example by SeaweedFS or a cloud provider's storage, by changing configuration and the Compose service, with no code changes.
- Only features in the common S3 API may be used. Anything outside it needs a new record.
- RustFS is a young project. If it stalls or proves unreliable, replacing it is cheap, for the reason above.

## Alternatives considered

- **The last MinIO image, or a third-party mirror of it.** Works today, but receives no security fixes.
- **SeaweedFS.** Mature and Apache-2.0, but configured quite differently from the MinIO-style setup the stack was planned around. It remains the first candidate if RustFS is replaced.
- **Garage.** Light and well suited to small servers, but needs a cluster layout step before first use, and is AGPL-3.0.
- **The local file system.** Simple, but it would give development a different storage model from production and would not test the S3 path.
