# Nested agents in Herdr

Use the installed `herdr-core` skill (`hc --skill`) for delegated agents.
They appear under their parent in the Sessions list when launched without a pane.

1. Run `herdr-app ls` and `herdr-app status` to identify the Codex terminal you
   are currently using. After recovery, `HC_TERMINAL_ID` can refer to an older
   terminal, so check the live app instead of assuming the environment is current.
2. Launch with that explicit parent and a useful name:

   ```sh
   hc run --bg --parent <active-codex-terminal> --name design-review \
     --cwd /path/to/project claude --model fable --effort medium
   ```

3. Run `hc wait design-review`, check readiness with `hc read design-review`,
   then send the task with `hc send design-review "Review this change; do not edit files or start more agents."`.
   Wait for completion with `hc wait design-review` and read the report.
4. Verify that `herdr-app ls` lists the helper in the parent's `sub_agents`.
   Leave it without a dedicated tab; clicking its nested row opens Herdr's peek.
5. After collecting the result, run `hc kill design-review` and `hc rm design-review`.
   Only clean up helpers you launched.

For an explicitly authorized Claude YOLO workflow, add
`--dangerously-skip-permissions` to the launch command. The installer does not
enable this or change any agent's permissions. Model availability depends on
your Claude account; the example used Fable 5.2 at medium effort.
