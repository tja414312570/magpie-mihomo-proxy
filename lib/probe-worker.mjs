import { executeProbeJobFromDisk } from '../index.mjs';

const jobId = String(process.argv[2] || '').trim();
if (!jobId) process.exit(1);

executeProbeJobFromDisk(jobId)
  .then(() => process.exit(0))
  .catch(() => process.exit(1));
