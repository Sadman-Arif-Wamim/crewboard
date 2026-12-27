// What crewboard asks of each role an agent can fill (ADR 0044): its instructions, the board's
// tools it may call, what it may ask the runner for, and what its run must produce. An engine only
// does the job; the contract defines it.

/** What an agent is needed for: planning a brief, building a ticket, or checking the work. */
export const agentRoles = ['planner', 'builder', 'qa'] as const;
export type AgentRole = (typeof agentRoles)[number];

/**
 * Every tool of the board there is (ADR 0005), whoever may call it. Stored events name tools, so a
 * name is never removed: a contract that no longer gives a tool leaves it here.
 */
export const boardTools = [
  'get_ticket',
  'list_dependencies',
  'post_progress',
  'attach_artifact',
  'request_review',
  'ask_human',
  'propose_plan',
  'get_project_summary',
] as const;
export type BoardTool = (typeof boardTools)[number];

/** What the runner allows an agent that asks. What an agent does without asking is not covered. */
export interface RolePermissions {
  /** Write, edit, delete or move files, inside the workspace. */
  readonly changeFiles: boolean;
  readonly runCommands: boolean;
  readonly useNetwork: boolean;
}

/**
 * What a run must end with. `plan`: a plan that propose_plan accepted. `change`: a commit that
 * passes the stage's tests. `check`: the same, or no change when nothing needed correcting.
 */
export type RoleResult = 'plan' | 'change' | 'check';

/** One released version of a role's contract. Never edited: a change is the next version. */
export interface RoleContract {
  readonly role: AgentRole;
  readonly version: number;
  /**
   * The start of the prompt. `{{id}}` stands for the random ID in the tags around untrusted text,
   * which the runner makes for each job.
   */
  readonly instructions: string;
  readonly tools: readonly BoardTool[];
  readonly permissions: RolePermissions;
  readonly result: RoleResult;
}
