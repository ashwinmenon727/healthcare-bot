'use strict';

const { report } = require('./harness');
require('./safety.test');
require('./analysis.test');
require('./conversation.test');

const ok = report('TOTAL');
process.exit(ok ? 0 : 1);
