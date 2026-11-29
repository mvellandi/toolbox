---
name: toolbox
description: Show the toolbox state of the current project, meaning which toolboxes, plugins, skills and MCP servers the `tbx` command installed. Use when the user asks which toolboxes are active, or before changing toolboxes, so that the previous state is on record in the conversation.
---

# Toolbox state

`tbx` is a command on `PATH` that installs named toolboxes of agent skills and MCP servers into a project. This skill puts the current project's state into the conversation, so that the user can see it now and find it again later.

## Report the state

1. Run `tbx status --json` in the project root: the folder with `.agents/toolbox.json`, usually the working directory.
2. Print this block, filled in from the JSON, and nothing more unless the user asks:

   ```
   Toolbox state: <project folder name>, <local date and time>
   - Toolboxes: <installed.toolboxes, or "none">
   - Project MCP servers: <projectServers ids, or "none">
   - Plugins: <name@version for each of installed.plugins>
   - Pin: <"matches the install", or "differs: the pin names <pin.toolboxes>; run `tbx sync`">
   ```

3. If the command is missing or fails, say so and show its error. Do not work out the state from files.

## What the state means for this session

The state is the project's state now. A session keeps the skills and MCP servers it started with. If the toolboxes changed after this session started, it still has the old ones; a new, resumed or forked session gets the new ones. Say this when the user is about to change toolboxes.

This skill only reports. The user changes toolboxes with `tbx use <toolbox>...`.
