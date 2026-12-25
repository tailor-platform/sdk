---
description: "Copy the TailorDB records, files, and IdP users of an application from one workspace to another with tailor data clone, and rehearse migrations against cloned data."
---

# Cloning Application Data

`tailor data clone` copies the data of an application from one workspace to another, for example to fill a staging workspace with production records before testing a release against them. It copies the records of every TailorDB namespace registered in the application, and optionally TailorDB file content and IdP users.

For the full option list, see [`data clone`](./cli/data.md#data-clone).

## Prerequisites

The platform rejects a clone unless all of the following hold:

- The source and target workspaces are in the same region.
- You have editor access to both workspaces.
- The application is deployed to the target under the same name, with the same namespaces and the same TailorDB schema as the source. Deploy the version that runs in the source to the target first.
- The target is empty for everything the clone copies: the TailorDB records of the application's namespaces, plus its files with `--copy-files` and its IdP users with `--copy-idp-users`.

## Cloning into another workspace

1. Deploy the source's version of the application to the target workspace:

   ```bash
   tailor deploy -w <target-workspace-id>
   ```

2. If the target already has records, empty its TailorDB tables:

   ```bash
   tailor tailordb truncate --all -w <target-workspace-id>
   ```

   `truncate` removes the records and their files. When you clone IdP users, remove those from the target separately.

   `--all` leaves out the namespaces the config declares `external: true`. Empty those as described in [Applications that share a namespace](#applications-that-share-a-namespace).

3. Start the clone:

   ```bash
   tailor data clone --from <source-workspace-id> --to <target-workspace-id>
   ```

   The application is the one named by `name` in `tailor.config.ts`, so run these steps from that application's project, except for emptying an external namespace. The command asks for confirmation unless `--yes` is given.

With a [workspace config](./workspace.md#commands) (Beta), the application is the only one in `apps`, or the one `--name` names, which a workspace with several applications requires. Only the TailorDB namespaces that application lists are cloned, so in step 2 empty each of them with `tailor tailordb truncate --namespace <namespace> -w <target-workspace-id>` instead of `--all`, which also empties the namespaces of the other applications.

### Applications that share a namespace

Each clone copies every namespace of its application, including one that another application uses too. When you clone several applications that share a namespace, the first clone fills it in the target, and the next one is rejected because the namespace already contains data. Before each later clone, empty the shared namespace from the project whose config owns it, not from one that declares it `external: true`:

```bash
tailor tailordb truncate --namespace <namespace> -w <target-workspace-id>
```

Add `--config <path>` when the config that owns it is not the project's `tailor.config.ts`. `truncate` cannot empty a namespace that no Tailor config owns, such as one managed with Terraform.

The next clone then copies the namespace again. Records written to it in the target since the previous clone are lost. If you need its files, pass `--copy-files` to the later clone too: `truncate` removes them, although they can stay readable for a few minutes.

## What is copied

| Data                      | Copied                    |
| ------------------------- | ------------------------- |
| TailorDB records          | Always                    |
| TailorDB file content     | With `--copy-files`       |
| IdP users, with passwords | With `--copy-idp-users`   |
| Configuration and schema  | No — deploy them yourself |

The records the clone writes start no [record trigger](./services/executor.md#record-triggers) in the target. [`.serial()`](./services/tailordb/index.md#serial--auto-increment) fields go on from the counter of the source, and can skip some numbers.

Without `--copy-files`, file fields in the target keep their references, but the content they point to is absent. Without `--copy-idp-users`, records that store IdP user IDs refer to users that do not exist in the target.

Cloning IdP users copies credentials that sign in to the source. Do not clone users from production into a workspace that people outside the production audience can reach.

## Waiting for a clone

A clone runs asynchronously on the platform. The command prints an operation ID when the clone starts, then waits until it completes or fails.

Pressing Ctrl+C, or passing `--no-wait`, stops only the waiting; the clone keeps running. Check on it later with the operation ID:

```bash
# Print the current status once
tailor data operation get --from <source-workspace-id> --to <target-workspace-id> --operation-id <operation-id>

# Wait until it completes or fails
tailor data operation get --from <source-workspace-id> --to <target-workspace-id> --operation-id <operation-id> --wait
```

With `--json`, `data clone` reports `status: "completed"` once the clone has finished, or `status: "started"` with `--no-wait`.

## Rehearsing migrations with cloned data (Beta)

To test pending TailorDB migrations against a copy of real records, use `tailor tailordb migration test --data clone` instead of cloning by hand. It creates a temporary workspace, deploys the pre-migration schema, clones the records, and runs the pending migrations. That command copies TailorDB records only; see [Clone mode](./services/tailordb/migration-testing.md#clone-mode).
