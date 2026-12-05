// Turns a crash of a reproduction into exit code 70. Node's own exit code for an uncaught error
// is 1, which is also the verdict "the defect does not reproduce": a crashed script would read as
// a fixed defect.
//
// run.mjs has Node load this file before the script (`node --import`), so that it also covers a
// script that cannot be loaded at all: a module it imports is gone, a name it imports is no
// longer exported, a syntax error. Node raises those before one line of the script has run, and
// handlers the script installs itself, or gets from lib/local.mjs, come too late for them.
// lib/local.mjs imports this file as well, for a script run by hand.
const crashed = (error) => {
  console.error(error instanceof Error ? error.stack : error);
  console.error('The reproduction crashed: this is an error, not a verdict on the defect.');
  process.exit(70);
};
process.on('uncaughtException', crashed);
process.on('unhandledRejection', crashed);
