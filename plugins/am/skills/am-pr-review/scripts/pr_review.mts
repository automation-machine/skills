#!/usr/bin/env node
// Intent-aware review of a pull request or of local changes.
//
// Two independent reviewers (intent and code), a blinded judge, one optional rebuttal round, and a fixed disposition
// rule. Every agent call is a separate headless CLI process, so each stage has a fresh context.
//
// Node.js only, no packages. Requires git; gh for pull request mode.
import { main } from './review.mts';

const code = await main(process.argv.slice(2));
process.exitCode ??= code; // an interrupt has set its own
