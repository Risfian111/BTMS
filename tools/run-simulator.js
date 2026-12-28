'use strict';
process.env.SIM = '1';
if (process.argv[2] === 'knee') process.env.SIM_START_DOD = '0.93';
if (process.argv[2] === '08c') process.env.SIM_CURRENT = '17.6';
require('../server/server');
