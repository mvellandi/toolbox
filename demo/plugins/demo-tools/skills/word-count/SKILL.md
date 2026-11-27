---
name: word-count
description: Count lines, words, and characters in one or more text files. Use when the user asks for the size, length, or word count of a file.
---

# Word count

Run the bundled script with Node.js. Give it one or more file paths.

```sh
node <this-skill-directory>/scripts/word-count.mjs <file> [<file> ...]
```

The script prints one JSON object per file: `file`, `lines`, `words`, `characters`.

Report the numbers to the user. If a file does not exist, the script prints an `error` field for that file.
