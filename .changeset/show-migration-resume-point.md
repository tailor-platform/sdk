---
"@tailor-platform/sdk": minor
---

When an earlier deploy left a multi-step TailorDB migration in progress, `tailor deploy` (with the plan, `--dry-run` included), `tailor tailordb migration status`, and `tailor tailordb migration validate` now say what the next deploy does with its steps: the step it resumes at, the completed steps, and the error the earlier run failed with. When completed steps would run again, because you added, removed, renamed, or reordered steps or the earlier run was canceled, they name those steps and the `--migration-skip-steps` value that keeps them from running again, and say to skip only the steps that must not run twice, because a skipped step does not process rows written since it completed. When the earlier run is gone, they say that every step runs again and how to finish the migration without a deploy. When it is still running, they say that a deploy waits for it. `migration validate` still passes in each of these cases, but says "OK" only when the next deploy resumes the migration.

The plan that `tailor deploy --dry-run --json` prints and `deploy({ dryRun: true })` returns has the same facts in `inProgressMigrations`, `migration status --json` in `inProgressMigrationSteps`, and `migration validate --json` in `migrationInProgress.steps`. The new type `InProgressMigration` describes them. A deploy that runs steps again now reports its `migrationNotice` warning with the plan as well as when the run starts, and the `warnings` of a dry run list it.

The warning that every step runs again no longer lists a completed step that you renamed or removed among the steps that run again; it names that step separately.
