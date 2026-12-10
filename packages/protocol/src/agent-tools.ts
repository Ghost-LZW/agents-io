import { Type, type Static } from '@sinclair/typebox';

/** Bounds of `hello.agentTools`: an executor cuts its report to them (a hello that fails its schema is refused). */
export const EXEC_AGENT_TOOLS_LIMITS = { maxTargets: 64, pathChars: 4096, textChars: 1024 } as const;

/**
 * What the executor keeps for the agents on its machine, done at each start (so after each update):
 * the aio skill installed per target (`aio skill install`: `installed`, `updated`, `unchanged`,
 * `removed`, refused as `modified` / `unsafe`, or `failed`, with the reason in `note`; `error` when
 * it could not run at all; `record` when the install record is not in the executor's own state
 * directory: where it went, or that it was kept nowhere, and why), and under `aio exec keep` the
 * `aio` command (`ensureKeeperAioLink`: `created`, `updated`, `unchanged`, `shadowed`,
 * `kept_existing`, or `failed`; `form` `symlink` or `launcher`). `at`: when.
 * Sent in `hello.agentTools`; a host shows it with the machine (`aio executor list`, `machines`).
 */
export const ExecAgentTools = Type.Object(
  {
    at: Type.Integer({ minimum: 0 }),
    skill: Type.Object(
      {
        targets: Type.Array(
          Type.Object(
            {
              path: Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.pathChars }),
              state: Type.String({ maxLength: 32 }),
              note: Type.Optional(Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.textChars })),
            },
            { additionalProperties: true },
          ),
          { maxItems: EXEC_AGENT_TOOLS_LIMITS.maxTargets },
        ),
        error: Type.Optional(Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.textChars })),
        record: Type.Optional(
          Type.Object(
            {
              path: Type.Optional(Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.pathChars })),
              note: Type.Optional(Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.textChars })),
            },
            { additionalProperties: true },
          ),
        ),
      },
      { additionalProperties: true },
    ),
    aio: Type.Optional(
      Type.Object(
        {
          action: Type.String({ maxLength: 32 }),
          form: Type.Optional(Type.String({ maxLength: 32 })),
          path: Type.Optional(Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.pathChars })),
          message: Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.textChars }),
        },
        { additionalProperties: true },
      ),
    ),
  },
  { additionalProperties: true },
);
export type ExecAgentTools = Static<typeof ExecAgentTools>;
