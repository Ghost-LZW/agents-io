import { Type, type Static } from '@sinclair/typebox';

/** Bounds of `hello.agentTools`: an executor cuts its report to them (a hello that fails its schema is refused). */
export const EXEC_AGENT_TOOLS_LIMITS = { maxTargets: 64, pathChars: 4096, textChars: 1024, maxProfiles: 32, maxNames: 32, nameChars: 128 } as const;

/**
 * Where one harness + profile of the machine reads skills, and whether the aio skill is there
 * (`skill.profiles[]`, docs/design/executor-update §agent tools): one entry per config dir, naming
 * the harness (`claude-code`, `codex`, an ACP flavor such as `agy`; `shared` for `~/.agents/skills`),
 * how the executor knows the dir (`via`: `default` the harness's own, `env` a variable of the
 * executor's, `instance` a configured instance, `known` another usual place that exists, `shared`),
 * the instances that run with it and their profiles, the catalog's model names those instances take,
 * and the state: `current`, `missing` (not there; `reasonCode` `not_created`, `removed`,
 * `install_error`), `refused` (`edited`, `unsafe`, `failed`; `reason` says why) or `not_applicable`
 * (`not_installed`: the harness is not installed here).
 */
export const ExecSkillProfile = Type.Object(
  {
    harness: Type.String({ maxLength: 64 }),
    via: Type.Array(Type.String({ maxLength: 16 }), { maxItems: 8 }),
    configDir: Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.pathChars }),
    path: Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.pathChars }),
    state: Type.String({ maxLength: 32 }),
    reasonCode: Type.Optional(Type.String({ maxLength: 32 })),
    reason: Type.Optional(Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.textChars })),
    env: Type.Optional(Type.Array(Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.nameChars }), { maxItems: 8 })),
    instances: Type.Optional(
      Type.Array(
        Type.Object(
          {
            name: Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.nameChars }),
            profiles: Type.Optional(Type.Array(Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.nameChars }), { maxItems: EXEC_AGENT_TOOLS_LIMITS.maxNames })),
          },
          { additionalProperties: true },
        ),
        { maxItems: EXEC_AGENT_TOOLS_LIMITS.maxNames },
      ),
    ),
    models: Type.Optional(Type.Array(Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.nameChars }), { maxItems: EXEC_AGENT_TOOLS_LIMITS.maxNames })),
  },
  { additionalProperties: true },
);
export type ExecSkillProfile = Static<typeof ExecSkillProfile>;

/**
 * What the executor keeps for the agents on its machine, done at each start (so after each update):
 * the aio skill installed per target (`aio skill install`: `installed`, `updated`, `unchanged`,
 * `removed`, refused as `modified` / `unsafe`, or `failed`, with the reason in `note`; `error` when
 * it could not run at all; `record` when the install record is not in the executor's own state
 * directory: where it went, or that it was kept nowhere, and why), and under `aio exec keep` the
 * `aio` command (`ensureKeeperAioLink`: `created`, `updated`, `unchanged`, `shadowed`,
 * `kept_existing`, or `failed`; `form` `symlink` or `launcher`). `at`: when. `skill.profiles`: the
 * same per harness + profile (`ExecSkillProfile`), checked again at each hello; `skill.home`: the
 * home directory, so a reader can write those paths as `~/…`.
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
        profiles: Type.Optional(Type.Array(ExecSkillProfile, { maxItems: EXEC_AGENT_TOOLS_LIMITS.maxProfiles })),
        home: Type.Optional(Type.String({ maxLength: EXEC_AGENT_TOOLS_LIMITS.pathChars })),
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
