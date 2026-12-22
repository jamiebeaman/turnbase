'use strict';

// Typed errors so the web and MCP adapters can tell "the caller gave bad
// input" (400), "that doesn't exist" (404) apart from a genuine bug in this
// app (500, and worth logging loudly). Core modules should throw one of
// these for every foreseeable failure; a plain Error escaping from core is
// a real bug, not a validation problem.

class TurnbaseError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
  }
}

class ValidationError extends TurnbaseError {
  constructor(message) {
    super(message, 400);
  }
}

class NotFoundError extends TurnbaseError {
  constructor(message) {
    super(message, 404);
  }
}

module.exports = { TurnbaseError, ValidationError, NotFoundError };
