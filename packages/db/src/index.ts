export { verifyChain, type VerifyChainOptions } from './events/chain-verifier.ts';
export {
  createEventStore,
  type AppendedEvent,
  type EventActor,
  type EventStore,
  type EventStoreDeps,
  type InvalidEvent,
  type NewEvent,
} from './events/event-store.ts';
export type { BrokenLinkReason, ChainBroken, ChainPosition } from './events/hash-chain.ts';
export type { JsonValue } from './events/json.ts';
export type {
  InvalidMigrationFiles,
  Migration,
  MigrationDrift,
  MigrationPhase,
} from './migrations/plan.ts';
export { migrate, migrationsDirectory, type MigrateOptions } from './migrations/runner.ts';
export {
  createPool,
  pingDatabase,
  type DatabasePool,
  type Pingable,
  type PoolOptions,
} from './pool.ts';
export { checkDatabaseRole, type RlsBypass, type UnsafeDatabaseRole } from './role-check.ts';
export {
  withOrgTransaction,
  type OrgTransaction,
  type OrgTransactionOptions,
  type TransactionClient,
  type TransactionPool,
} from './transaction.ts';
