// Prints what the engine says about this computer, as JSON. The self-test starts it as a new
// process. It has to be a file: under `node -e`, MXC's check of bubblewrap on Linux hangs for
// five seconds and then reports that bubblewrap does not work.

import { describe } from './mxc.mjs';

process.stdout.write(JSON.stringify(describe()), () => process.exit(0));
