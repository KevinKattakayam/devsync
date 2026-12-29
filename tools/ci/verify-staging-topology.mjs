import { validateStagingConfiguration } from './staging-configuration.mjs';
import {
  verifyStagingProviderTargets,
  verifyStagingBackendDeployments,
} from './staging-provider-targets.mjs';
import { createReviewedSourceBundle } from './release-source.mjs';

try {
  validateStagingConfiguration(process.env);
  await verifyStagingProviderTargets(process.env);
  const deployments = await verifyStagingBackendDeployments(process.env);
  const bundle = createReviewedSourceBundle(process.cwd(), deployments.commit);
  console.log(
    JSON.stringify({
      ...deployments,
      reviewedSourceSha256: bundle.sha256,
      identity: 'Railway source build',
    }),
  );
  console.error(
    'Staging promotion blocked: runtime bindings, migration compatibility and worker processing are unverified.',
  );
} catch (error) {
  console.error(`Staging promotion blocked: ${error.message}`);
}
process.exitCode = 1;
