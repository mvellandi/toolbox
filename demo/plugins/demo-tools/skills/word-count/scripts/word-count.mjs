#!/usr/bin/env node
import { readFileSync } from "node:fs";

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("Usage: word-count.mjs <file> [<file> ...]");
  process.exit(1);
}

for (const file of files) {
  try {
    const text = readFileSync(file, "utf8");
    const lines = text === "" ? 0 : text.split(/\r?\n/).length - (text.endsWith("\n") ? 1 : 0);
    const words = (text.match(/\S+/g) ?? []).length;
    console.log(JSON.stringify({ file, lines, words, characters: [...text].length }));
  } catch (error) {
    console.log(JSON.stringify({ file, error: error.message }));
  }
}
