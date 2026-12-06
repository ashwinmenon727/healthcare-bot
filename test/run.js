'use strict';

const { report } = require('./harness');
require('./safety.test');
require('./analysis.test');
require('./conversation.test');

/**
 * `report` awaits the async tests before counting them, so it is awaited here
 * rather than called synchronously.
 */
report('TOTAL').then((ok) => {
  process.exit(ok ? 0 : 1);
});
