#!/usr/bin/env node
import { text } from 'node:stream/consumers';
import { execute } from '../src/commands.js';
import { openJournal } from '../src/journal.js';

const args = process.argv.slice(2);
const answer = await execute(args, {
  journal: openJournal(process.env.ROUND_BOOK ?? 'round-book.jsonl'),
  input: ['book', 'scan'].includes(args[0]) ? await text(process.stdin) : '',
});

if (answer.ok) console.log(answer.text);
else console.error(answer.error);
process.exitCode = answer.ok ? 0 : 1;
