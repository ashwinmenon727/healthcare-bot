'use strict';

if (!process.env.NODE_ENV) process.env.NODE_ENV = 'test';
process.env.MINDORA_TEST = '1';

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
