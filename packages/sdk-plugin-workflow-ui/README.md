# @tailor-platform/sdk-plugin-workflow-ui

The Workflow tab of `tailor studio` (beta). It runs a workflow job, and the jobs it starts, as a temporary workflow on the selected workspace, without deploying, the way `tailor workflow run` does.

Studio depends on this package, so there is nothing to install and it adds no command.

## What the tab shows

- The workflows of the project, each with the jobs its main job reaches. Jobs that no workflow reaches are not listed. Press Reload after you edit the code.
- A run form: the job to start at and its argument, which is a JSON object or `null`. Blank passes no argument.
- The run as a timeline of job calls or as a graph, with the status, argument, result and logs of each job. Before a run, the graph shows the jobs the chosen job would reach.
- The past runs of the selected workflow. Selecting one puts its job and argument back in the form, so you can run it again.

Runs are saved under `.tailor/studio/workflow-runs/`, at most 50, because the temporary workflow is removed after a run and the Platform no longer lists it.

## What to know

- A run starts only when you press Run. Saving a file does not run it again.
- Stopping, switching the profile and closing Studio only stop waiting. The run goes on, and a later `tailor workflow run`, `tailor deploy` or `tailor workflow prune` removes its temporary resources.
- A run that reaches a wait point shows as waiting until the wait is resolved.
- A child job's argument can only be read while its parent is waiting for it, so it may be missing for a job that finishes quickly.
- The retry and concurrency policies of the workflow are not applied to a temporary workflow.
