'use strict';
// An error the API reports to the browser. `audit` is an optional history line
// that must be kept even though the request itself is refused and rolled back.
class HttpError extends Error {
  constructor(status, message, audit) {
    super(message);
    this.status = status;
    if (audit) this.audit = audit;
  }
}

const bad = (message, status = 400, audit) => { throw new HttpError(status, message, audit); };

module.exports = { HttpError, bad };
